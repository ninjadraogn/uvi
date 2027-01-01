// ============================================
// API SERVER CORE — pure Node HTTP security gates (auth, CORS, rate-limit, scopes, abort)
// ============================================
// Zero Electron imports so integration security tests can run directly under Node's test runner.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { signWebhookPayload, validateWebhookUrl, type HostResolver } from '../security/url';

export interface ApiTokenScopes {
  allowTools: boolean;
  allowSendFile: boolean;
  allowSaveAttachment: boolean;
  allowResetSession: boolean;
  allowVoice: boolean;
  allowAttachments: boolean;
}

export const DEFAULT_API_TOKEN_SCOPES: Readonly<ApiTokenScopes> = Object.freeze({
  allowTools: false,
  allowSendFile: false,
  allowSaveAttachment: false,
  allowResetSession: false,
  allowVoice: false,
  allowAttachments: false,
});

export function resolveApiTokenScopes(
  raw?: Partial<ApiTokenScopes>,
): ApiTokenScopes {
  return {
    allowTools: raw?.allowTools === true,
    allowSendFile: raw?.allowSendFile === true,
    allowSaveAttachment: raw?.allowSaveAttachment === true,
    allowResetSession: raw?.allowResetSession === true,
    allowVoice: raw?.allowVoice === true,
    allowAttachments: raw?.allowAttachments === true,
  };
}

/** Constant-time Bearer token check using SHA-256 digests. */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string | undefined,
): boolean {
  if (!expectedToken || !authHeader) return false;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!m) return false;
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(expectedToken).digest();
  return timingSafeEqual(a, b);
}

/** Fixed-window per-client rate limiter. */
export class ApiRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const existing = this.buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (existing.count >= this.maxRequests) return false;
    existing.count += 1;
    return true;
  }

  reset(): void {
    this.buckets.clear();
  }
}

export function writeJsonResponse(res: ServerResponse, code: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export interface ApiGateConfig {
  getExpectedToken: () => string | undefined;
  getPinnedProfileId: () => string | undefined;
  getActiveProfileId: () => string;
  getScopes: () => ApiTokenScopes;
  getWebhookAllowlist: () => string[];
  getPendingCount: () => number;
  maxPending: number;
  rateLimiter: ApiRateLimiter;
  resolveHost?: HostResolver;
}

export type PreBodyGateResult = { ok: true } | { ok: false; code: number; error: string };

/**
 * Run all pre-body security checks BEFORE reading a single byte of request body:
 * 1. Reject cross-origin browser requests (`Origin` header or `OPTIONS` CORS preflight).
 * 2. Path & method validation (`POST /v1/message`).
 * 3. Per-client rate limit.
 * 4. Constant-time Bearer authentication.
 * 5. Pinned profile enforcement (never route to an unintended active profile).
 * 6. Pending queue cap.
 */
export function runPreBodySecurityGates(
  req: IncomingMessage,
  cfg: ApiGateConfig,
): PreBodyGateResult {
  // Block cross-origin browser requests & CORS preflight outright (never emit ACAO).
  if (req.headers.origin !== undefined) {
    return { ok: false, code: 403, error: 'Cross-origin requests are not allowed' };
  }
  const pathname = new URL(req.url ?? '/', 'http://local').pathname;
  if (pathname !== '/v1/message') {
    return { ok: false, code: 404, error: 'Not found' };
  }
  if (req.method === 'OPTIONS') {
    return { ok: false, code: 403, error: 'CORS preflight is not allowed' };
  }
  if (req.method !== 'POST') {
    return { ok: false, code: 405, error: 'Method not allowed — use POST' };
  }
  const clientKey = req.socket?.remoteAddress ?? 'local';
  if (!cfg.rateLimiter.allow(clientKey)) {
    return { ok: false, code: 429, error: 'Rate limit exceeded — try again later' };
  }
  if (!verifyBearerToken(req.headers.authorization, cfg.getExpectedToken())) {
    return { ok: false, code: 401, error: 'Invalid or missing Bearer token' };
  }
  const pinned = cfg.getPinnedProfileId();
  if (!pinned || pinned !== cfg.getActiveProfileId()) {
    return {
      ok: false,
      code: 403,
      error: 'API server is pinned to a different profile; switch to the pinned profile or update API settings.',
    };
  }
  if (cfg.getPendingCount() >= cfg.maxPending) {
    return { ok: false, code: 429, error: 'Too many pending requests — try again later' };
  }
  return { ok: true };
}

export async function validateApiWebhook(
  webhook: string,
  allowlist: string[],
  resolveHost?: HostResolver,
): Promise<{ ok: true; url: string } | { ok: false; code: number; error: string }> {
  const check = await validateWebhookUrl(webhook, { allowlist, resolveHost });
  if (!check.ok) {
    return { ok: false, code: 403, error: check.error };
  }
  return { ok: true, url: check.url };
}

export interface PostWebhookOptions {
  allowlist?: string[];
  signingSecret?: string;
  timeoutMs?: number;
  resolveHost?: HostResolver;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Validated outbound webhook POST with SSRF private-IP filtering, explicit allowlist,
 * redirect blocking (`redirect: 'error'`), and optional HMAC-SHA256 signing.
 */
export async function postValidatedWebhook(
  webhook: string,
  payload: unknown,
  options: PostWebhookOptions,
): Promise<void> {
  const check = await validateWebhookUrl(webhook, {
    allowlist: options.allowlist ?? [],
    resolveHost: options.resolveHost,
  });
  if (!check.ok) {
    throw new Error(`Blocked webhook delivery: ${check.error}`);
  }
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.signingSecret) {
    headers['X-Uvi-Signature-256'] = signWebhookPayload(options.signingSecret, body);
  }
  const doFetch = options.fetchImpl ?? fetch;
  const res = await doFetch(check.url, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });
  if (!res.ok) throw new Error(`webhook responded ${res.status}`);
}

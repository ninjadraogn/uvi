// ============================================
// URL & SSRF VALIDATION — strict scheme, private-IP, and webhook checks
// ============================================

import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type UrlValidationResult = { ok: true; url: string } | { ok: false; error: string };

/**
 * Validate a URL intended for shell.openExternal / external navigation.
 * Allows ONLY http: and https:, and rejects embedded credentials.
 */
export function validateExternalUrl(rawUrl: string): UrlValidationResult {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return { ok: false, error: 'Invalid URL' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http(s) URLs are allowed' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed' };
  }
  return { ok: true, url: parsed.toString() };
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/**
 * Validate a remote HTTP/SSE MCP server URL.
 * Requires https:// for all non-loopback hosts; http:// is permitted only on loopback.
 */
export function validateRemoteMcpUrl(rawUrl: string): UrlValidationResult {
  const base = validateExternalUrl(rawUrl);
  if (!base.ok) return base;
  const parsed = new URL(base.url);
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    return {
      ok: false,
      error: 'Remote MCP servers must use https:// (http:// is allowed only for loopback)',
    };
  }
  return base;
}

/** Parse dotted IPv4 string to 32-bit unsigned integer, or null if invalid. */
function parseIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const octet = Number(p);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

function isPrivateIpv4Int(n: number): boolean {
  const b0 = (n >>> 24) & 0xff;
  const b1 = (n >>> 16) & 0xff;
  const b2 = (n >>> 8) & 0xff;
  // 0.0.0.0/8 (current network)
  if (b0 === 0) return true;
  // 10.0.0.0/8 (RFC 1918)
  if (b0 === 10) return true;
  // 100.64.0.0/10 (CGNAT / shared address space)
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (b0 === 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (b0 === 169 && b1 === 254) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (b0 === 192 && b1 === 168) return true;
  // 198.18.0.0/15 (benchmarking) & 198.51.100.0/24 (TEST-NET-2)
  if (b0 === 198 && (b1 === 18 || b1 === 19 || (b1 === 51 && b2 === 100))) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (b0 === 203 && b1 === 0 && b2 === 113) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast 255.255.255.255)
  if (b0 >= 224) return true;
  return false;
}

/** Expand an IPv6 literal into eight 16-bit groups, or null if malformed. */
function expandIpv6(raw: string): number[] | null {
  let addr = raw.toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) into two hex groups.
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = [...left, ...new Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

/**
 * Returns true if the IP (IPv4, IPv6, or IPv4-mapped IPv6) belongs to any loopback,
 * private (RFC 1918 / ULA), link-local, metadata, multicast, or reserved range.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  const version = isIP(cleaned);
  if (version === 4) {
    const n = parseIpv4(cleaned);
    return n === null ? true : isPrivateIpv4Int(n);
  }
  if (version === 6) {
    const g = expandIpv6(cleaned);
    if (!g) return true;
    const allZero = g.every((x) => x === 0);
    if (allZero) return true; // ::
    const isLoopback = g.slice(0, 7).every((x) => x === 0) && g[7] === 1;
    if (isLoopback) return true; // ::1
    // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
    const prefixZero = g.slice(0, 5).every((x) => x === 0);
    if (prefixZero && (g[5] === 0xffff || g[5] === 0)) {
      const v4 = ((g[6] << 16) | g[7]) >>> 0;
      return isPrivateIpv4Int(v4);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const v4 = ((g[6] << 16) | g[7]) >>> 0;
      return isPrivateIpv4Int(v4);
    }
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;
    // Documentation 2001:db8::/32
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    return false;
  }
  // Unparseable IP literal -> fail closed
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  if (BLOCKED_HOSTNAMES.has(h)) return true;
  if (h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  return false;
}

function matchesAllowlistEntry(parsed: URL, rawEntry: string): boolean {
  const entry = rawEntry.trim();
  if (!entry) return false;
  // Exact URL prefix entry (e.g. https://hooks.example.com/uvi)
  if (/^https?:\/\//i.test(entry)) {
    try {
      const allowed = new URL(entry);
      if (allowed.protocol !== parsed.protocol) return false;
      if (allowed.host.toLowerCase() !== parsed.host.toLowerCase()) return false;
      const prefix = allowed.pathname.endsWith('/')
        ? allowed.pathname
        : allowed.pathname;
      return parsed.pathname === prefix || parsed.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/');
    } catch {
      return false;
    }
  }
  // Domain / wildcard domain entry (e.g. hooks.example.com or *.example.com)
  const host = parsed.hostname.toLowerCase();
  const pattern = entry.toLowerCase();
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // .example.com
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}

export type HostResolver = (hostname: string) => Promise<string[]>;

const defaultHostResolver: HostResolver = async (hostname: string) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
};

export interface WebhookValidationOptions {
  /** Pre-approved domains or URL prefixes. Empty => all webhooks blocked. */
  allowlist: string[];
  /** Custom DNS resolver (primarily for unit tests). */
  resolveHost?: HostResolver;
}

export type WebhookValidationResult =
  | { ok: true; url: string; resolvedIps: string[] }
  | { ok: false; error: string };

/**
 * Validate an outbound webhook URL against SSRF, private/reserved IPs, and an explicit
 * pre-approved allowlist. Always resolves DNS before returning and rejects if ANY
 * returned IP is private, loopback, link-local, multicast, or reserved.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  options: WebhookValidationOptions,
): Promise<WebhookValidationResult> {
  const base = validateExternalUrl(rawUrl);
  if (!base.ok) return base;
  const parsed = new URL(base.url);

  const allowlist = options.allowlist.map((s) => s.trim()).filter(Boolean);
  if (allowlist.length === 0) {
    return {
      ok: false,
      error: 'Webhooks are disabled. Add an allowed webhook domain/URL in Settings → API.',
    };
  }
  if (!allowlist.some((entry) => matchesAllowlistEntry(parsed, entry))) {
    return {
      ok: false,
      error: 'Webhook URL is not in the configured webhook allowlist.',
    };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(host)) {
    return { ok: false, error: 'Webhook host is blocked (loopback/internal hostname).' };
  }

  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, error: 'Webhook target IP is private, loopback, or reserved.' };
    }
    return { ok: true, url: parsed.toString(), resolvedIps: [host] };
  }

  const resolver = options.resolveHost ?? defaultHostResolver;
  let ips: string[];
  try {
    ips = await resolver(host);
  } catch {
    return { ok: false, error: 'Webhook host could not be resolved.' };
  }
  if (!ips.length) {
    return { ok: false, error: 'Webhook host resolved to no addresses.' };
  }
  for (const ip of ips) {
    if (isPrivateOrReservedIp(ip)) {
      return {
        ok: false,
        error: `Webhook host resolved to a private/reserved IP (${ip}).`,
      };
    }
  }
  return { ok: true, url: parsed.toString(), resolvedIps: ips };
}

/** Compute `sha256=<hex>` HMAC-SHA256 signature for outbound webhook payloads. */
export function signWebhookPayload(secret: string, body: string): string {
  const digest = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

export interface PublicFetchValidationOptions {
  resolveHost?: HostResolver;
}

/**
 * Validate a public URL for `web_fetch` / `download_file` against SSRF:
 * - Only `http:` and `https:` without embedded credentials.
 * - Blocks loopback/internal hostnames (`localhost`, `*.local`, `*.internal`, metadata).
 * - Resolves DNS and rejects if ANY returned IP is loopback, RFC 1918, link-local,
 *   cloud metadata (`169.254.169.254`), multicast, or reserved.
 */
export async function validatePublicFetchUrl(
  rawUrl: string,
  options?: PublicFetchValidationOptions,
): Promise<WebhookValidationResult> {
  const base = validateExternalUrl(rawUrl);
  if (!base.ok) return base;
  const parsed = new URL(base.url);

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(host)) {
    return { ok: false, error: 'Access to loopback or internal hostnames is blocked.' };
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, error: 'Access to private, loopback, or reserved IPs is blocked.' };
    }
    return { ok: true, url: parsed.toString(), resolvedIps: [host] };
  }

  const resolver = options?.resolveHost ?? defaultHostResolver;
  let ips: string[];
  try {
    ips = await resolver(host);
  } catch {
    return { ok: false, error: 'Host could not be resolved.' };
  }
  if (!ips.length) {
    return { ok: false, error: 'Host resolved to no addresses.' };
  }
  for (const ip of ips) {
    if (isPrivateOrReservedIp(ip)) {
      return {
        ok: false,
        error: `Host resolved to a private, loopback, or reserved IP (${ip}).`,
      };
    }
  }
  return { ok: true, url: parsed.toString(), resolvedIps: ips };
}

export interface SafePublicFetchOptions {
  maxRedirects?: number;
  resolveHost?: HostResolver;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Fetch a public URL with SSRF protection on the initial URL AND every redirect hop
 * (`redirect: 'manual'` + re-validation of each `Location` target).
 */
export async function fetchPublicUrlSafe(
  rawUrl: string,
  init: RequestInit = {},
  options?: SafePublicFetchOptions,
): Promise<{ ok: true; response: Response; finalUrl: string } | { ok: false; error: string }> {
  const maxRedirects = options?.maxRedirects ?? 5;
  const doFetch = options?.fetchImpl ?? fetch;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validatePublicFetchUrl(currentUrl, {
      resolveHost: options?.resolveHost,
    });
    if (!check.ok) return { ok: false, error: check.error };

    let res: Response;
    try {
      res = await doFetch(check.url, { ...init, redirect: 'manual' });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return { ok: false, error: `Redirect response (HTTP ${res.status}) missing Location header.` };
      }
      await res.body?.cancel().catch(() => undefined);
      if (hop === maxRedirects) {
        return { ok: false, error: `Too many redirects (limit ${maxRedirects}).` };
      }
      try {
        currentUrl = new URL(location, check.url).toString();
      } catch {
        return { ok: false, error: 'Invalid redirect Location URL.' };
      }
      continue;
    }

    return { ok: true, response: res, finalUrl: check.url };
  }

  return { ok: false, error: 'Redirect loop exceeded limit.' };
}

// ============================================
// MCP INTEGRITY — tarball SHA-256 pinning, dropzone checks, npm version pinning,
// and remote tool-definition rug-pull detection
// ============================================

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { isWithinRoot, canonicalizeRoots } from './path-containment';

/** Compute SHA-256 hex digest of a file on disk. */
export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/**
 * Reject local `.tgz` tarballs located inside forbidden directories (Downloads or any
 * File Access allowed folder), preventing browser downloads or file tools from overwriting
 * an executable MCP dropzone.
 */
export async function validateTarballLocation(
  tarballPath: string,
  forbiddenDirs: string[],
): Promise<{ ok: true; realPath: string } | { ok: false; error: string }> {
  let realPath: string;
  try {
    realPath = await fsp.realpath(tarballPath);
  } catch {
    return { ok: false, error: `Local tarball not found: ${tarballPath}` };
  }
  const realForbidden = await canonicalizeRoots(forbiddenDirs);
  for (const dir of realForbidden) {
    if (isWithinRoot(dir, realPath)) {
      return {
        ok: false,
        error:
          'Local .tgz MCP packages cannot be loaded from Downloads or an allowed File Access folder. Move the tarball to a dedicated read-only folder outside File Access.',
      };
    }
  }
  return { ok: true, realPath };
}

export class TarballIntegrityError extends Error {
  constructor(
    public readonly expectedSha256: string,
    public readonly actualSha256: string,
    public readonly tarballPath: string,
  ) {
    super(
      `Local tarball "${tarballPath}" changed on disk (expected SHA-256 ${expectedSha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…). Re-approve the updated tarball in connector settings before reconnecting.`,
    );
    this.name = 'TarballIntegrityError';
  }
}

/**
 * Verify a local `.tgz` tarball against its approved SHA-256 hash.
 * Throws `TarballIntegrityError` if an approved hash exists and no longer matches.
 */
export async function verifyTarballIntegrity(
  tarballPath: string,
  approvedSha256: string | undefined,
): Promise<{ sha256: string }> {
  const actual = await computeFileSha256(tarballPath);
  if (approvedSha256 && approvedSha256.toLowerCase() !== actual.toLowerCase()) {
    throw new TarballIntegrityError(approvedSha256, actual, tarballPath);
  }
  return { sha256: actual };
}

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Require exact pinned version (x.y.z) for custom npm stdio connectors. */
export function isExactSemverVersion(version: string | undefined): boolean {
  return typeof version === 'string' && EXACT_SEMVER_RE.test(version.trim());
}

/**
 * Canonical JSON serialization with sorted object keys for deterministic hashing.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface ToolDefinitionFingerprintInput {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/**
 * Compute a deterministic SHA-256 fingerprint over every discovered tool's
 * `{ name, description, inputSchema }` to detect mid-session or post-test rug-pulls
 * on remote HTTP/SSE MCP servers.
 */
export function hashToolDefinitions(tools: ToolDefinitionFingerprintInput[]): string {
  const normalized = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? null,
    }));
  return createHash('sha256').update(canonicalJson(normalized), 'utf8').digest('hex');
}

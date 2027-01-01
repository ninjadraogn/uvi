// ============================================
// PATH CONTAINMENT — pure Node.js symlink & prefix containment checks
// ============================================
// Separated from Electron `app`/`store` so it can be verified directly in unit tests.

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

export function normForCompare(p: string, caseInsensitive = DEFAULT_CASE_INSENSITIVE): string {
  const resolved = path.resolve(p);
  const trimmed =
    resolved.length > path.parse(resolved).root.length
      ? resolved.replace(/[\\/]+$/, '')
      : resolved;
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export function sameNormalizedPath(
  a: string,
  b: string,
  caseInsensitive = DEFAULT_CASE_INSENSITIVE,
): boolean {
  return normForCompare(a, caseInsensitive) === normForCompare(b, caseInsensitive);
}

/**
 * Check whether `target` is equal to or strictly inside `root`.
 * Uses `path.relative()` (rejecting `..`, `../...`, and absolute paths) rather than bare
 * `startsWith()`, preventing sibling-prefix bypasses like `Documents-extra` vs `Documents`.
 */
export function isWithinRoot(
  root: string,
  target: string,
  caseInsensitive = DEFAULT_CASE_INSENSITIVE,
): boolean {
  const r = normForCompare(root, caseInsensitive);
  const t = normForCompare(target, caseInsensitive);
  const rel = path.relative(r, t);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../')) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

/**
 * Verify that a `file:` navigation URL resolves strictly inside the packaged renderer
 * directory (`<appPath>/out/renderer`). Prevents renderer navigation to arbitrary local files.
 */
export function isAllowedRendererFileUrl(targetUrl: string, rendererRoot: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'file:') return false;
  let filePath: string;
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    return false;
  }
  return isWithinRoot(rendererRoot, filePath);
}

export function expandTildePath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\'))) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export type PathNormalizeResult = { ok: true; abs: string } | { ok: false; error: string };

export function normalizeAbsoluteInputPath(input: string): PathNormalizeResult {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, error: 'Path is empty.' };
  const expanded = expandTildePath(raw);
  if (!path.isAbsolute(expanded)) {
    const example = path.join(os.homedir(), 'Desktop', 'file.txt');
    return {
      ok: false,
      error: `Relative paths are not supported — use an absolute path (like ${example}) or one starting with "~/".`,
    };
  }
  return { ok: true, abs: path.resolve(expanded) };
}

export interface PathFsOps {
  realpath(p: string): Promise<string>;
  lstat(p: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>;
  stat(p: string): Promise<{ isDirectory(): boolean }>;
}

const defaultPathFsOps: PathFsOps = {
  realpath: (p) => fsp.realpath(p),
  lstat: (p) => fsp.lstat(p),
  stat: (p) => fsp.stat(p),
};

export async function canonicalizeRoots(
  roots: string[],
  fsOps: PathFsOps = defaultPathFsOps,
): Promise<string[]> {
  const out: string[] = [];
  for (const r of roots) {
    try {
      out.push(await fsOps.realpath(r));
    } catch {
      // Missing/unreadable root — skip safely
    }
  }
  return out;
}

export type PathResolveResult = { ok: true; real: string } | { ok: false; error: string };

/**
 * Resolve an existing path via `realpath` (following symlinks/junctions) and confirm
 * the canonical path lies inside one of `allowedRoots`.
 */
export async function resolvePathWithinRoots(
  input: string,
  allowedRoots: string[],
  fsOps: PathFsOps = defaultPathFsOps,
): Promise<PathResolveResult> {
  const n = normalizeAbsoluteInputPath(input);
  if (!n.ok) return n;

  let real: string;
  try {
    real = await fsOps.realpath(n.abs);
  } catch {
    return { ok: false, error: 'That path does not exist.' };
  }

  const roots = await canonicalizeRoots(allowedRoots, fsOps);
  if (roots.length === 0) {
    return {
      ok: false,
      error: 'No folders are allowed. Add one in Settings → Security → File access.',
    };
  }
  if (roots.some((r) => isWithinRoot(r, real))) return { ok: true, real };
  return {
    ok: false,
    error:
      'That path is outside the allowed folders. Add its folder in Settings → Security → File access.',
  };
}

export type WriteTargetResolveResult =
  | { ok: true; real: string; exists: boolean }
  | { ok: false; error: string };

/**
 * Resolve a write/delete target against `allowedRoots`.
 * Resolves the immediate parent directory via `realpath` (rejecting symlink escapes in
 * ancestor directories) and checks `lstat` on the target (rejecting symlinks & directories).
 */
export async function resolveWriteTargetWithinRoots(
  input: string,
  allowedRoots: string[],
  fsOps: PathFsOps = defaultPathFsOps,
): Promise<WriteTargetResolveResult> {
  const n = normalizeAbsoluteInputPath(input);
  if (!n.ok) return n;
  const abs = n.abs;
  const base = path.basename(abs);
  if (!base || base === '.' || base === '..') return { ok: false, error: 'Invalid file path.' };

  let realParent: string;
  try {
    realParent = await fsOps.realpath(path.dirname(abs));
  } catch {
    return { ok: false, error: 'The destination folder does not exist.' };
  }

  const roots = await canonicalizeRoots(allowedRoots, fsOps);
  if (roots.length === 0) {
    return {
      ok: false,
      error: 'No folders are allowed. Add one in Settings → Security → File access.',
    };
  }
  if (!roots.some((r) => isWithinRoot(r, realParent))) {
    return {
      ok: false,
      error:
        'That path is outside the allowed folders. Add its folder in Settings → Security → File access.',
    };
  }

  const real = path.join(realParent, base);
  let exists = false;
  try {
    const lst = await fsOps.lstat(real);
    exists = true;
    if (lst.isSymbolicLink()) {
      return { ok: false, error: 'That path is a symbolic link — not supported.' };
    }
    if (lst.isDirectory()) {
      return { ok: false, error: 'That path is a folder, not a file.' };
    }
  } catch {
    exists = false;
  }

  return { ok: true, real, exists };
}

export async function resolveCopyMoveDestWithinRoots(
  dest: string,
  sourceBase: string,
  allowedRoots: string[],
  fsOps: PathFsOps = defaultPathFsOps,
): Promise<WriteTargetResolveResult> {
  const n = normalizeAbsoluteInputPath(dest);
  if (!n.ok) return n;
  const abs = n.abs;

  let destIsDir = false;
  try {
    destIsDir = (await fsOps.stat(abs)).isDirectory();
  } catch {
    // Treat as full target path below
  }

  if (destIsDir) {
    const realDir = await fsOps.realpath(abs);
    const roots = await canonicalizeRoots(allowedRoots, fsOps);
    if (roots.length === 0) {
      return {
        ok: false,
        error: 'No folders are allowed. Add one in Settings → Security → File access.',
      };
    }
    if (!roots.some((r) => isWithinRoot(r, realDir))) {
      return {
        ok: false,
        error:
          'The destination is outside the allowed folders. Add its folder in Settings → Security → File access.',
      };
    }
    const real = path.join(realDir, sourceBase);
    let exists = false;
    try {
      const lst = await fsOps.lstat(real);
      exists = true;
      if (lst.isSymbolicLink()) {
        return { ok: false, error: 'That destination is a symbolic link — not supported.' };
      }
    } catch {
      exists = false;
    }
    return { ok: true, real, exists };
  }

  return resolveWriteTargetWithinRoots(abs, allowedRoots, fsOps);
}

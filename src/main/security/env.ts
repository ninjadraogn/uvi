// ============================================
// ENV SCRUBBING — Minimal allowlisted environment for child processes
// ============================================
// Prevents leaking host secrets (API keys, cloud credentials, tokens, CI secrets)
// from process.env into spawned stdio MCP servers and helper processes.

const ALLOWED_ENV_KEYS_LOWER = new Set([
  'path',
  'pathext',
  'systemroot',
  'windir',
  'comspec',
  'temp',
  'tmp',
  'tmpdir',
  'home',
  'userprofile',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'programfiles',
  'programfiles(x86)',
  'commonprogramfiles',
  'xdg_config_home',
  'xdg_data_home',
  'xdg_cache_home',
  'xdg_runtime_dir',
  'lang',
  'lc_all',
  'lc_ctype',
  'tz',
  'ssl_cert_file',
  'ssl_cert_dir',
  'node_extra_ca_certs',
  'display',
  'wayland_display',
  'xauthority',
  'dbus_session_bus_address',
]);

/**
 * Construct a minimal child process environment containing only allowlisted OS runtime
 * variables from `hostEnv` (defaults to `process.env`) plus explicitly provided `extraEnv`.
 */
export function buildScrubbedEnv(
  extraEnv?: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(hostEnv)) {
    if (v === undefined) continue;
    if (ALLOWED_ENV_KEYS_LOWER.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

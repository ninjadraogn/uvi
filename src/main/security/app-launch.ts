// ============================================
// APP & PATH LAUNCH RESTRICTIONS — block shells, script hosts & executables
// ============================================

import * as path from 'node:path';

/**
 * Shells, script interpreters, and living-off-the-land execution binaries blocked
 * from being launched by `open_app`.
 */
const BLOCKED_APP_NAMES = new Set([
  'cmd',
  'cmd.exe',
  'command',
  'command.com',
  'command prompt',
  'developer command prompt',
  'developer powershell',
  'powershell',
  'powershell.exe',
  'windows powershell',
  'windows powershell ise',
  'anaconda prompt',
  'miniconda prompt',
  'pwsh',
  'pwsh.exe',
  'wt',
  'wt.exe',
  'windows terminal',
  'windowsterminal',
  'wscript',
  'wscript.exe',
  'cscript',
  'cscript.exe',
  'mshta',
  'mshta.exe',
  'rundll32',
  'rundll32.exe',
  'regsvr32',
  'regsvr32.exe',
  'msiexec',
  'msiexec.exe',
  'certutil',
  'certutil.exe',
  'bitsadmin',
  'bitsadmin.exe',
  'bash',
  'bash.exe',
  'sh',
  'zsh',
  'fish',
  'wsl',
  'wsl.exe',
  'terminal',
  'iterm',
  'iterm2',
  'konsole',
  'gnome-terminal',
  'xterm',
  'osascript',
  'python',
  'python.exe',
  'python3',
  'pythonw',
  'py',
  'py.exe',
  'explorer',
  'explorer.exe',
  'conhost',
  'conhost.exe',
  'forfiles',
  'forfiles.exe',
  'hh',
  'hh.exe',
  'mmc',
  'mmc.exe',
  'alacritty',
  'alacritty.exe',
  'wezterm',
  'wezterm.exe',
  'wezterm-gui',
  'wezterm-gui.exe',
  'kitty',
  'kitty.exe',
  'git-bash',
  'git-bash.exe',
  'git bash',
  'node',
  'node.exe',
  'perl',
  'ruby',
  'regedit',
  'regedit.exe',
  'reg',
  'reg.exe',
  'schtasks',
  'schtasks.exe',
  'sc',
  'sc.exe',
  'net',
  'net.exe',
  'net1',
  'net1.exe',
]);

/**
 * Executable, script, installer, and shortcut extensions blocked in `open_path`
 * (and `open_app` when passed as a file/script name).
 */
const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.psd1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.mjs',
  '.cjs',
  '.wsf',
  '.wsh',
  '.msi',
  '.msp',
  '.msu',
  '.scr',
  '.pif',
  '.com',
  '.cpl',
  '.hta',
  '.lnk',
  '.url',
  '.reg',
  '.inf',
  '.sh',
  '.bash',
  '.zsh',
  '.command',
  '.app',
  '.pkg',
  '.dmg',
  '.appimage',
  '.desktop',
  '.jar',
  '.py',
  '.rb',
  '.pl',
]);

/** Regex patterns matching versioned interpreters and Start Menu shell display names. */
const BLOCKED_APP_PATTERNS: readonly RegExp[] = [
  /^python[\d.]*w?$/i,
  /^py[\d.]*$/i,
  /^powershell/i,
  /\bpowershell\b/i,
  /\bcommand\s+prompt\b/i,
  /\bgit\s+bash\b/i,
  /^windows\s+terminal/i,
];

function matchesBlockedApp(value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (!lower) return false;
  const base = path.win32.basename(lower);
  const withoutExe = base.endsWith('.exe') ? base.slice(0, -4) : base;
  return (
    BLOCKED_APP_NAMES.has(lower) ||
    BLOCKED_APP_NAMES.has(base) ||
    BLOCKED_APP_NAMES.has(withoutExe) ||
    BLOCKED_APP_PATTERNS.some((re) => re.test(lower) || re.test(withoutExe))
  );
}

/**
 * Defense-in-depth check on a resolved Windows Start Menu entry (both display name and AppID)
 * so partial queries like "Prompt" or "Git" cannot resolve to Command Prompt / Git Bash / cmd.exe.
 */
export function isBlockedStartMenuApp(displayName: string, appId?: string): boolean {
  if (matchesBlockedApp(displayName)) return true;
  if (appId && matchesBlockedApp(appId)) return true;
  return false;
}

export function checkOpenAppAllowed(
  rawName: string,
  allowlist?: string[],
): { ok: true } | { ok: false; error: string } {
  const trimmed = rawName.trim();
  // Reject any path separators so arbitrary .exe/binary paths cannot be passed to open_app.
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return {
      ok: false,
      error: 'Application names must not contain path separators ("/" or "\\").',
    };
  }
  const base = path.basename(trimmed).toLowerCase();
  const withoutExe = base.endsWith('.exe') ? base.slice(0, -4) : base;
  const ext = path.extname(base);

  if (matchesBlockedApp(trimmed)) {
    return {
      ok: false,
      error: `Launching shell or script interpreter "${trimmed}" is blocked for security.`,
    };
  }
  if (ext && BLOCKED_EXTENSIONS.has(ext) && ext !== '.exe') {
    return {
      ok: false,
      error: `Launching script or executable type "${ext}" is blocked for security.`,
    };
  }
  if (allowlist && allowlist.length > 0) {
    const normalizedAllow = new Set(allowlist.map((a) => a.trim().toLowerCase()).filter(Boolean));
    if (
      !normalizedAllow.has(trimmed.toLowerCase()) &&
      !normalizedAllow.has(base) &&
      !normalizedAllow.has(withoutExe)
    ) {
      return {
        ok: false,
        error: `Application "${trimmed}" is not in the approved open_app allowlist.`,
      };
    }
  }
  return { ok: true };
}

export function checkOpenPathAllowed(
  filePath: string,
): { ok: true } | { ok: false; error: string } {
  const ext = path.extname(filePath.trim()).toLowerCase();
  if (ext && BLOCKED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: `Opening executable, script, or shortcut file "${ext}" via open_path is blocked for security.`,
    };
  }
  return { ok: true };
}

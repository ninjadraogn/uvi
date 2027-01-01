// ============================================
// ELECTRON WINDOW HARDENING — webPreferences, navigation, popups, CSP
// ============================================

import { app, shell, type BrowserWindow, type Session } from 'electron';
import * as path from 'node:path';
import { is } from '@electron-toolkit/utils';
import { isAllowedRendererFileUrl } from './path-containment';
import { validateExternalUrl } from './url';

/** Baseline secure webPreferences enforced across every BrowserWindow. */
export const SECURE_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
} as const;

export interface WindowHardeningOptions {
  /** If true, http(s) popups are opened in the OS browser; if false, all popups are denied. */
  allowExternalLinks: boolean;
}

function isAllowedAppNavigation(targetUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    try {
      const devUrl = new URL(process.env['ELECTRON_RENDERER_URL']);
      return parsed.origin === devUrl.origin;
    } catch {
      return false;
    }
  }
  // In production only local files strictly inside the packaged out/renderer directory are allowed.
  const rendererRoot = path.join(app.getAppPath(), 'out', 'renderer');
  return isAllowedRendererFileUrl(targetUrl, rendererRoot);
}

/**
 * Attach mandatory navigation and new-window guards to a BrowserWindow.
 * - Blocks top-level navigations away from the app bundle / dev origin (`will-navigate`).
 * - Blocks all popups (`setWindowOpenHandler`), optionally opening validated http(s) links
 *   in the system browser.
 */
export function hardenWebContents(win: BrowserWindow, options: WindowHardeningOptions): void {
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedAppNavigation(navigationUrl)) {
      event.preventDefault();
      console.warn(`[Security] Blocked navigation to ${navigationUrl}`);
    }
  });

  win.webContents.setWindowOpenHandler((details) => {
    if (options.allowExternalLinks) {
      const check = validateExternalUrl(details.url);
      if (check.ok) {
        void shell.openExternal(check.url);
      } else {
        console.warn(`[Security] Blocked external popup URL: ${details.url} (${check.error})`);
      }
    }
    return { action: 'deny' };
  });
}

const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self' blob:",
  "worker-src 'self' blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Enforce CSP headers on renderer responses in production. */
export function installCspHeaderGuard(ses: Session): void {
  if (is.dev) return;
  ses.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...(details.responseHeaders ?? {}) };
    if (details.url.startsWith('file://')) {
      responseHeaders['Content-Security-Policy'] = [PROD_CSP];
    }
    callback({ responseHeaders });
  });
}

// ============================================
// GLOBAL PUSH-TO-TALK HOTKEY — live registration without restart
// ============================================

import { globalShortcut } from 'electron';
import { getMainWindow } from './window';

let registeredPttHotkey: string | null = null;
let lastPttHotkeyError: string | null = null;

/** Last registration error for the configured global PTT hotkey, or null if bound/unset. */
export function getGlobalPttHotkeyError(): string | null {
  return lastPttHotkeyError;
}

/**
 * Synchronize the global Push-to-Talk accelerator immediately:
 * unregisters any previously registered PTT hotkey and registers the new one if non-empty.
 */
export function syncGlobalPttHotkey(rawHotkey?: string | null): boolean {
  const next = (rawHotkey ?? '').trim();
  if (registeredPttHotkey && registeredPttHotkey !== next) {
    try {
      globalShortcut.unregister(registeredPttHotkey);
    } catch {
      // ignore if already unregistered
    }
    registeredPttHotkey = null;
  }
  if (!next) {
    lastPttHotkeyError = null;
    return true;
  }
  if (registeredPttHotkey === next) {
    lastPttHotkeyError = null;
    return true;
  }
  try {
    const ok = globalShortcut.register(next, () => {
      getMainWindow()?.webContents.send('tray:command', { type: 'pttTrigger' });
    });
    if (ok) {
      registeredPttHotkey = next;
      lastPttHotkeyError = null;
      return true;
    }
    lastPttHotkeyError = `Could not register "${next}" — shortcut is invalid or already claimed by another application.`;
    console.warn(`[PTT] ${lastPttHotkeyError}`);
    return false;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    lastPttHotkeyError = `Invalid hotkey "${next}": ${msg}`;
    console.warn(`[PTT] ${lastPttHotkeyError}`);
    return false;
  }
}

export function unregisterGlobalPttHotkey(): void {
  if (!registeredPttHotkey) return;
  try {
    globalShortcut.unregister(registeredPttHotkey);
  } catch {
    // ignore
  }
  registeredPttHotkey = null;
  lastPttHotkeyError = null;
}

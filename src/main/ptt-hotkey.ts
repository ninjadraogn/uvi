// ============================================
// GLOBAL PUSH-TO-TALK HOTKEY — live registration without restart
// ============================================

import { globalShortcut } from 'electron';
import { getMainWindow } from './window';

let registeredPttHotkey: string | null = null;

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
  if (!next) return true;
  if (registeredPttHotkey === next) return true;
  try {
    const ok = globalShortcut.register(next, () => {
      getMainWindow()?.webContents.send('tray:command', { type: 'pttTrigger' });
    });
    if (ok) {
      registeredPttHotkey = next;
      return true;
    }
    console.warn(`[PTT] Could not register global hotkey "${next}" (already in use?)`);
    return false;
  } catch (e) {
    console.warn(`[PTT] Invalid global hotkey "${next}":`, e);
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
}

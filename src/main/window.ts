import { app, BrowserWindow, screen, nativeTheme } from 'electron';
import { join } from 'path';
import { is } from '@electron-toolkit/utils';
import { createThemedWindow, mapToNative } from './ipc/theme';
import { store, ThemePreference } from './store';
import { bindHomeWebContents, setHomeHiddenThrottlingHold } from './background-throttling';
import { hardenWebContents, SECURE_WEB_PREFERENCES } from './security/electron-hardening';
import icon from '../../resources/icon.png?asset';

// Ссылка на главное окно (Home) — для трея (команды меню, Show UVI) и activate на
// macOS. С hide-to-tray окно живёт весь срок приложения: «✕» его прячет,
// а не уничтожает, поэтому одиночная ссылка корректна.
let mainWindow: BrowserWindow | null = null;
let readyToShow = false;

// Флаг настоящего выхода: ставится в before-quit (Quit из трея / Cmd+Q), после чего
// перехват close пропускает закрытие. До того «✕»/Cmd+W только прячут окно.
let quitting = false;

/** Пометить начало настоящего выхода (зовётся из before-quit в index.ts). */
export function markQuitting(): void {
  quitting = true;
}

/**
 * Снять пометку выхода — установка обновления отказала, не дойдя до quit (Linux deb:
 * Cancel в диалоге пароля pkexec, см. updater.ts). Без сброса следующий «✕» закрыл бы
 * окно вместо hide-to-tray. Из before-quit сюда не попадаем: настоящий выход необратим.
 */
export function unmarkQuitting(): void {
  quitting = false;
}

/** Главное окно (Home) или null, если ещё/уже не существует. */
export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

/** Показать главное окно из трея, дока или при повторном запуске. */
export function showMainWindow(): void {
  const win = getMainWindow();
  if (!win || !readyToShow || quitting) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

export function createWindow(themePreference: ThemePreference): BrowserWindow {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: aw, height: ah } = primaryDisplay.workAreaSize;

  const MIN_W = 800;
  const MIN_H = 540;

  const TARGET_W = 1200;
  const TARGET_H = 800;

  const width = Math.max(MIN_W, Math.min(TARGET_W, Math.floor(aw * 0.9)));
  const height = Math.max(MIN_H, Math.min(TARGET_H, Math.floor(ah * 0.9)));

  nativeTheme.themeSource = mapToNative(themePreference);

  const win = createThemedWindow(50, {
    width,
    height,
    minWidth: MIN_W,
    minHeight: MIN_H,
    resizable: true,
    center: true,
    show: false,
    autoHideMenuBar: true,
    // Светофор macOS по центру шапки высотой 50px.
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 18, y: 19 } } : {}),
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      ...SECURE_WEB_PREFERENCES,
      preload: join(__dirname, '../preload/index.js'),
    },
  });
  mainWindow = win;
  readyToShow = false;
  bindHomeWebContents(win.webContents);

  win.once('ready-to-show', () => {
    readyToShow = true;
    if (!quitting) win.show();
  });

  // Hide-to-tray vs Quit-on-close: respect explicit `quitOnWindowClose` preference.
  win.on('close', (event) => {
    if (quitting) return;
    if (store.get('quitOnWindowClose') === true) {
      quitting = true;
      app.quit();
      return;
    }
    event.preventDefault();
    win.hide();
  });

  // Auto-mute microphone when hidden to tray unless user explicitly opted out (`muteMicOnTrayHide: false`).
  win.on('hide', () => {
    setHomeHiddenThrottlingHold(true);
    win.webContents.send('tray:visibility', { hidden: true });
    if (store.get('muteMicOnTrayHide') !== false) {
      win.webContents.send('tray:command', { type: 'setMic', enabled: false });
    }
  });
  win.on('show', () => {
    setHomeHiddenThrottlingHold(false);
    win.webContents.send('tray:visibility', { hidden: false });
  });

  hardenWebContents(win, { allowExternalLinks: true });

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return win;
}

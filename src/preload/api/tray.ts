import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { VoiceMode } from './settings';

// Трей приложения (домен `tray:`) — зеркало src/main/ipc/tray.ts и
// событий main→renderer (tray:command из tray.ts, tray:visibility из window.ts).
// События получает только окно Home (main шлёт адресно его webContents).

/** Команда из меню трея окну Home (зеркало TrayCommand в main/tray.ts). */
export type TrayCommand =
  | { type: 'toggleMic' }
  | { type: 'setMic'; enabled: boolean }
  | { type: 'pttTrigger' }
  | { type: 'toggleMute' }
  | { type: 'setMode'; mode: VoiceMode };

/**
 * Подписи пунктов меню трея на языке UI (зеркало TrayLabels в main/tray.ts):
 * renderer владеет i18n, main — только английскими дефолтами-фолбэком.
 */
export interface TrayLabels {
  show: string;
  openChat: string;
  /** Только в контекстном меню окна-компаньона (в трее пункта нет). */
  closeCompanion: string;
  standUp: string;
  /** Три пункта окна-компаньона (ресайз, сброс размера, уголки) — тоже только в его меню. */
  resizable: string;
  resetSize: string;
  showCorners: string;
  /** Сквозные клики компаньона — в трее и в меню окна-компаньона. */
  clickThrough: string;
  restartUpdate: string;
  mic: string;
  mute: string;
  ptt: string;
  always: string;
  about: string;
  /** Подписи диалога About на Linux (main/about.ts): слово перед версией и кнопки. */
  aboutVersion: string;
  aboutWebsite: string;
  aboutClose: string;
  quit: string;
}

/** Снимок состояния голосового ввода для галочек меню трея. */
export interface TrayVoiceState {
  micOn: boolean;
  micMode: VoiceMode;
  /** Глобальный Mute озвучки: true — агент отвечает только текстом. */
  muted: boolean;
  /** Переведённые подписи меню; без них main оставляет прежние (стартово — английские). */
  labels?: TrayLabels;
}

export const trayApi = {
  /** Сообщить main текущее состояние голосового ввода (галочки меню + подписи). Fire-and-forget. */
  reportState: (state: TrayVoiceState) => ipcRenderer.send('tray:reportState', state),

  /** Подписка на команды меню трея (toggleMic/setMode); возвращает отписку. */
  onCommand: (callback: (command: TrayCommand) => void) => {
    const listener = (_event: IpcRendererEvent, command: TrayCommand): void => callback(command);
    ipcRenderer.on('tray:command', listener);
    return () => {
      ipcRenderer.removeListener('tray:command', listener);
    };
  },

  /**
   * Подписка на скрытие/показ окна Home (hide-to-tray) — пауза/возобновление
   * рендера аватара; возвращает отписку.
   */
  onVisibility: (callback: (hidden: boolean) => void) => {
    const listener = (_event: IpcRendererEvent, payload: { hidden: boolean }): void =>
      callback(payload.hidden);
    ipcRenderer.on('tray:visibility', listener);
    return () => {
      ipcRenderer.removeListener('tray:visibility', listener);
    };
  },
};

export type TrayApi = typeof trayApi;

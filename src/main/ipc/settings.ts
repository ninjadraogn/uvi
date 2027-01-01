import { ipcMain, dialog, BrowserWindow } from 'electron';
import {
  store,
  DEFAULT_BARGE_IN_ALWAYS,
  DEFAULT_BARGE_IN_SENSITIVITY,
  DEFAULT_MIC_MODE,
  DEFAULT_SUBTITLES,
  SUBTITLES_FONT_SIZE_MIN,
  SUBTITLES_FONT_SIZE_MAX,
  SUBTITLES_HIDE_DELAY_MIN_SEC,
  SUBTITLES_HIDE_DELAY_MAX_SEC,
  type BargeInSensitivity,
} from '../store';
import { getActiveProvider } from '../modules';
import {
  getApprovalPolicy,
  setApprovalPolicy,
  getToolAllowlist,
  removeFromAllowlist,
  clearAllowlist,
  type AgentApprovalPolicy,
} from '../agent/approval';
import {
  getBuiltinToolsState,
  setBuiltinToolsEnabled,
  setBuiltinToolEnabled,
} from '../agent/builtin-tools';
import { isControlledBuiltinTool } from '../agent/tools/native';
import {
  getAgentFsRoots,
  addAgentFsRoot,
  removeAgentFsRoot,
  type AddFsRootResult,
} from '../agent/fs-access';
import { readWakeWordSettings, type WakeWordSettings } from '../agent/wake-word';
import {
  readApiServerSettings,
  ensureApiServerToken,
  ensureApiServerPinnedProfile,
  applyApiServerSettings,
  type ApiServerSettings,
} from '../api-server';
import { getAnalyticsEnabled, setAnalyticsEnabled } from '../analytics';
import { getActiveProfileId } from '../profiles/registry';
import { getMainWindow } from '../window';
import { getGlobalPttHotkeyError, syncGlobalPttHotkey } from '../ptt-hotkey';
import { notifyAnimationSettings } from './companion';

// IPC пользовательских настроек приложения (домен `settings:`), хранящихся в
// electron-store: голосовое перебивание (barge-in) в ALWAYS, wake word,
// approval-политика и ФС-доступ агента. Renderer читает на старте и пишет при
// изменении из SettingsPage. Тема живёт отдельно (домен `theme:`, источник истины
// — цветовая схема Mantine).

export interface VoiceBargeInSettings {
  enabled: boolean;
  sensitivity: BargeInSensitivity;
}

/** Снимок настроек approval-гейта агента (политика + текущий allowlist). */
export interface AgentApprovalSettings {
  policy: AgentApprovalPolicy;
  allowlist: string[];
}

/** Настройки субтитров поверх аватара: Home + окно-компаньон. */
export interface SubtitlesSettings {
  enabled: boolean;
  /** Размер шрифта, px. */
  fontSize: number;
  /** Цвет шрифта, hex `#rrggbb`. */
  color: string;
  /** Прятать субтитры после конца ответа (через hideDelaySec). */
  autoHide: boolean;
  /** Задержка автоскрытия, сек. */
  hideDelaySec: number;
}

function isSensitivity(v: unknown): v is BargeInSensitivity {
  return v === 'low' || v === 'medium' || v === 'high';
}

function isApprovalPolicy(v: unknown): v is AgentApprovalPolicy {
  return v === 'ask' || v === 'balanced' || v === 'autonomous';
}

function readAgentApproval(): AgentApprovalSettings {
  return { policy: getApprovalPolicy(), allowlist: getToolAllowlist() };
}

function readVoiceBargeIn(): VoiceBargeInSettings {
  return {
    enabled: store.get('bargeInAlways') ?? DEFAULT_BARGE_IN_ALWAYS,
    sensitivity: store.get('bargeInSensitivity') ?? DEFAULT_BARGE_IN_SENSITIVITY,
  };
}

function readSubtitles(): SubtitlesSettings {
  return {
    enabled: store.get('subtitlesEnabled') ?? DEFAULT_SUBTITLES.enabled,
    fontSize: store.get('subtitlesFontSize') ?? DEFAULT_SUBTITLES.fontSize,
    color: store.get('subtitlesColor') ?? DEFAULT_SUBTITLES.color,
    autoHide: store.get('subtitlesAutoHide') ?? DEFAULT_SUBTITLES.autoHide,
    hideDelaySec: store.get('subtitlesHideDelaySec') ?? DEFAULT_SUBTITLES.hideDelaySec,
  };
}

export interface AvatarAnimationSettings {
  profileId: string;
  openAniGesturesEnabled: boolean;
  idleAnimationsEnabled: boolean;
}

// Дефолты только на чтении. Копирование и перенос старой установки уже
// сохраняют явный false для каждого ключа из PROFILE_KEYS.
function readAvatarAnimation(): AvatarAnimationSettings {
  return {
    profileId: getActiveProfileId(),
    openAniGesturesEnabled: store.get('openAniGesturesEnabled') !== false,
    idleAnimationsEnabled: store.get('idleAnimationsEnabled') !== false,
  };
}

export function registerSettingsHandlers(): void {
  ipcMain.handle('settings:getAvatarAnimation', readAvatarAnimation);
  ipcMain.handle(
    'settings:setAvatarAnimation',
    (event, profileId: unknown, key: unknown, enabled: unknown) => {
      // Смена профиля меняет адрес store до перезагрузки Home. Отложенная
      // команда старого renderer не должна записаться уже в новый профиль.
      if (event.sender !== getMainWindow()?.webContents || profileId !== getActiveProfileId()) {
        throw new Error('Inactive animation settings owner');
      }
      if (
        (key !== 'openAniGesturesEnabled' && key !== 'idleAnimationsEnabled') ||
        typeof enabled !== 'boolean'
      ) {
        throw new Error('Invalid avatar animation setting');
      }
      store.set(key, enabled);
      const settings = readAvatarAnimation();
      notifyAnimationSettings(settings);
      return settings;
    },
  );

  ipcMain.handle('settings:getVoiceBargeIn', () => readVoiceBargeIn());

  // Частичное обновление (enabled и/или sensitivity); возвращает полное значение.
  ipcMain.handle('settings:setVoiceBargeIn', (_event, patch: unknown) => {
    if (typeof patch !== 'object' || patch === null) {
      return Promise.reject(new Error('Settings payload must be an object'));
    }
    const { enabled, sensitivity } = patch as Record<string, unknown>;
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean')
        return Promise.reject(new Error('enabled must be a boolean'));
      store.set('bargeInAlways', enabled);
    }
    if (sensitivity !== undefined) {
      if (!isSensitivity(sensitivity)) {
        return Promise.reject(new Error('sensitivity must be low|medium|high'));
      }
      store.set('bargeInSensitivity', sensitivity);
    }
    return readVoiceBargeIn();
  });

  // --- Режим прослушивания PTT/ALWAYS: персист выбора между запусками ---
  // Читает AgentClient на старте; пишется при каждом переключении (ControlBar/трей).
  ipcMain.handle('settings:getMicMode', () => store.get('micMode') ?? DEFAULT_MIC_MODE);

  ipcMain.handle('settings:setMicMode', (_event, mode: unknown) => {
    if (mode !== 'ptt' && mode !== 'always') {
      return Promise.reject(new Error('mode must be ptt|always'));
    }
    store.set('micMode', mode);
    return mode;
  });

  // --- Глобальный Mute озвучки: персист тогла между запусками ---
  // Читает AgentClient на старте; пишется при каждом переключении (ChatPage/Home/трей).
  // Дефолт при отсутствии ключа — ПРОИЗВОДНЫЙ: нет активного TTS ⇒ muted
  // (первый запуск без TTS молчит текстом). Та же формула — в конструкторе
  // оркестратора; появление активного TTS снимает mute и пишет ключ явно.
  ipcMain.handle(
    'settings:getMuted',
    () => store.get('muted') ?? getActiveProvider('tts') === null,
  );

  ipcMain.handle('settings:setMuted', (_event, muted: unknown) => {
    if (typeof muted !== 'boolean') {
      return Promise.reject(new Error('muted must be a boolean'));
    }
    store.set('muted', muted);
    return muted;
  });

  // --- Субтитры поверх аватара: Home + окно-компаньон ---
  ipcMain.handle('settings:getSubtitles', () => readSubtitles());

  // Частичное обновление; возвращает полное значение.
  ipcMain.handle('settings:setSubtitles', (_event, patch: unknown) => {
    if (typeof patch !== 'object' || patch === null) {
      return Promise.reject(new Error('Settings payload must be an object'));
    }
    const { enabled, fontSize, color, autoHide, hideDelaySec } = patch as Record<string, unknown>;
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean')
        return Promise.reject(new Error('enabled must be a boolean'));
      store.set('subtitlesEnabled', enabled);
    }
    if (fontSize !== undefined) {
      if (
        typeof fontSize !== 'number' ||
        !Number.isInteger(fontSize) ||
        fontSize < SUBTITLES_FONT_SIZE_MIN ||
        fontSize > SUBTITLES_FONT_SIZE_MAX
      ) {
        return Promise.reject(
          new Error(
            `fontSize must be an integer in ${SUBTITLES_FONT_SIZE_MIN}–${SUBTITLES_FONT_SIZE_MAX}`,
          ),
        );
      }
      store.set('subtitlesFontSize', fontSize);
    }
    if (color !== undefined) {
      if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) {
        return Promise.reject(new Error('color must be a hex string like #rrggbb'));
      }
      store.set('subtitlesColor', color);
    }
    if (autoHide !== undefined) {
      if (typeof autoHide !== 'boolean')
        return Promise.reject(new Error('autoHide must be a boolean'));
      store.set('subtitlesAutoHide', autoHide);
    }
    if (hideDelaySec !== undefined) {
      if (
        typeof hideDelaySec !== 'number' ||
        !Number.isInteger(hideDelaySec) ||
        hideDelaySec < SUBTITLES_HIDE_DELAY_MIN_SEC ||
        hideDelaySec > SUBTITLES_HIDE_DELAY_MAX_SEC
      ) {
        return Promise.reject(
          new Error(
            `hideDelaySec must be an integer in ${SUBTITLES_HIDE_DELAY_MIN_SEC}–${SUBTITLES_HIDE_DELAY_MAX_SEC}`,
          ),
        );
      }
      store.set('subtitlesHideDelaySec', hideDelaySec);
    }
    return readSubtitles();
  });

  // --- Wake word: активация по имени в непрерывном ALWAYS ---
  ipcMain.handle('settings:getWakeWord', () => readWakeWordSettings());

  // Частичное обновление (enabled и/или name); возвращает полное значение.
  // name — одно обращение или несколько через запятую: нормализуем каждый вариант
  // (схлопывание пробелов, trim), пустые выкидываем, собираем обратно «A, B».
  // Инвариант границы: включённый wake word не может остаться без единого
  // непустого обращения (фронт тоже валидирует, но main страхует — иначе гейт
  // молча глушил бы всё).
  ipcMain.handle('settings:setWakeWord', (_event, patch: unknown) => {
    if (typeof patch !== 'object' || patch === null) {
      return Promise.reject(new Error('Settings payload must be an object'));
    }
    const { enabled, name } = patch as Record<string, unknown>;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return Promise.reject(new Error('enabled must be a boolean'));
    }
    if (name !== undefined && typeof name !== 'string') {
      return Promise.reject(new Error('name must be a string'));
    }
    const current = readWakeWordSettings();
    const next: WakeWordSettings = {
      enabled: (enabled as boolean | undefined) ?? current.enabled,
      name:
        name !== undefined
          ? (name as string)
              .split(',')
              .map((variant) => variant.replace(/\s+/g, ' ').trim())
              .filter(Boolean)
              .join(', ')
          : current.name,
    };
    if (next.enabled && !next.name) {
      return Promise.reject(new Error('wake word name must not be empty while enabled'));
    }
    store.set('wakeWordEnabled', next.enabled);
    store.set('wakeWordName', next.name);
    return readWakeWordSettings();
  });

  // --- Approval-политика агента ---
  ipcMain.handle('settings:getAgentApproval', () => readAgentApproval());

  ipcMain.handle('settings:setAgentApprovalPolicy', (_event, policy: unknown) => {
    if (!isApprovalPolicy(policy)) {
      return Promise.reject(new Error('policy must be ask|balanced|autonomous'));
    }
    setApprovalPolicy(policy);
    return readAgentApproval();
  });

  // Убрать один инструмент из allowlist (крестик в таблице настроек).
  ipcMain.handle('settings:removeAgentAllowlistTool', (_event, name: unknown) => {
    if (typeof name !== 'string') return Promise.reject(new Error('tool name must be a string'));
    removeFromAllowlist(name);
    return readAgentApproval();
  });

  // Очистить allowlist целиком (кнопка Clear в настройках).
  ipcMain.handle('settings:clearAgentAllowlist', () => {
    clearAllowlist();
    return readAgentApproval();
  });

  // --- Встроенные инструменты: Settings → Tools ---
  // Мутаторы возвращают свежий снимок; промпт после них пересобирает renderer
  // (agent:refreshContext — как переключатели скиллов и распознавания говорящих).
  ipcMain.handle('settings:getBuiltinTools', () => getBuiltinToolsState());

  ipcMain.handle('settings:setBuiltinToolsEnabled', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') return Promise.reject(new Error('enabled must be a boolean'));
    setBuiltinToolsEnabled(enabled);
    return getBuiltinToolsState();
  });

  ipcMain.handle('settings:setBuiltinToolEnabled', (_event, name: unknown, enabled: unknown) => {
    if (typeof name !== 'string' || !isControlledBuiltinTool(name)) {
      return Promise.reject(new Error('name must be a built-in tool shown in Settings → Tools'));
    }
    if (typeof enabled !== 'boolean') return Promise.reject(new Error('enabled must be a boolean'));
    setBuiltinToolEnabled(name, enabled);
    return getBuiltinToolsState();
  });

  // --- Разрешённые папки встроенных файловых инструментов ---
  ipcMain.handle('settings:getAgentFsRoots', () => getAgentFsRoots());

  // Добавить корень (валидация существования/директории — в fs-access). Возвращает
  // result-объект (валидные пользовательские ошибки, а не reject — UI покажет текст).
  ipcMain.handle('settings:addAgentFsRoot', (_event, p: unknown): Promise<AddFsRootResult> => {
    if (typeof p !== 'string') return Promise.reject(new Error('path must be a string'));
    return addAgentFsRoot(p);
  });

  // Убрать корень (крестик в таблице). Возвращает новый список.
  ipcMain.handle('settings:removeAgentFsRoot', (_event, p: unknown) => {
    if (typeof p !== 'string') return Promise.reject(new Error('path must be a string'));
    return removeAgentFsRoot(p);
  });

  // --- API-сервер: opt-in HTTP-вход к агенту ---
  ipcMain.handle('settings:getApiServer', () => readApiServerSettings());

  // Частичное обновление {enabled?, port?, lan?}: пишет в store, применяет к живому
  // серверу (старт/стоп/рестарт) и возвращает полный снимок со статусом. Токен
  // рождается при первом включении (до этого поле пусто).
  ipcMain.handle(
    'settings:setApiServer',
    async (_event, patch: unknown): Promise<ApiServerSettings> => {
      if (typeof patch !== 'object' || patch === null) {
        throw new Error('Settings payload must be an object');
      }
      const { enabled, port, profileId, webhookAllowlist, webhookSecret, scopes } =
        patch as Record<string, unknown>;
      if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean');
        if (enabled) {
          ensureApiServerToken();
          ensureApiServerPinnedProfile();
        }
        store.set('apiServerEnabled', enabled);
      }
      if (port !== undefined) {
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error('port must be an integer in 1024–65535');
        }
        store.set('apiServerPort', port);
      }
      // Unencrypted LAN bind is permanently disabled (strict 127.0.0.1 loopback only).
      store.set('apiServerLan', false);
      if (profileId !== undefined) {
        if (typeof profileId !== 'string' || !profileId.trim()) {
          throw new Error('profileId must be a non-empty string');
        }
        store.set('apiServerProfileId', profileId.trim());
      }
      if (webhookAllowlist !== undefined) {
        if (
          !Array.isArray(webhookAllowlist) ||
          !webhookAllowlist.every((x) => typeof x === 'string')
        ) {
          throw new Error('webhookAllowlist must be an array of strings');
        }
        store.set(
          'apiServerWebhookAllowlist',
          webhookAllowlist.map((s) => s.trim()).filter(Boolean),
        );
      }
      if (webhookSecret !== undefined) {
        if (typeof webhookSecret !== 'string') throw new Error('webhookSecret must be a string');
        if (webhookSecret.trim()) store.set('apiServerWebhookSecret', webhookSecret.trim());
        else store.delete('apiServerWebhookSecret');
      }
      if (scopes !== undefined) {
        if (typeof scopes !== 'object' || scopes === null) {
          throw new Error('scopes must be an object');
        }
        const s = scopes as Record<string, unknown>;
        store.set('apiServerScopes', {
          allowTools: s.allowTools === true,
          allowSendFile: s.allowSendFile === true,
          allowSaveAttachment: s.allowSaveAttachment === true,
          allowResetSession: s.allowResetSession === true,
          allowVoice: s.allowVoice === true,
          allowAttachments: s.allowAttachments === true,
        });
      }
      await applyApiServerSettings();
      return readApiServerSettings();
    },
  );

  // Privacy / background behavior settings (Section 1.7)
  ipcMain.handle('settings:getBackgroundPrivacy', () => {
    const err = getGlobalPttHotkeyError();
    return {
      quitOnWindowClose: store.get('quitOnWindowClose') === true,
      muteMicOnTrayHide: store.get('muteMicOnTrayHide') !== false,
      globalPttHotkey: store.get('globalPttHotkey') ?? '',
      pttRegistered: err === null,
      pttHotkeyError: err,
    };
  });
  ipcMain.handle('settings:setBackgroundPrivacy', (_event, patch: unknown) => {
    if (typeof patch !== 'object' || patch === null) {
      return Promise.reject(new Error('Settings payload must be an object'));
    }
    const { quitOnWindowClose, muteMicOnTrayHide, globalPttHotkey } = patch as Record<
      string,
      unknown
    >;
    if (quitOnWindowClose !== undefined) {
      if (typeof quitOnWindowClose !== 'boolean') {
        return Promise.reject(new Error('quitOnWindowClose must be a boolean'));
      }
      store.set('quitOnWindowClose', quitOnWindowClose);
    }
    if (muteMicOnTrayHide !== undefined) {
      if (typeof muteMicOnTrayHide !== 'boolean') {
        return Promise.reject(new Error('muteMicOnTrayHide must be a boolean'));
      }
      store.set('muteMicOnTrayHide', muteMicOnTrayHide);
    }
    let pttRegistered = getGlobalPttHotkeyError() === null;
    if (globalPttHotkey !== undefined) {
      if (typeof globalPttHotkey !== 'string') {
        return Promise.reject(new Error('globalPttHotkey must be a string'));
      }
      const trimmed = globalPttHotkey.trim();
      store.set('globalPttHotkey', trimmed);
      // Apply immediately without requiring an app restart.
      pttRegistered = syncGlobalPttHotkey(trimmed);
    }
    return {
      quitOnWindowClose: store.get('quitOnWindowClose') === true,
      muteMicOnTrayHide: store.get('muteMicOnTrayHide') !== false,
      globalPttHotkey: store.get('globalPttHotkey') ?? '',
      pttRegistered,
      pttHotkeyError: getGlobalPttHotkeyError(),
    };
  });

  // Перевыпуск токена (кнопка Regenerate): старый умирает мгновенно — auth читает
  // store per-request, рестарт сервера не нужен.
  ipcMain.handle('settings:regenerateApiServerToken', () => {
    ensureApiServerToken(true);
    return readApiServerSettings();
  });

  // --- Язык интерфейса (i18n) ---
  // null = не задан (первый запуск): renderer сам решит (системный язык или 'en').
  ipcMain.handle('settings:getUiLanguage', () => store.get('uiLanguage') ?? null);

  // Валидируем ФОРМУ кода BCP 47 (язык + опциональные субтеги script/region:
  // 'en', 'pt-BR', 'zh-Hans'); список реально доступных локалей знает только
  // renderer (src/renderer/src/i18n/) — main членство не проверяет.
  ipcMain.handle('settings:setUiLanguage', (_event, lang: unknown) => {
    if (typeof lang !== 'string' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(lang)) {
      return Promise.reject(new Error('language must be a BCP 47 locale code'));
    }
    store.set('uiLanguage', lang);
    // Обновляем язык во всех окнах, включая открытый чат. Каждое
    // окно подписано в i18n-бутстрапе (initUiLanguage) и зовёт changeLanguage;
    // окну-инициатору событие тоже прилетает — повторный changeLanguage тем же
    // кодом безвреден. Компаньону переводить нечего, лишний listener не мешает.
    BrowserWindow.getAllWindows().forEach((win) => {
      win.webContents.send('settings:uiLanguageChanged', lang);
    });
    return lang;
  });

  // --- Анонимная статистика использования ---
  // Тумблер Settings → Privacy. Мутатор возвращает актуальное значение; события
  // включения/выключения отправляет сам модуль аналитики (порядок важен — см. там).
  ipcMain.handle('settings:getAnalyticsEnabled', () => getAnalyticsEnabled());

  ipcMain.handle('settings:setAnalyticsEnabled', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      return Promise.reject(new Error('enabled must be a boolean'));
    }
    setAnalyticsEnabled(enabled);
    return getAnalyticsEnabled();
  });

  // Нативный выбор ДИРЕКТОРИИ (кнопка «…»): режим openDirectory — ОС даёт выбрать
  // только папку, файлы неселектируемы. Возвращает абсолютный путь или null (отмена).
  ipcMain.handle('settings:pickDirectory', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });
}

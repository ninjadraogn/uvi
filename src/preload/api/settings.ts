import { ipcRenderer } from 'electron';

// Пользовательские настройки приложения (зеркало src/main/ipc/settings.ts, домен
// `settings:`): barge-in в ALWAYS, wake word, approval-политика и
// ФС-доступ агента. Типы самодостаточны (renderer не импортирует src/main).

export type BargeInSensitivity = 'low' | 'medium' | 'high';

/** Режим прослушивания микрофона (зеркало VoiceMode в main и renderer). */
export type VoiceMode = 'ptt' | 'always';

export interface VoiceBargeInSettings {
  enabled: boolean;
  sensitivity: BargeInSensitivity;
}

/** Настройки wake word (зеркало WakeWordSettings в main). */
export interface WakeWordSettings {
  enabled: boolean;
  name: string;
}

/** Настройки субтитров поверх аватара (зеркало SubtitlesSettings в main). */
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

/** Уровень автономии approval-гейта агента (зеркало AgentApprovalPolicy в main). */
export type AgentApprovalPolicy = 'ask' | 'balanced' | 'autonomous';

/** Снимок настроек approval (политика + текущий allowlist «всегда разрешать»). */
export interface AgentApprovalSettings {
  policy: AgentApprovalPolicy;
  allowlist: string[];
}

/** Группа страницы Settings → Tools (зеркало BuiltinToolGroup в main). */
export type BuiltinToolGroup =
  | 'screen'
  | 'web'
  | 'files-read'
  | 'files-write'
  | 'apps'
  | 'memory'
  | 'time'
  | 'system'
  | 'messengers'
  | 'other';

/** Снимок настроек Settings → Tools (зеркало BuiltinToolsState в main). */
export interface BuiltinToolsState {
  /** Общий выключатель встроенных тулов. */
  enabled: boolean;
  /** Тулы страницы по группам с ручным состоянием (порядок задаёт main); risk — тир approval. */
  groups: {
    id: BuiltinToolGroup;
    tools: { name: string; risk: 'safe' | 'sensitive' | 'dangerous'; enabled: boolean }[];
  }[];
}

/** Результат добавления ФС-корня (зеркало AddFsRootResult в main). */
export type AddFsRootResult = { ok: true; roots: string[] } | { ok: false; error: string };

/** Статус API-сервера (зеркало ApiServerStatus в main). */
export interface ApiServerStatus {
  running: boolean;
  error: string | null;
}

export interface ApiTokenScopes {
  allowTools: boolean;
  allowSendFile: boolean;
  allowSaveAttachment: boolean;
  allowResetSession: boolean;
  allowVoice: boolean;
  allowAttachments: boolean;
}

/** Настройки API-сервера + живой статус (зеркало ApiServerSettings в main). */
export interface ApiServerSettings {
  enabled: boolean;
  port: number;
  lan: boolean;
  /** Пусто, пока сервер ни разу не включали (токен рождается при первом включении). */
  token: string;
  profileId: string;
  webhookAllowlist: string[];
  hasWebhookSecret: boolean;
  scopes: ApiTokenScopes;
  status: ApiServerStatus;
}

export interface BackgroundPrivacySettings {
  quitOnWindowClose: boolean;
  muteMicOnTrayHide: boolean;
  globalPttHotkey: string;
  pttRegistered: boolean;
  pttHotkeyError: string | null;
}

export interface AvatarAnimationSettings {
  profileId: string;
  openAniGesturesEnabled: boolean;
  idleAnimationsEnabled: boolean;
}

export const settingsApi = {
  getAvatarAnimation: () =>
    ipcRenderer.invoke('settings:getAvatarAnimation') as Promise<AvatarAnimationSettings>,
  setAvatarAnimation: (
    profileId: string,
    key: 'openAniGesturesEnabled' | 'idleAnimationsEnabled',
    enabled: boolean,
  ) =>
    ipcRenderer.invoke(
      'settings:setAvatarAnimation',
      profileId,
      key,
      enabled,
    ) as Promise<AvatarAnimationSettings>,
  onAvatarAnimationChanged: (cb: (settings: AvatarAnimationSettings) => void) => {
    const listener = (_e: unknown, settings: AvatarAnimationSettings): void => cb(settings);
    ipcRenderer.on('settings:avatarAnimationChanged', listener);
    return () => ipcRenderer.removeListener('settings:avatarAnimationChanged', listener);
  },

  getVoiceBargeIn: () =>
    ipcRenderer.invoke('settings:getVoiceBargeIn') as Promise<VoiceBargeInSettings>,
  // Частичное обновление; резолвится полным значением после записи.
  setVoiceBargeIn: (patch: Partial<VoiceBargeInSettings>) =>
    ipcRenderer.invoke('settings:setVoiceBargeIn', patch) as Promise<VoiceBargeInSettings>,

  // --- Режим прослушивания PTT/ALWAYS: персист выбора между запусками ---
  getMicMode: () => ipcRenderer.invoke('settings:getMicMode') as Promise<VoiceMode>,
  setMicMode: (mode: VoiceMode) =>
    ipcRenderer.invoke('settings:setMicMode', mode) as Promise<VoiceMode>,

  // --- Глобальный Mute озвучки: персист тогла между запусками ---
  getMuted: () => ipcRenderer.invoke('settings:getMuted') as Promise<boolean>,
  setMuted: (muted: boolean) => ipcRenderer.invoke('settings:setMuted', muted) as Promise<boolean>,

  // --- Субтитры поверх аватара: Home + окно-компаньон ---
  getSubtitles: () => ipcRenderer.invoke('settings:getSubtitles') as Promise<SubtitlesSettings>,
  // Частичное обновление; резолвится полным значением после записи.
  setSubtitles: (patch: Partial<SubtitlesSettings>) =>
    ipcRenderer.invoke('settings:setSubtitles', patch) as Promise<SubtitlesSettings>,

  // --- Wake word: активация по имени в непрерывном ALWAYS ---
  getWakeWord: () => ipcRenderer.invoke('settings:getWakeWord') as Promise<WakeWordSettings>,
  // Частичное обновление; резолвится полным значением после записи. Включение с
  // пустым именем main отклоняет (reject).
  setWakeWord: (patch: Partial<WakeWordSettings>) =>
    ipcRenderer.invoke('settings:setWakeWord', patch) as Promise<WakeWordSettings>,

  // --- Approval-политика агента ---
  getAgentApproval: () =>
    ipcRenderer.invoke('settings:getAgentApproval') as Promise<AgentApprovalSettings>,
  setAgentApprovalPolicy: (policy: AgentApprovalPolicy) =>
    ipcRenderer.invoke('settings:setAgentApprovalPolicy', policy) as Promise<AgentApprovalSettings>,
  removeAgentAllowlistTool: (name: string) =>
    ipcRenderer.invoke('settings:removeAgentAllowlistTool', name) as Promise<AgentApprovalSettings>,
  clearAgentAllowlist: () =>
    ipcRenderer.invoke('settings:clearAgentAllowlist') as Promise<AgentApprovalSettings>,

  // --- Встроенные инструменты: Settings → Tools ---
  getBuiltinTools: () =>
    ipcRenderer.invoke('settings:getBuiltinTools') as Promise<BuiltinToolsState>,
  // Общий выключатель (ручные состояния тулов main сохраняет).
  setBuiltinToolsEnabled: (enabled: boolean) =>
    ipcRenderer.invoke('settings:setBuiltinToolsEnabled', enabled) as Promise<BuiltinToolsState>,
  setBuiltinToolEnabled: (name: string, enabled: boolean) =>
    ipcRenderer.invoke(
      'settings:setBuiltinToolEnabled',
      name,
      enabled,
    ) as Promise<BuiltinToolsState>,

  // --- Разрешённые папки встроенных файловых инструментов ---
  getAgentFsRoots: () => ipcRenderer.invoke('settings:getAgentFsRoots') as Promise<string[]>,
  addAgentFsRoot: (path: string) =>
    ipcRenderer.invoke('settings:addAgentFsRoot', path) as Promise<AddFsRootResult>,
  removeAgentFsRoot: (path: string) =>
    ipcRenderer.invoke('settings:removeAgentFsRoot', path) as Promise<string[]>,
  // Нативный выбор папки (только директория); null при отмене.
  pickDirectory: () => ipcRenderer.invoke('settings:pickDirectory') as Promise<string | null>,

  // --- Язык интерфейса (i18n) ---
  // null = не задан (первый запуск): renderer возьмёт системный язык или 'en'.
  getUiLanguage: () => ipcRenderer.invoke('settings:getUiLanguage') as Promise<string | null>,
  // Код BCP 47 из списка доступных локалей (валидацию формы держит main).
  setUiLanguage: (lang: string) =>
    ipcRenderer.invoke('settings:setUiLanguage', lang) as Promise<string>,
  // Язык сменили в другом окне (main рассылает всем окнам) — живое применение
  // в долгоживущих вторичных окнах (окно чата).
  onUiLanguageChanged: (cb: (lang: string) => void) => {
    const listener = (_e: unknown, lang: string): void => cb(lang);
    ipcRenderer.on('settings:uiLanguageChanged', listener);
    return () => ipcRenderer.removeListener('settings:uiLanguageChanged', listener);
  },

  // --- Анонимная статистика использования (Settings → Privacy) ---
  // null — в сборке нет аналитики, переключатель остаётся неактивным.
  getAnalyticsEnabled: () =>
    ipcRenderer.invoke('settings:getAnalyticsEnabled') as Promise<boolean | null>,
  // Резолвится актуальным значением после записи (события шлёт main).
  setAnalyticsEnabled: (enabled: boolean) =>
    ipcRenderer.invoke('settings:setAnalyticsEnabled', enabled) as Promise<boolean | null>,

  // --- API-сервер: opt-in HTTP-вход к агенту ---
  getApiServer: () => ipcRenderer.invoke('settings:getApiServer') as Promise<ApiServerSettings>,
  // Частичное обновление; применяется к живому серверу (старт/стоп/рестарт),
  // резолвится полным снимком со статусом.
  setApiServer: (
    patch: Partial<
      Pick<ApiServerSettings, 'enabled' | 'port' | 'lan' | 'profileId' | 'webhookAllowlist' | 'scopes'>
    > & { webhookSecret?: string },
  ) => ipcRenderer.invoke('settings:setApiServer', patch) as Promise<ApiServerSettings>,
  // Перевыпуск токена (старый умирает мгновенно, рестарт сервера не нужен).
  regenerateApiServerToken: () =>
    ipcRenderer.invoke('settings:regenerateApiServerToken') as Promise<ApiServerSettings>,

  getBackgroundPrivacy: () =>
    ipcRenderer.invoke('settings:getBackgroundPrivacy') as Promise<BackgroundPrivacySettings>,
  setBackgroundPrivacy: (patch: Partial<BackgroundPrivacySettings>) =>
    ipcRenderer.invoke('settings:setBackgroundPrivacy', patch) as Promise<BackgroundPrivacySettings>,
};

export type SettingsApi = typeof settingsApi;

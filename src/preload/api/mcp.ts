import { ipcRenderer } from 'electron';

// Каналы mcp: для UI «Connectors». Настройки и статус подключений хранятся в main.
// Типы зеркалят src/main/mcp/config.ts и src/main/ipc/mcp.ts. Синхронизируйте
// изменения вручную, поскольку renderer собирается отдельно от main.

export type ConnectorTransport = 'http' | 'sse' | 'stdio';
export type ConnectorAuth = 'none' | 'apikey' | 'oauth';
export type McpConnectionStatus = 'connecting' | 'connected' | 'error' | 'disabled' | 'unsupported';

/** Один доверенный чат вотчера (зеркало TrustedChat в main). */
export interface TrustedChat {
  chatId: string;
  label?: string;
  /** Когда отвечать: только на @упоминание бота (дефолт) или на любое сообщение. */
  respondTo: 'mention' | 'all';
}

/** Зеркало WatchPolicy. Правила доверенных чатов действуют независимо от ownerId. */
export interface WatchPolicy {
  ownerId?: string;
  trustedChats?: TrustedChat[];
  ignoreSelf?: boolean;
  /** Озвучивать ответы на входящие этого коннектора (дефолт TRUE — не задано ⇒ проговариваем). */
  voiceOnInbound?: boolean;
}

/** Строка списка: резолвнутый коннектор/пресет + статус подключения + флаги. */
export interface ConnectorView {
  id: string;
  source: 'preset' | 'custom';
  presetId?: string;
  configured: boolean;
  name: string;
  description: string;
  transport: ConnectorTransport;
  url?: string;
  /** stdio — имя npm-пакета сервера (read-only показ в модалке). */
  package?: string;
  /** stdio custom — локальный источник: путь к тарболу npm pack. */
  packageTarball?: string;
  /** stdio — аргументы командной строки серверу. */
  args?: string[];
  /** stdio — переменные окружения (конфиг/секреты, показываются открыто). */
  env?: Record<string, string>;
  /** stdio-пресет — плейсхолдеры-примеры для value-инпутов env, по ключу (UI-подсказка). */
  envPlaceholders?: Record<string, string>;
  /** Показывать ли редактор Arguments (custom — всегда; пресет — `editableArgs`, opt-in). */
  editableArgs: boolean;
  /** Показывать ли редактор Environment variables (custom — всегда; пресет — `editableEnv`). */
  editableEnv: boolean;
  /** Скрыть поле имени пакета в модалке (наши закрытые паки, флаг каталога `hidePackage`). */
  hidePackage: boolean;
  auth: ConnectorAuth;
  enabled: boolean;
  /** Другие профили, где коннектор включён; кастомный удаляется, только пока пусто. */
  usedInProfiles: string[];
  status: McpConnectionStatus;
  toolNames: string[];
  error?: string;
  hasApiKey: boolean;
  hasOAuthCreds: boolean;
  requiresClientCreds: boolean;
  authorized: boolean;
  /** Пост-коннектный вход (stdio-сервер с собственным OAuth): подпись кнопки Sign in. */
  signIn?: { label: string };
  /** Watch-пресет: модалка показывает секцию Owner / Trusted chats / озвучка. */
  watch: boolean;
  /** Политика вотчера — только у сконфигуренного watch-коннектора. */
  watchPolicy?: WatchPolicy;
  /** Платформенные тексты watch-секции (зеркало ipc/mcp.ts). */
  watchUi?: { ownerHint: string; chatPlaceholder: string; trustedNote?: string };
  targetProfileId?: string;
  needsProfileGrant?: boolean;
}

/** Черновик кастомного коннектора из формы (без id/presetId). */
export interface CustomConnectorDraft {
  name?: string;
  description?: string;
  transport?: ConnectorTransport;
  url?: string;
  /** stdio — имя npm-пакета сервера (модель ввода custom); ставится on-demand в workspace. */
  package?: string;
  packageVersion?: string;
  /**
   * stdio — ЛОКАЛЬНЫЙ источник: путь к тарболу npm pack (.tgz). Непустой ⇒ пакет
   * ставится из файла, имя main выводит из манифеста сам; пустая строка ⇒ явная очистка источника
   * (updateCustom мержит патч — ключ надо прислать). У stdio-черновиков шлём ключ всегда.
   */
  packageTarball?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  auth?: ConnectorAuth;
  apiKey?: string;
  apiKeyHeader?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  enabled?: boolean;
}

/**
 * Конфигурация пресета при Connect: секреты (apiKey/oauth) + опц. переопределение args/env у
 * stdio-пресета (дефолты идут из каталога; пользователь может их поменять, напр. режим запуска
 * Playwright `--extension`/`--user-data-dir` или другой браузер). Очистка args/env ⇒ возврат к
 * дефолту каталога (резолв в config.ts).
 */
export interface PresetConfig {
  apiKey?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Вход проверки подключения (Test): черновик ИЛИ {presetId, apiKey?}. */
export type TestConnectInput = CustomConnectorDraft & { presetId?: string };

/** Вход OAuth-входа: новый custom-черновик ИЛИ {presetId,…} ИЛИ {id} существующего. */
export type OAuthConnectInput = CustomConnectorDraft & { id?: string; presetId?: string };

/**
 * Тексты страницы, которую браузер показывает после OAuth-редиректа (рисует main —
 * `mcp/oauth-page.ts`, там же английский фолбэк). i18n живёт в renderer, поэтому строки едут
 * вместе с вызовом входа. Зеркало `OAuthPageLabels` из main.
 */
export interface OAuthPageLabels {
  /** Язык UI для `<html lang>` (i18n.language). */
  lang: string;
  /** Заголовок вкладки браузера — имя приложения. */
  appName: string;
  successTitle: string;
  successText: string;
  errorTitle: string;
  errorText: string;
}

/** Результат проверки подключения. */
export type McpTestResult = { ok: true; toolNames: string[] } | { ok: false; error: string };

/** Результат выбора локального тарбола (mcp:pickTarball): null — диалог отменён. */
export type TarballPickResult = { path: string; name: string; version: string } | null;

/** Результат запуска пост-коннектного входа (Sign in). awaiting:true ⇒ браузер открыт, ждём. */
export type McpSignInResult = { ok: true; awaiting: boolean } | { ok: false; error: string };

export const mcpApi = {
  list: () => ipcRenderer.invoke('mcp:list') as Promise<ConnectorView[]>,
  refresh: () => ipcRenderer.invoke('mcp:refresh') as Promise<ConnectorView[]>,
  addCustom: (draft: CustomConnectorDraft) =>
    ipcRenderer.invoke('mcp:addCustom', draft) as Promise<ConnectorView[]>,
  updateCustom: (id: string, patch: CustomConnectorDraft) =>
    ipcRenderer.invoke('mcp:updateCustom', id, patch) as Promise<ConnectorView[]>,
  configurePreset: (presetId: string, config?: PresetConfig) =>
    ipcRenderer.invoke('mcp:configurePreset', presetId, config) as Promise<ConnectorView[]>,
  remove: (id: string) => ipcRenderer.invoke('mcp:remove', id) as Promise<ConnectorView[]>,
  disableInOtherProfiles: (id: string) =>
    ipcRenderer.invoke('mcp:disableInOtherProfiles', id) as Promise<ConnectorView[]>,
  setEnabled: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('mcp:setEnabled', id, enabled) as Promise<ConnectorView[]>,
  /** Политика вотчера: Owner ID / доверенные чаты / озвучка. Перезапускает только петлю. */
  setWatchPolicy: (id: string, policy: WatchPolicy) =>
    ipcRenderer.invoke('mcp:setWatchPolicy', id, policy) as Promise<ConnectorView[]>,
  testConnect: (input: TestConnectInput) =>
    ipcRenderer.invoke('mcp:testConnect', input) as Promise<McpTestResult>,
  /** Нативный диалог выбора .tgz + чтение имени/версии пакета из манифеста тарбола. */
  pickTarball: () => ipcRenderer.invoke('mcp:pickTarball') as Promise<TarballPickResult>,
  /** Интерактивный OAuth-ВХОД (открывает браузер, сохраняет токены). НЕ подключает — это
   *  отдельный шаг (setEnabled). Возвращает обновлённый список + id коннектора.
   *  `pageLabels` — тексты страницы колбэка в браузере на языке UI. */
  oauthLogin: (input: OAuthConnectInput, pageLabels?: OAuthPageLabels) =>
    ipcRenderer.invoke('mcp:oauthLogin', input, pageLabels) as Promise<{
      connectors: ConnectorView[];
      id: string;
    }>,
  /** Прервать идущий OAuth-вход (отмена пользователем / закрытие модалки). */
  oauthCancel: () => ipcRenderer.invoke('mcp:oauthCancel') as Promise<void>,
  /** OAuth logout: очистить токены + отключить. */
  oauthLogout: (id: string) =>
    ipcRenderer.invoke('mcp:oauthLogout', id) as Promise<ConnectorView[]>,
  /** Пост-коннектный вход (Sign in): запустить вход сервера (Calendar — открыть OAuth-URL; Gmail — spawn `auth`). */
  signIn: (id: string) => ipcRenderer.invoke('mcp:signIn', id) as Promise<McpSignInResult>,
  /** Прервать идущий вход (Cancel). Для spawn-входа (Gmail) — kill процесса. */
  signInCancel: () => ipcRenderer.invoke('mcp:signInCancel') as Promise<void>,
  /** Живая проверка статуса входа (модалка на открытии + поллинг завершения): true/false или null. */
  authStatus: (id: string) => ipcRenderer.invoke('mcp:authStatus', id) as Promise<boolean | null>,
  getDisabledTools: () =>
    ipcRenderer.invoke('mcp:getDisabledTools') as Promise<Record<string, boolean>>,
  setToolEnabled: (toolName: string, enabled: boolean) =>
    ipcRenderer.invoke('mcp:setToolEnabled', toolName, enabled) as Promise<Record<string, boolean>>,
  approveTarballHash: (id: string) =>
    ipcRenderer.invoke('mcp:approveTarballHash', id) as Promise<ConnectorView[]>,
  approveToolsHash: (id: string) =>
    ipcRenderer.invoke('mcp:approveToolsHash', id) as Promise<ConnectorView[]>,
  setTargetProfile: (id: string, profileId: string) =>
    ipcRenderer.invoke('mcp:setTargetProfile', id, profileId) as Promise<ConnectorView[]>,
  grantProfileAccess: (id: string) =>
    ipcRenderer.invoke('mcp:grantProfileAccess', id) as Promise<ConnectorView[]>,
};

export type McpApi = typeof mcpApi;

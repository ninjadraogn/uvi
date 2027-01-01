import { create } from 'zustand';

// Слой MCP-коннекторов: тонкая Zustand-обёртка над IPC (`window.electronMcp`, домен `mcp:`).
// Держит список коннекторов (резолвнутые + доступные пресеты со статусом) и действия,
// читающие/пишущие через main; мутаторы возвращают свежий список — кладём его в стор. UI
// (страница Connectors + карточка) читает `connectors` и зовёт действия; ошибки для
// показа пользователю пробрасываем наружу (страница решает, где их отрисовать — глобальный
// Alert / formError модалки / результат Test). Образец паттерна — useSessionStore.
//
// Типы выводим из API на window (единый источник — src/preload/api/mcp.ts), не дублируем.

export type Connector = Awaited<ReturnType<typeof window.electronMcp.list>>[number];
export type ConnectorDraft = Parameters<typeof window.electronMcp.addCustom>[0];
export type ConnectorTransport = Connector['transport'];
export type ConnectorAuth = Connector['auth'];
export type PresetConfig = NonNullable<Parameters<typeof window.electronMcp.configurePreset>[1]>;
export type TestConnectInput = Parameters<typeof window.electronMcp.testConnect>[0];
export type McpTestResult = Awaited<ReturnType<typeof window.electronMcp.testConnect>>;
export type TarballPick = NonNullable<Awaited<ReturnType<typeof window.electronMcp.pickTarball>>>;
export type OAuthConnectInput = Parameters<typeof window.electronMcp.oauthLogin>[0];
export type OAuthPageLabels = NonNullable<Parameters<typeof window.electronMcp.oauthLogin>[1]>;
export type McpSignInResult = Awaited<ReturnType<typeof window.electronMcp.signIn>>;
export type WatchPolicy = Parameters<typeof window.electronMcp.setWatchPolicy>[1];
export type TrustedChat = NonNullable<WatchPolicy['trustedChats']>[number];

interface ConnectorsState {
  /** Список коннекторов (null — ещё не загружали). Свежий список кладут все мутаторы. */
  connectors: Connector[] | null;

  /** Перечитать список (без переподключения). */
  refreshList: () => Promise<void>;
  /** Перечитать конфиг и переподключить изменившееся (кнопка Refresh). */
  refresh: () => Promise<void>;
  /** Добавить кастомный коннектор и подключить. */
  addCustom: (draft: ConnectorDraft) => Promise<void>;
  updateCustom: (id: string, patch: ConnectorDraft) => Promise<void>;
  /** Сконфигурировать пресет (секреты + опц. override args/env stdio) и подключить. */
  configurePreset: (presetId: string, config?: PresetConfig) => Promise<void>;
  /** Удалить коннектор (только кастомный). */
  remove: (id: string) => Promise<void>;
  /** Выключить коннектор в других профилях — после этого кастомный можно удалить. */
  disableInOtherProfiles: (id: string) => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  /** Политика вотчера: Owner ID / доверенные чаты / озвучка. Перезапускает только петлю. */
  setWatchPolicy: (id: string, policy: WatchPolicy) => Promise<void>;
  /** Проверить подключение без сохранения (результат не меняет стор). */
  testConnect: (input: TestConnectInput) => Promise<McpTestResult>;
  /** Выбор локального тарбола (.tgz): нативный диалог + манифест. null — отменено. */
  pickTarball: () => Promise<TarballPick | null>;
  /** OAuth-ВХОД: открыть браузер, сохранить токены (НЕ подключает). Возвращает id коннектора.
   *  `pageLabels` — тексты страницы колбэка в браузере на языке UI. */
  oauthLogin: (input: OAuthConnectInput, pageLabels?: OAuthPageLabels) => Promise<string>;
  /** Прервать идущий OAuth-вход (отмена / закрытие модалки). */
  oauthCancel: () => Promise<void>;
  /** OAuth logout: очистить токены + отключить. */
  oauthLogout: (id: string) => Promise<void>;
  /** Пост-коннектный вход (Sign in): запустить вход сервера. Не мутирует список. */
  signIn: (id: string) => Promise<McpSignInResult>;
  signInCancel: () => Promise<void>;
  /** Живая проверка статуса входа (модалка на открытии + поллинг завершения). */
  authStatus: (id: string) => Promise<boolean | null>;
  getDisabledTools: () => Promise<Record<string, boolean>>;
  setToolEnabled: (toolName: string, enabled: boolean) => Promise<Record<string, boolean>>;
  approveTarballHash: (id: string) => Promise<void>;
  approveToolsHash: (id: string) => Promise<void>;
  setTargetProfile: (id: string, profileId: string) => Promise<void>;
  grantProfileAccess: (id: string) => Promise<void>;
}

export const useConnectorsStore = create<ConnectorsState>((set) => ({
  connectors: null,

  refreshList: async () => set({ connectors: await window.electronMcp.list() }),
  refresh: async () => set({ connectors: await window.electronMcp.refresh() }),
  addCustom: async (draft) => set({ connectors: await window.electronMcp.addCustom(draft) }),
  updateCustom: async (id, patch) =>
    set({ connectors: await window.electronMcp.updateCustom(id, patch) }),
  configurePreset: async (presetId, config) =>
    set({ connectors: await window.electronMcp.configurePreset(presetId, config) }),
  remove: async (id) => set({ connectors: await window.electronMcp.remove(id) }),
  disableInOtherProfiles: async (id) =>
    set({ connectors: await window.electronMcp.disableInOtherProfiles(id) }),
  setEnabled: async (id, enabled) =>
    set({ connectors: await window.electronMcp.setEnabled(id, enabled) }),
  setWatchPolicy: async (id, policy) =>
    set({ connectors: await window.electronMcp.setWatchPolicy(id, policy) }),
  testConnect: (input) => window.electronMcp.testConnect(input),
  pickTarball: () => window.electronMcp.pickTarball(),
  oauthLogin: async (input, pageLabels) => {
    try {
      const { connectors, id } = await window.electronMcp.oauthLogin(input, pageLabels);
      set({ connectors });
      return id;
    } catch (e) {
      // Вход не прошёл/отменён: main мог изменить состояние (пресет сконфигурён / новый custom
      // откатан) — ресинкаем список, чтобы карточки не разъехались, и пробрасываем ошибку.
      set({ connectors: await window.electronMcp.list() });
      throw e;
    }
  },
  oauthCancel: () => window.electronMcp.oauthCancel(),
  oauthLogout: async (id) => set({ connectors: await window.electronMcp.oauthLogout(id) }),
  signIn: (id) => window.electronMcp.signIn(id),
  signInCancel: () => window.electronMcp.signInCancel(),
  authStatus: (id) => window.electronMcp.authStatus(id),
  getDisabledTools: () => window.electronMcp.getDisabledTools(),
  setToolEnabled: (toolName, enabled) => window.electronMcp.setToolEnabled(toolName, enabled),
  approveTarballHash: async (id) =>
    set({ connectors: await window.electronMcp.approveTarballHash(id) }),
  approveToolsHash: async (id) =>
    set({ connectors: await window.electronMcp.approveToolsHash(id) }),
  setTargetProfile: async (id, profileId) =>
    set({ connectors: await window.electronMcp.setTargetProfile(id, profileId) }),
  grantProfileAccess: async (id) =>
    set({ connectors: await window.electronMcp.grantProfileAccess(id) }),
}));

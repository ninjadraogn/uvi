import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import {
  listResolvedConnectors,
  availablePresets,
  PRESET_CATALOG,
  resolveConnector,
  toConnectionTarget,
  addCustomConnector,
  updateConnector,
  removeConnector,
  setConnectorEnabled,
  grantConnectorProfileAccess,
  setConnectorTargetProfile,
  configurePreset,
  getPreset,
  getStoredConnectors,
  getResolvedConnector,
  type ResolvedConnector,
  type PresetCatalogEntry,
  type ConnectorTransport,
  type ConnectorAuth,
  type CustomConnectorDraft,
  type StoredConnector,
  type WatchPolicy,
  type TrustedChat,
} from '../mcp/config';
import {
  refreshMcp,
  getConnectorStatus,
  mcpSignIn,
  mcpSignInCancel,
  mcpAuthStatus,
  type McpConnectionStatus,
  type McpSignInResult,
} from '../mcp/manager';
import { probeMcpServer } from '../agent/tools/mcp';
import { isPresetAvailable, readTarballManifest } from '../mcp/stdio-runtime';
import { runOAuthLogin, clearOAuth, cancelOAuthLogin, hasOAuthTokens } from '../mcp/oauth';
import { sanitizeOAuthPageLabels } from '../mcp/oauth-page';
import { clearFlagInOtherProfiles, flagUsageInOtherProfiles } from '../profiles/usage';
import { getActiveProfileId } from '../profiles/registry';
import { getAgentFsRoots } from '../agent/fs-access';
import { getMcpDisabledTools, setMcpToolEnabled } from '../agent/builtin-tools';
import {
  computeFileSha256,
  isExactSemverVersion,
  validateTarballLocation,
} from '../security/mcp-integrity';
import { validateRemoteMcpUrl } from '../security/url';

// Домен mcp: связывает UI «Connectors» с настройками в workspace/mcp.json
// и менеджером подключений. При изменении конфигурации refreshMcp обновляет
// подключения без перезапуска приложения.

/** Строка списка для UI: резолвнутый коннектор/пресет + рантайм-статус + флаги. */
export interface ConnectorView {
  id: string;
  source: 'preset' | 'custom';
  presetId?: string;
  /** Сконфигурён (есть в хранилище). false — доступный пресет из каталога. */
  configured: boolean;
  name: string;
  description: string;
  transport: ConnectorTransport;
  url?: string;
  /** stdio — имя npm-пакета сервера (для read-only показа в модалке). */
  package?: string;
  /** stdio custom — локальный источник: путь к тарболу npm pack. */
  packageTarball?: string;
  /** stdio — аргументы командной строки серверу (правятся в форме). */
  args?: string[];
  /** stdio — переменные окружения (конфиг/секреты; показываются открыто, локальный конфиг). */
  env?: Record<string, string>;
  /** stdio-пресет — плейсхолдеры-примеры для value-инпутов env, по ключу (только UI-подсказка). */
  envPlaceholders?: Record<string, string>;
  /**
   * Показывать ли редактор Arguments в UI. custom — всегда true; пресет — по флагу каталога
   * (`editableArgs`, opt-in). Если false, args пресета сюда НЕ кладутся (не уезжают в renderer) —
   * подключение в main всё равно берёт их из каталога.
   */
  editableArgs: boolean;
  /** Показывать ли редактор Environment variables. custom — всегда true; пресет — `editableEnv`. */
  editableEnv: boolean;
  /** Скрыть поле имени пакета в модалке (наши закрытые паки, флаг каталога `hidePackage`). */
  hidePackage: boolean;
  auth: ConnectorAuth;
  enabled: boolean;
  /**
   * Другие профили, где коннектор включён. Удалять можно только кастомные
   * коннекторы, и только пока список пуст; у пресетов — справочно.
   */
  usedInProfiles: string[];
  /** Статус подключения. Несконфигуренный пресет — 'disabled' (карточка статус не показывает: гейт
   *  по `configured`; отдельного 'available' больше нет — он был чисто UI-маркером). */
  status: McpConnectionStatus;
  toolNames: string[];
  error?: string;
  /** Секрет хранится (для маскировки в UI — само значение наружу НЕ отдаём в списке). */
  hasApiKey: boolean;
  hasOAuthCreds: boolean;
  /** OAuth-пресет требует юзерские clientId/secret (UI покажет поля). */
  requiresClientCreds: boolean;
  /** OAuth: есть сохранённые токены (авторизован) — UI показывает Connect вместо Sign in. */
  authorized: boolean;
  /**
   * Пост-коннектный вход (stdio-сервер с собственным OAuth, напр. Google Calendar). Наружу отдаём
   * лишь подпись кнопки — имена тулов/args/предикат остаются в main. Есть ⇒ модалка показывает
   * секцию входа (статус + Sign in).
   */
  signIn?: { label: string };
  /** Watch-пресет: модалка показывает секцию Owner/Trusted chats/озвучка. */
  watch: boolean;
  /** Политика вотчера — plain-данные для формы (функций профиля тут нет). */
  watchPolicy?: WatchPolicy;
  /** Платформенные тексты watch-секции — plain-строки из WatchProfile.ui. */
  watchUi?: { ownerHint: string; chatPlaceholder: string; trustedNote?: string };
  /** Pinned target profile ID for watch connectors. */
  targetProfileId?: string;
  /** True when this connector holds credentials scoped to other profiles and needs explicit grant. */
  needsProfileGrant?: boolean;
}

/** Результат проверки подключения (Test). */
export type McpTestResult = { ok: true; toolNames: string[] } | { ok: false; error: string };

function toView(c: ResolvedConnector, usage: Map<string, string[]>): ConnectorView {
  const rt = getConnectorStatus(c.id);
  // Редакторы Arguments/Env: у custom всегда; у пресета — по раздельным флагам каталога. Если блок
  // скрыт, его значения НЕ отдаём в renderer (секреты пресета не светятся), подключение в main
  // берёт их из каталога.
  const editableArgs = c.source === 'custom' || !!c.editableArgs;
  const editableEnv = c.source === 'custom' || !!c.editableEnv;
  const activeProfile = getActiveProfileId();
  const hasSecrets = !!(
    c.apiKey ||
    c.oauthClientSecret ||
    (c.env && Object.values(c.env).some((v) => v.trim().length > 0))
  );
  const needsProfileGrant =
    hasSecrets &&
    Array.isArray(c.allowedProfileIds) &&
    c.allowedProfileIds.length > 0 &&
    !c.allowedProfileIds.includes(activeProfile);
  return {
    id: c.id,
    source: c.source,
    presetId: c.presetId,
    configured: true,
    name: c.name,
    description: c.description,
    transport: c.transport,
    url: c.url,
    package: c.package,
    packageTarball: c.packageTarball, // только custom (резолв не пускает его в пресеты)
    args: editableArgs ? c.args : undefined,
    env: editableEnv ? c.env : undefined,
    envPlaceholders: editableEnv ? c.envPlaceholders : undefined,
    editableArgs,
    editableEnv,
    hidePackage: !!c.hidePackage,
    auth: c.auth,
    enabled: c.enabled,
    usedInProfiles: usage.get(c.id) ?? [],
    status: rt?.status ?? (c.enabled ? 'connecting' : 'disabled'),
    toolNames: rt?.toolNames ?? [],
    error: rt?.error,
    hasApiKey: !!c.apiKey,
    hasOAuthCreds: !!(c.oauthClientId || c.oauthClientSecret),
    requiresClientCreds: !!c.requiresClientCreds,
    authorized: c.auth === 'oauth' ? hasOAuthTokens(c.id) : false,
    signIn: c.signIn ? { label: c.signIn.label ?? 'Sign in' } : undefined,
    watch: !!c.watch,
    watchPolicy: c.watch ? c.watchPolicy : undefined,
    watchUi: c.watch?.ui,
    targetProfileId: c.targetProfileId,
    needsProfileGrant,
  };
}

function presetToView(p: PresetCatalogEntry): ConnectorView {
  const editableArgs = !!p.editableArgs;
  const editableEnv = !!p.editableEnv;
  return {
    id: p.id,
    source: 'preset',
    presetId: p.id,
    configured: false,
    name: p.name,
    description: p.description,
    transport: p.transport,
    url: p.url,
    package: p.package,
    args: editableArgs ? p.args : undefined,
    env: editableEnv ? p.env : undefined,
    envPlaceholders: editableEnv ? p.envPlaceholders : undefined,
    editableArgs,
    editableEnv,
    hidePackage: !!p.hidePackage,
    auth: p.auth,
    enabled: false,
    usedInProfiles: [],
    // Несконфигуренный пресет: карточка статус не показывает (гейт по `configured`); 'disabled' —
    // нейтральное «неактивно» (все чтения c.status в UI смотрят только на 'connected'/'error').
    status: 'disabled',
    toolNames: [],
    hasApiKey: false,
    hasOAuthCreds: false,
    requiresClientCreds: !!p.requiresClientCreds,
    authorized: false,
    signIn: p.signIn ? { label: p.signIn.label ?? 'Sign in' } : undefined,
    watch: !!p.watch,
    watchUi: p.watch?.ui,
  };
}

function buildList(): ConnectorView[] {
  const usage = flagUsageInOtherProfiles('connectorsEnabled');
  const configured = listResolvedConnectors().map((c) => toView(c, usage));
  const presets = availablePresets().map(presetToView);
  // Единый СТАБИЛЬНЫЙ порядок, НЕ зависящий от истории настройки (порядка mcp.json):
  //  - пресеты — по позиции в PRESET_CATALOG (настроен пресет или ещё нет — неважно, порядок один);
  //  - custom — единой группой ПОСЛЕ всех пресетов, в порядке добавления (mcp.json).
  // Исходный индекс сохраняет порядок записей с одинаковым рангом. Renderer получает готовый список.
  const rank = new Map(PRESET_CATALOG.map((p, i) => [p.id, i]));
  const customRank = PRESET_CATALOG.length; // custom (и осиротевшие пресеты) — после всех пресетов
  const rankOf = (c: ConnectorView): number =>
    c.source === 'preset' ? (rank.get(c.presetId ?? '') ?? customRank) : customRank;
  return [...configured, ...presets]
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rankOf(a.c) - rankOf(b.c) || a.i - b.i)
    .map((x) => x.c);
}

// Валидация политики вотчера на границе: нормализуем в чистый WatchPolicy, отбрасывая
// мусорные поля/строки. Невалидная форма → null (reject).
function parseWatchPolicy(v: unknown): WatchPolicy | null {
  if (!v || typeof v !== 'object') return null;
  const p = v as Record<string, unknown>;
  const out: WatchPolicy = {};
  if (p.ownerId !== undefined) {
    if (typeof p.ownerId !== 'string') return null;
    out.ownerId = p.ownerId.trim();
  }
  if (p.voiceOnInbound !== undefined) {
    if (typeof p.voiceOnInbound !== 'boolean') return null;
    out.voiceOnInbound = p.voiceOnInbound;
  }
  if (p.ignoreSelf !== undefined) {
    if (typeof p.ignoreSelf !== 'boolean') return null;
    out.ignoreSelf = p.ignoreSelf;
  }
  if (p.trustedChats !== undefined) {
    if (!Array.isArray(p.trustedChats)) return null;
    const chats: TrustedChat[] = [];
    for (const c of p.trustedChats as unknown[]) {
      if (!c || typeof c !== 'object') return null;
      const t = c as Record<string, unknown>;
      if (typeof t.chatId !== 'string' || !t.chatId.trim()) return null;
      if (t.respondTo !== 'mention' && t.respondTo !== 'all') return null;
      if (t.label !== undefined && typeof t.label !== 'string') return null;
      chats.push({
        chatId: t.chatId.trim(),
        respondTo: t.respondTo,
        ...(typeof t.label === 'string' && t.label.trim() ? { label: t.label.trim() } : {}),
      });
    }
    out.trustedChats = chats;
  }
  return out;
}

// Лёгкая валидация черновика кастомного коннектора на границе.
function isCustomDraft(v: unknown): v is CustomConnectorDraft {
  if (!v || typeof v !== 'object') return false;
  const d = v as CustomConnectorDraft;
  const transport = d.transport ?? (d.package || d.packageTarball || d.command ? 'stdio' : 'http');
  if (transport === 'stdio') {
    // имя npm-пакета ИЛИ локальный тарбол (имя выведет normalizeTarballSource)
    return (
      (typeof d.package === 'string' && d.package.length > 0) ||
      (typeof d.packageTarball === 'string' && d.packageTarball.trim().length > 0)
    );
  }
  return typeof d.url === 'string' && d.url.length > 0; // http/sse требуют url
}

/**
 * Нормализовать локальный источник пакета в черновике/патче custom stdio: непустой
 * путь → перечитать манифест тарбола В MAIN (renderer'у не верим) и вывести из него имя пакета —
 * единый источник истины (по имени ключуется кеш установки и резолвится entry.js); версию не
 * пиним — переустановку ведёт штамп файла в stdio-runtime. Пустое значение при ПРИСУТСТВУЮЩЕМ
 * ключе → явный undefined: updateConnector мержит патч, и без явного ключа смену источника
 * local→npm было бы не применить (electron-store при записи undefined-ключ отбрасывает). Бросает
 * с понятным текстом, если файл не читается как npm-тарбол. `existing` (update-путь): путь НЕ
 * менялся → имя берём из хранилища без перечитывания манифеста — правка env/args сохраняется,
 * даже если тарбол уже удалён с диска (установка и так fail-soft, см. stdio-runtime).
 */
async function normalizeTarballSource(
  d: Partial<StoredConnector>,
  existing?: StoredConnector,
): Promise<void> {
  if (!('packageTarball' in d)) return;
  const raw = typeof d.packageTarball === 'string' ? d.packageTarball.trim() : '';
  if (!raw) {
    d.packageTarball = undefined;
    d.tarballSha256 = undefined;
    return;
  }
  if (existing && existing.packageTarball === raw && existing.package) {
    d.packageTarball = raw;
    d.package = existing.package;
    return;
  }
  const forbidden = [...getAgentFsRoots()];
  try {
    const dl = app.getPath('downloads');
    if (dl) forbidden.push(dl);
  } catch {
    // ignore
  }
  const loc = await validateTarballLocation(raw, forbidden);
  if (!loc.ok) throw new Error(loc.error);
  const m = await readTarballManifest(loc.realPath);
  const sha256 = await computeFileSha256(loc.realPath);
  d.packageTarball = loc.realPath;
  d.package = m.name;
  d.packageVersion = undefined;
  d.tarballSha256 = sha256;
}

function validateCustomTransportSecurity(d: Partial<StoredConnector>): void {
  const transport = d.transport ?? (d.package || d.packageTarball || d.command ? 'stdio' : 'http');
  if (transport === 'http' || transport === 'sse') {
    if (d.url) {
      const check = validateRemoteMcpUrl(d.url);
      if (!check.ok) throw new Error(check.error);
      d.url = check.url;
    }
  } else if (transport === 'stdio' && d.package && !d.packageTarball) {
    if (!isExactSemverVersion(d.packageVersion)) {
      throw new Error(
        `Custom npm stdio package "${d.package}" must specify an exact pinned version (e.g. 1.2.3).`,
      );
    }
  }
}

export function registerMcpHandlers(): void {
  // Список коннекторов (сконфигуренные + доступные пресеты) — гидрация UI.
  ipcMain.handle('mcp:list', () => buildList());

  // Перечитать конфиг и привести подключения к нему.
  ipcMain.handle('mcp:refresh', async () => {
    await refreshMcp();
    return buildList();
  });

  // Добавить кастомный коннектор (по умолчанию enabled) и подключить.
  ipcMain.handle('mcp:addCustom', async (_event, draft: unknown) => {
    if (!isCustomDraft(draft)) {
      return Promise.reject(
        new Error('Connector needs a url (http/sse) or an npm package (stdio)'),
      );
    }
    if (!draft.name || typeof draft.name !== 'string') {
      return Promise.reject(new Error('Connector name is required'));
    }
    await normalizeTarballSource(draft); // локальный тарбол → имя пакета из манифеста + SHA-256
    validateCustomTransportSecurity(draft);
    addCustomConnector(draft);
    await refreshMcp();
    return buildList();
  });

  // Обновить кастомный коннектор (поля редактируемы только у custom — проверяем).
  ipcMain.handle('mcp:updateCustom', async (_event, id: unknown, patch: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    if (!patch || typeof patch !== 'object') {
      return Promise.reject(new Error('patch must be an object'));
    }
    const stored = getStoredConnectors().find((c) => c.id === id);
    // Только живой пресет (есть в каталоге) не редактируется; осиротевший резолвится как custom.
    if (stored?.presetId && getPreset(stored.presetId)) {
      return Promise.reject(new Error('Preset connectors are not fully editable'));
    }
    const safePatch = { ...(patch as Partial<StoredConnector>) };
    await normalizeTarballSource(safePatch, stored); // тарбол → имя из манифеста / явная очистка
    validateCustomTransportSecurity({ ...stored, ...safePatch });
    updateConnector(id, safePatch);
    await refreshMcp();
    return buildList();
  });

  // Сконфигурировать пресет (создать/обновить секреты + опц. override args/env у stdio) и подключить.
  ipcMain.handle('mcp:configurePreset', async (_event, presetId: unknown, config: unknown) => {
    if (typeof presetId !== 'string') {
      return Promise.reject(new Error('presetId must be a string'));
    }
    const s = (config && typeof config === 'object' ? config : {}) as {
      apiKey?: string;
      oauthClientId?: string;
      oauthClientSecret?: string;
      args?: string[];
      env?: Record<string, string>;
    };
    const result = configurePreset(presetId, s);
    if (!result) return Promise.reject(new Error('Unknown preset'));
    await refreshMcp();
    return buildList();
  });

  // Удалить коннектор (пресеты удалять нельзя — только кастомные). Чистим и OAuth-токены.
  ipcMain.handle('mcp:remove', async (_event, id: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    const stored = getStoredConnectors().find((c) => c.id === id);
    // Блокируем удаление только живых пресетов (есть в каталоге → вернутся в список как ненастроенные).
    // Осиротевший пресет (его убрали из каталога) резолвится как custom — даём удалить.
    if (stored?.presetId && getPreset(stored.presetId)) {
      return Promise.reject(new Error('Preset connectors cannot be deleted, only disabled'));
    }
    // Включённый в другом профиле — не удаляем: UI предлагает сначала
    // «Выключить в этих профилях»; здесь — страховка границы.
    const usedIn = flagUsageInOtherProfiles('connectorsEnabled').get(id);
    if (usedIn) {
      return Promise.reject(
        new Error(`The connector is enabled in other profiles: ${usedIn.join(', ')}`),
      );
    }
    removeConnector(id);
    clearOAuth(id);
    await refreshMcp();
    return buildList();
  });

  // OAuth-ВХОД: сохранить/обновить конфиг коннектора и запустить интерактивный
  // браузерный флоу (согласие → редирект → токены). НЕ подключает — это отдельный шаг Connect
  // (`mcp:setEnabled(id,true)`). Так авторизация и подключение разделены: после возврата из
  // браузера UI не закрывает модалку, а показывает «Signed in» и кнопку Connect (это снимает
  // хрупкость с обновлением UI сразу после async-возврата). Возвращает список + id коннектора.
  // Вход — как у add/configure: новый custom-черновик ИЛИ {presetId,…} ИЛИ {id}. Второй аргумент —
  // тексты страницы колбэка на языке UI (mcp/oauth-page.ts; битые/пустые поля → английский фолбэк).
  ipcMain.handle(
    'mcp:oauthLogin',
    async (
      _event,
      input: unknown,
      pageLabels: unknown,
    ): Promise<{ connectors: ConnectorView[]; id: string }> => {
      if (!input || typeof input !== 'object') {
        return Promise.reject(new Error('Invalid connector input'));
      }
      const draft = input as Partial<StoredConnector> & { presetId?: string };
      const page = sanitizeOAuthPageLabels(pageLabels);

      // 1. Гарантируем сохранённый коннектор, получаем id. rollbackId — только для НОВОГО custom
      //    (откат при неудачном входе). Сохраняем DISABLED — подключение отдельным Connect.
      let id: string;
      let rollbackId: string | null = null;
      const existing =
        typeof draft.id === 'string' && getStoredConnectors().some((c) => c.id === draft.id);
      if (existing) {
        id = draft.id as string;
        if (!getStoredConnectors().find((c) => c.id === id)?.presetId) updateConnector(id, draft);
      } else if (draft.presetId) {
        const r = configurePreset(draft.presetId, {
          oauthClientId: draft.oauthClientId,
          oauthClientSecret: draft.oauthClientSecret,
        });
        if (!r) return Promise.reject(new Error('Unknown preset'));
        id = r.id;
      } else {
        id = addCustomConnector(draft as CustomConnectorDraft).id;
        rollbackId = id;
      }
      setConnectorEnabled(id, false); // вход не подключает

      // 2. Интерактивный вход. При неудаче нового custom — откатываем создание.
      const c = getResolvedConnector(id);
      if (!c) return Promise.reject(new Error('Connector not found after save'));
      if (c.auth !== 'oauth')
        return Promise.reject(new Error('Connector is not an OAuth connector'));
      try {
        await runOAuthLogin(
          {
            id: c.id,
            url: c.url,
            oauthClientId: c.oauthClientId,
            oauthClientSecret: c.oauthClientSecret,
            scopes: c.scopes,
          },
          page,
        );
      } catch (e) {
        if (rollbackId) {
          removeConnector(rollbackId);
          clearOAuth(rollbackId);
        }
        await refreshMcp();
        throw e;
      }

      // Токены сохранены, коннектор остаётся disabled. Список отражает «авторизован, не подключён».
      await refreshMcp();
      return { connectors: buildList(), id };
    },
  );

  // Отменить идущий OAuth-вход (Google показал терминальную ошибку и не редиректнул назад —
  // прерываем ожидание, чтобы не крутить лоадер до таймаута). Откат нового custom — в catch
  // самого oauthConnect (его промис отклонится отменой).
  ipcMain.handle('mcp:oauthCancel', () => {
    cancelOAuthLogin();
  });

  // OAuth logout: очистить токены (конфиг коннектора остаётся) и отключить.
  ipcMain.handle('mcp:oauthLogout', async (_event, id: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    clearOAuth(id);
    setConnectorEnabled(id, false);
    await refreshMcp();
    return buildList();
  });

  // Политика вотчера коннектора: Owner ID / доверенные чаты / озвучка. Пишется отдельно от
  // configurePreset (правка policy не должна ре-тестировать/форс-включать коннектор); refresh
  // подхватит перезапуском ТОЛЬКО петли вотчера (watchKey в manager) — сервер не переподключается.
  ipcMain.handle('mcp:setWatchPolicy', async (_event, id: unknown, policy: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    const parsed = parseWatchPolicy(policy);
    if (!parsed) return Promise.reject(new Error('Invalid watch policy'));
    if (!getResolvedConnector(id)?.watch) {
      return Promise.reject(new Error('Connector has no message watcher'));
    }
    updateConnector(id, { watchPolicy: parsed });
    await refreshMcp();
    return buildList();
  });

  // Выключить коннектор в других профилях — после этого кастомный можно удалить.
  // Активный профиль не меняется, поэтому refreshMcp не нужен.
  ipcMain.handle('mcp:disableInOtherProfiles', (_event, id: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    if (!isPresetAvailable(id)) return buildList();
    clearFlagInOtherProfiles('connectorsEnabled', id);
    return buildList();
  });

  ipcMain.handle('mcp:setEnabled', async (_event, id: unknown, enabled: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    if (typeof enabled !== 'boolean') return Promise.reject(new Error('enabled must be a boolean'));
    setConnectorEnabled(id, enabled);
    await refreshMcp();
    return buildList();
  });

  // Выбор локального тарбола custom stdio: нативный диалог + чтение манифеста в
  // main — модалка сразу показывает имя/версию пакета и получает понятную ошибку, если файл не
  // npm-тарбол. null — диалог отменён.
  ipcMain.handle(
    'mcp:pickTarball',
    async (event): Promise<{ path: string; name: string; version: string } | null> => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const options = {
        properties: ['openFile' as const],
        filters: [{ name: 'npm package tarball', extensions: ['tgz'] }],
      };
      const res = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options);
      const path = res.filePaths[0];
      if (res.canceled || !path) return null;
      const m = await readTarballManifest(path);
      return { path, name: m.name, version: m.version };
    },
  );

  // Проверить подключение без сохранения (транзиентный probe, без регистрации тулов). Вход —
  // черновик кастомного коннектора ИЛИ {presetId, apiKey?} для проверки пресета с ключом.
  ipcMain.handle('mcp:testConnect', async (_event, input: unknown): Promise<McpTestResult> => {
    if (!input || typeof input !== 'object') {
      return { ok: false, error: 'Invalid connector input' };
    }
    const draft = { ...(input as Partial<StoredConnector> & { presetId?: string }) };
    if (!isPresetAvailable(draft.presetId)) {
      return { ok: false, error: 'This preset is not available in this build' };
    }
    // Локальный тарбол: имя пакета — из манифеста (Test работает до сохранения).
    try {
      await normalizeTarballSource(draft);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    // Собрать временный StoredConnector и резолвнуть (пресет сольёт идентичность из каталога).
    const stored: StoredConnector = { ...draft, id: '__test__' };
    const resolved = resolveConnector(stored);
    if (resolved.auth === 'oauth') {
      return { ok: false, error: 'Connection testing is not available for OAuth connectors' };
    }
    try {
      const target = toConnectionTarget(resolved);
      const toolNames = await probeMcpServer(target);
      return { ok: true, toolNames };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Пост-коннектный вход: запустить вход сервера (для Calendar — открыть OAuth-URL в
  // браузере). Не бросает — mcpSignIn сам отдаёт {ok,awaiting}/{ok:false,error}. Завершение
  // (после браузера) renderer ждёт поллингом mcp:authStatus.
  ipcMain.handle('mcp:signIn', async (_event, id: unknown): Promise<McpSignInResult> => {
    if (typeof id !== 'string') return { ok: false, error: 'Connector id must be a string' };
    return mcpSignIn(id);
  });

  // Прервать идущий вход (Cancel / закрытие модалки). Актуально для spawn-входа (kill процесса);
  // для tool-входа — no-op (там ожидание живёт в renderer-поллинге).
  ipcMain.handle('mcp:signInCancel', () => {
    mcpSignInCancel();
  });

  // Живая проверка статуса входа (модалка на открытии + поллинг завершения). true/false или null.
  ipcMain.handle('mcp:authStatus', async (_event, id: unknown): Promise<boolean | null> => {
    if (typeof id !== 'string') return null;
    return mcpAuthStatus(id);
  });

  // Per-tool MCP enable/disable toggles (Section 1.5)
  ipcMain.handle('mcp:getDisabledTools', () => getMcpDisabledTools());
  ipcMain.handle('mcp:setToolEnabled', (_event, toolName: unknown, enabled: unknown) => {
    if (typeof toolName !== 'string' || !toolName.trim()) {
      return Promise.reject(new Error('toolName must be a non-empty string'));
    }
    if (typeof enabled !== 'boolean') return Promise.reject(new Error('enabled must be a boolean'));
    return setMcpToolEnabled(toolName.trim(), enabled);
  });

  // Explicitly approve updated local .tgz SHA-256 hash after manual inspection
  ipcMain.handle('mcp:approveTarballHash', async (_event, id: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    const stored = getStoredConnectors().find((c) => c.id === id);
    if (!stored?.packageTarball) {
      return Promise.reject(new Error('Connector has no local tarball'));
    }
    const sha256 = await computeFileSha256(stored.packageTarball);
    updateConnector(id, { tarballSha256: sha256 });
    await refreshMcp();
    return buildList();
  });

  // Explicitly reset pinned remote tool-definition hash after user inspects rug-pull change
  ipcMain.handle('mcp:approveToolsHash', async (_event, id: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    updateConnector(id, { pinnedToolsHash: undefined });
    await refreshMcp();
    return buildList();
  });

  // Pin an inbound watch connector to a specific target profile ID
  ipcMain.handle('mcp:setTargetProfile', async (_event, id: unknown, profileId: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    if (typeof profileId !== 'string' || !profileId.trim()) {
      return Promise.reject(new Error('profileId must be a non-empty string'));
    }
    setConnectorTargetProfile(id, profileId.trim());
    await refreshMcp();
    return buildList();
  });

  // Explicitly grant the active profile permission to use an existing connector's credentials
  ipcMain.handle('mcp:grantProfileAccess', async (_event, id: unknown) => {
    if (typeof id !== 'string') return Promise.reject(new Error('Connector id must be a string'));
    grantConnectorProfileAccess(id);
    await refreshMcp();
    return buildList();
  });
}

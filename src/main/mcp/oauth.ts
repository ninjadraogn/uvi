// ============================================
// MCP OAuth — браузерный OAuth 2.1 для remote-коннекторов
// ============================================
// Реализация `OAuthClientProvider` из @ai-sdk/mcp поверх нашего хранилища + Electron-склейка
// редиректа (системный браузер `shell.openExternal` + loopback-HTTP-сервер ловит код). Сам
// OAuth-танец (discovery → [DCR | статические creds] → PKCE → обмен кода → refresh) ведёт SDK
// через функцию `auth()`; от нас — методы провайдера (хранение токенов/verifier/state, отдача
// client-инфо, открытие браузера) и перехват редиректа на loopback.
//
// Две модели creds (обе через один провайдер):
//  - СТАТИЧЕСКИЕ clientId/secret (юзер создал OAuth-приложение, напр. Google «Desktop app» для
//    Gmail) → clientInformation() отдаёт их, DCR пропускается;
//  - ДИНАМИЧЕСКАЯ регистрация (DCR) — если creds нет, SDK сам регистрируется и зовёт
//    saveClientInformation() (Notion/Linear hosted).
//
// Desktop-loopback: Google для desktop-клиентов принимает ЛЮБОЙ порт на 127.0.0.1 (порт в
// проверке игнорируется) — поэтому регистрировать конкретный порт не нужно, берём свободный.
//
// Хранилище токенов — ОТДЕЛЬНЫЙ `workspace/mcp-oauth.json` (electron-store), НЕ в mcp.json:
// токены чувствительнее статических ключей и не предназначены для ручной правки. safeStorage
// НЕ используем (зафиксированное решение «секреты inline, без safeStorage»).

import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { shell } from 'electron';
import Store from 'electron-store';
import {
  auth,
  type OAuthClientProvider,
  type OAuthClientInformation,
  type OAuthClientMetadata,
  type OAuthTokens,
  type OAuthAuthorizationServerInformation,
} from '@ai-sdk/mcp';
import { SITE_URL } from '../links';
import { getWorkspaceDir } from '../paths';
import {
  decryptOAuthState,
  encryptOAuthState,
  hasPlaintextOAuthSecrets,
  type EncryptedOAuthState,
} from '../security/store-secrets';
import { validateExternalUrl } from '../security/url';
import {
  DEFAULT_OAUTH_PAGE_LABELS,
  OAUTH_PAGE_CSP,
  renderOAuthPage,
  type OAuthPageLabels,
} from './oauth-page';

/** Что нужно провайдеру/флоу от коннектора (подмножество ResolvedConnector). */
export interface OAuthConnectorInfo {
  id: string;
  url?: string;
  /** Статические creds (если юзер их ввёл); иначе DCR. */
  oauthClientId?: string;
  oauthClientSecret?: string;
  /** Явные OAuth-скоупы (из пресета) — для серверов без скоупов в метадате (Google/Gmail). */
  scopes?: string[];
}

// --- хранилище OAuth-состояния (отдельный файл) ---

interface OAuthConnectorState {
  tokens?: OAuthTokens;
  codeVerifier?: string;
  /** Инфо клиента, ЗАрегистрированного по DCR (когда статических creds нет). */
  clientInformation?: OAuthClientInformation;
  /** CSRF-state текущего флоу. */
  state?: string;
  /** Метадата авторизационного сервера (нужна на обмене кода — переживает оба auth()). */
  authServerInfo?: OAuthAuthorizationServerInformation;
}

const oauthStore = new Store<{
  connectors: Record<string, EncryptedOAuthState | OAuthConnectorState>;
}>({
  name: 'mcp-oauth',
  cwd: getWorkspaceDir(),
});

function readAllState(): Record<string, OAuthConnectorState> {
  const raw = oauthStore.get('connectors') ?? {};
  const out: Record<string, OAuthConnectorState> = {};
  for (const [id, state] of Object.entries(raw)) {
    out[id] = decryptOAuthState<OAuthConnectorState>(state);
  }
  return out;
}
function readState(id: string): OAuthConnectorState {
  return readAllState()[id] ?? {};
}
function writeState(id: string, s: OAuthConnectorState): void {
  const raw = { ...(oauthStore.get('connectors') ?? {}) };
  raw[id] = encryptOAuthState(s);
  oauthStore.set('connectors', raw);
}
function patchState(id: string, patch: Partial<OAuthConnectorState>): void {
  writeState(id, { ...readState(id), ...patch });
}

/** Есть ли сохранённые токены доступа у коннектора (т.е. он авторизован). */
export function hasOAuthTokens(id: string): boolean {
  return !!readState(id).tokens;
}

/** Очистить всё OAuth-состояние коннектора (logout / удаление). */
export function clearOAuth(id: string): void {
  const raw = { ...(oauthStore.get('connectors') ?? {}) };
  if (raw[id]) {
    delete raw[id];
    oauthStore.set('connectors', raw);
  }
}

/** One-time startup migration: re-encrypt any legacy plaintext OAuth state in workspace/mcp-oauth.json. */
export function migrateOAuthSecrets(): number {
  const raw = oauthStore.get('connectors') ?? {};
  if (!Object.values(raw).some((s) => hasPlaintextOAuthSecrets(s))) return 0;
  const out: Record<string, EncryptedOAuthState> = {};
  for (const [id, st] of Object.entries(raw)) {
    out[id] = encryptOAuthState(decryptOAuthState(st));
  }
  oauthStore.set('connectors', out);
  return 1;
}

// --- провайдер ---

class StoreOAuthProvider implements OAuthClientProvider {
  constructor(
    private readonly connectorId: string,
    private readonly redirectPort: number,
    private readonly staticClient: { clientId: string; clientSecret?: string } | undefined,
    /** Интерактивный флоу (можно открывать браузер). Для фонового connect — false. */
    private readonly interactive: boolean,
    /** Явные скоупы (через пробел) — для серверов без скоупов в метадате. */
    private readonly scope: string | undefined,
  ) {}

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.redirectPort}/oauth-callback`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.redirectUrl],
      client_name: 'UVI',
      // Сайт клиента (RFC 7591, необязательное поле): часть серверов показывает ссылку
      // на экране согласия. Действует на НОВЫЕ регистрации — уже зарегистрированные
      // коннекторы хранят прежний client_id.
      client_uri: SITE_URL,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.staticClient?.clientSecret ? 'client_secret_post' : 'none',
      ...(this.scope ? { scope: this.scope } : {}),
    };
  }

  clientInformation(): OAuthClientInformation | undefined {
    if (this.staticClient?.clientId) {
      return {
        client_id: this.staticClient.clientId,
        ...(this.staticClient.clientSecret
          ? { client_secret: this.staticClient.clientSecret }
          : {}),
      };
    }
    return readState(this.connectorId).clientInformation;
  }
  saveClientInformation(info: OAuthClientInformation): void {
    patchState(this.connectorId, { clientInformation: info });
  }

  // Метадата авторизационного сервера сохраняется на первом auth() (redirect) и читается на
  // втором (обмен кода). Реализуем НАПРЯМУЮ — иначе SDK прячет её в clientInformation, а наш
  // clientInformation() для статических creds отдаёт голые clientId/secret, и метадата теряется.
  authorizationServerInformation(): OAuthAuthorizationServerInformation | undefined {
    return readState(this.connectorId).authServerInfo;
  }
  saveAuthorizationServerInformation(info: OAuthAuthorizationServerInformation): void {
    patchState(this.connectorId, { authServerInfo: info });
  }

  tokens(): OAuthTokens | undefined {
    return readState(this.connectorId).tokens;
  }
  saveTokens(t: OAuthTokens): void {
    patchState(this.connectorId, { tokens: t });
  }

  codeVerifier(): string {
    const v = readState(this.connectorId).codeVerifier;
    if (!v) throw new Error('Missing PKCE code verifier');
    return v;
  }
  saveCodeVerifier(v: string): void {
    patchState(this.connectorId, { codeVerifier: v });
  }

  // CSRF-state: генерим и сохраняем при старте флоу, сверяем на callback (storedState).
  state(): string {
    const s = randomUUID();
    patchState(this.connectorId, { state: s });
    return s;
  }
  saveState(s: string): void {
    patchState(this.connectorId, { state: s });
  }
  storedState(): string | undefined {
    return readState(this.connectorId).state;
  }

  redirectToAuthorization(url: URL): void {
    if (!this.interactive) {
      // Фоновый connect (старт/refresh-провал) НЕ должен внезапно открывать браузер —
      // помечаем как требующий повторного входа (юзер нажмёт Connect).
      throw new Error('Re-authorization required — open the connector and click Connect');
    }
    const check = validateExternalUrl(url.toString());
    if (!check.ok) {
      throw new Error(`Blocked invalid OAuth authorization URL: ${check.error}`);
    }
    void shell.openExternal(check.url);
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier'): void {
    if (scope === 'all') {
      clearOAuth(this.connectorId);
      return;
    }
    const cur = readState(this.connectorId);
    if (scope === 'tokens') writeState(this.connectorId, { ...cur, tokens: undefined });
    else if (scope === 'verifier')
      writeState(this.connectorId, { ...cur, codeVerifier: undefined });
    else if (scope === 'client')
      writeState(this.connectorId, { ...cur, clientInformation: undefined });
  }
}

/** Провайдер для ФОНОВОГО connect (использует сохранённые токены; refresh — внутри SDK). */
export function buildOAuthProvider(c: OAuthConnectorInfo): OAuthClientProvider {
  return new StoreOAuthProvider(
    c.id,
    0, // порт не нужен — при валидных токенах редиректа не будет; иначе бросим (interactive:false)
    c.oauthClientId ? { clientId: c.oauthClientId, clientSecret: c.oauthClientSecret } : undefined,
    false,
    c.scopes?.length ? c.scopes.join(' ') : undefined,
  );
}

// --- loopback-перехват редиректа ---

interface Loopback {
  port: number;
  waitForCode: () => Promise<{ code: string; state: string | null }>;
  /** Прервать ожидание редиректа (отмена из UI) — отклоняет waitForCode. */
  cancel: (reason: Error) => void;
  close: () => void;
}

// Текущий активный интерактивный вход (модалка одна за раз) — чтобы отменить его из UI, когда
// Google показал терминальную ошибку и не редиректнул назад (иначе ждали бы до таймаута).
let activeLogin: { id: string; cancel: (reason: Error) => void } | null = null;

/** Отменить текущий интерактивный OAuth-вход, если он идёт (прерывает ожидание редиректа). */
export function cancelOAuthLogin(): void {
  activeLogin?.cancel(new Error('Sign-in canceled'));
}

// Таймаут ожидания согласия пользователя в браузере.
const OAUTH_WAIT_MS = 300_000;

function startLoopback(page: OAuthPageLabels): Promise<Loopback> {
  let resolveCode!: (v: { code: string; state: string | null }) => void;
  let rejectCode!: (e: Error) => void;
  const codePromise = new Promise<{ code: string; state: string | null }>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });

  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname !== '/oauth-callback') {
      res.writeHead(404);
      res.end();
      return;
    }
    const code = u.searchParams.get('code');
    const state = u.searchParams.get('state');
    const error = u.searchParams.get('error');
    // Страница в браузере (mcp/oauth-page.ts): ошибка провайдера — его текстом
    // (error_description, иначе код error); «нет ни кода, ни ошибки» — без подробностей.
    const outcome =
      !error && code
        ? { ok: true as const }
        : {
            ok: false as const,
            detail: error ? u.searchParams.get('error_description') || error : undefined,
          };
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': OAUTH_PAGE_CSP,
    });
    res.end(renderOAuthPage(page, outcome));
    if (error) rejectCode(new Error(`Authorization denied: ${error}`));
    else if (code) resolveCode({ code, state });
    else rejectCode(new Error('No authorization code in callback'));
  });

  return new Promise<Loopback>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        waitForCode: () =>
          Promise.race([
            codePromise,
            new Promise<never>((_, rej) =>
              setTimeout(
                () => rej(new Error('Timed out waiting for authorization')),
                OAUTH_WAIT_MS,
              ),
            ),
          ]),
        cancel: (reason) => rejectCode(reason),
        close: () => server.close(),
      });
    });
  });
}

/**
 * Интерактивный OAuth-вход для коннектора: поднять loopback, открыть браузер на согласие,
 * поймать код, обменять на токены (сохранятся в mcp-oauth.json). По возврату коннектор готов
 * к подключению (`hasOAuthTokens` станет true). Бросает при отказе/таймауте/ошибке.
 * `page` — тексты страницы колбэка на языке UI (из renderer; без них — английский фолбэк).
 */
export async function runOAuthLogin(
  c: OAuthConnectorInfo,
  page: OAuthPageLabels = DEFAULT_OAUTH_PAGE_LABELS,
): Promise<void> {
  if (!c.url) throw new Error('OAuth connector requires a url');
  // Чистый старт флоу (на случай протухших verifier/state/метадаты от прошлой попытки).
  patchState(c.id, { codeVerifier: undefined, state: undefined, authServerInfo: undefined });
  const scope = c.scopes?.length ? c.scopes.join(' ') : undefined;
  const loopback = await startLoopback(page);
  activeLogin = { id: c.id, cancel: (e) => loopback.cancel(e) };
  try {
    const provider = new StoreOAuthProvider(
      c.id,
      loopback.port,
      c.oauthClientId
        ? { clientId: c.oauthClientId, clientSecret: c.oauthClientSecret }
        : undefined,
      true,
      scope,
    );
    // scope нужен в АВТОРИЗАЦИОННОМ запросе (Gmail-MCP его в метадате не отдаёт → Google
    // ругается «missing scope»); в обмене кода на токен он не нужен.
    const result = await auth(provider, { serverUrl: c.url, ...(scope ? { scope } : {}) });
    if (result === 'REDIRECT') {
      const { code, state } = await loopback.waitForCode();
      const done = await auth(provider, {
        serverUrl: c.url,
        authorizationCode: code,
        callbackState: state ?? undefined,
      });
      if (done !== 'AUTHORIZED') throw new Error('Authorization did not complete');
    }
  } finally {
    loopback.close();
    if (activeLogin?.id === c.id) activeLogin = null;
  }
}

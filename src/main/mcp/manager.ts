// ============================================
// MCP MANAGER — lifecycle подключений коннекторов
// ============================================
// Что/когда подключать (читает коннекторы из config.ts → резолв пресетов), как реагировать
// на изменения (refresh — зеркало orchestrator.refreshProviders), и как закрыть всё на quit.
// Механика подключения одного сервера + врезка тулов в реестр — в agent/tools/mcp.ts.
// Watch-петли: у коннектора с watch-профилем менеджер дополнительно поднимает/гасит
// вотчер мессенджера ПОВЕРХ tool-клиента (mcp/watcher.ts) — bringUp/bringDown/refresh/close.
//
// Подключения асинхронны. Ошибку показываем у конкретного коннектора.
// Для серверов с OAuth менеджер отслеживает авторизацию отдельно.

import { shell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  connectMcpServer,
  disconnectMcpServer,
  callMcpToolDirect,
  mcpResultText,
  mcpResultIsError,
  type McpServerHandle,
} from '../agent/tools/mcp';
import {
  getStoredConnectors,
  listResolvedConnectors,
  getResolvedConnector,
  resolveConnector,
  toConnectionTarget,
  connectionKey,
  updateConnector,
  type ResolvedConnector,
} from './config';
import { validateExternalUrl } from '../security/url';
import {
  gcStdioInstalls,
  isPresetAvailable,
  resolveStdioSpawn,
  stdioCacheKey,
} from './stdio-runtime';
import { hasOAuthTokens, buildOAuthProvider } from './oauth';
import { startWatch, stopWatch, stopAllWatches } from './watcher';

/** Статус подключения коннектора (для UI/диагностики). */
export type McpConnectionStatus = 'connecting' | 'connected' | 'error' | 'disabled' | 'unsupported'; // не подключается сейчас (неполный конфиг)

/** Снимок состояния одного коннектора наружу. */
export interface McpServerStatus {
  id: string;
  status: McpConnectionStatus;
  /** Полные (с префиксом) имена зарегистрированных тулов. */
  toolNames: string[];
  /** Текст ошибки/пояснения (если status error/unsupported). */
  error?: string;
}

/** Handle подключённого коннектора для прямых вызовов тулов (Sign in/статус) — иначе null. */
function standardHandle(rt: ServerRuntime | undefined): McpServerHandle | null {
  return rt?.handle ?? null;
}

interface ServerRuntime {
  id: string;
  key: string;
  /** Ключ политики вотчера: смена ⇒ перезапустить ТОЛЬКО петлю (сервер не трогаем). */
  watchKey?: string;
  status: McpConnectionStatus;
  handle?: McpServerHandle;
  toolNames: string[];
  error?: string;
}

// Ключ политики вотчера — отдельно от connectionKey (переподключение сервера не нужно).
function watchKeyOf(target: ReturnType<typeof toConnectionTarget>): string {
  return JSON.stringify(target.watchPolicy ?? null);
}

const runtimes = new Map<string, ServerRuntime>();

// Сериализуем connect/disconnect/refresh, чтобы параллельные refresh (быстрые правки из UI)
// не пересекались по реестру/handles. Простая цепочка промисов.
let chain: Promise<void> = Promise.resolve();
function enqueue(task: () => Promise<void>): Promise<void> {
  chain = chain.then(task, task);
  return chain;
}

/** Можно ли коннектор подключить сейчас (enabled + поддержанный путь). */
function connectabilityError(c: ResolvedConnector): string | null {
  if (c.auth === 'oauth') {
    if (!c.url) return 'OAuth connector requires a url';
    // Без сохранённых токенов фоново не подключаемся — нужен интерактивный вход (Connect).
    if (!hasOAuthTokens(c.id)) return 'Sign in required — open the connector and click Connect';
    return null; // токены есть → подключаемся (refresh ведёт SDK через authProvider)
  }
  if (c.transport === 'stdio' && !c.package) return 'stdio connector requires an npm package';
  if ((c.transport === 'http' || c.transport === 'sse') && !c.url) {
    return `${c.transport} connector requires a url`;
  }
  return null;
}

/** Подключить один коннектор и обновить его рантайм (изолируем ошибку в статус). */
async function bringUp(c: ResolvedConnector): Promise<void> {
  const target = toConnectionTarget(c);
  const key = connectionKey(target);
  if (!c.enabled) {
    runtimes.set(c.id, { id: c.id, key, status: 'disabled', toolNames: [] });
    return;
  }
  const unsupported = connectabilityError(c);
  if (unsupported) {
    runtimes.set(c.id, { id: c.id, key, status: 'unsupported', toolNames: [], error: unsupported });
    return;
  }
  // OAuth-коннектор прошёл проверку ⇒ токены есть: навешиваем провайдер (фоновый, без браузера),
  // SDK сам приложит access_token и обновит по refresh_token при истечении.
  if (c.auth === 'oauth') target.authProvider = buildOAuthProvider(c);
  runtimes.set(c.id, { id: c.id, key, status: 'connecting', toolNames: [] });
  try {
    const handle = await connectMcpServer(target);
    if (handle.toolsHash && !target.pinnedToolsHash) {
      updateConnector(c.id, { pinnedToolsHash: handle.toolsHash });
    }
    runtimes.set(c.id, {
      id: c.id,
      key,
      watchKey: watchKeyOf(target),
      status: 'connected',
      handle,
      toolNames: handle.toolNames,
    });
    // watch-профиль — петля вотчера ПОВЕРХ подключённого клиента (аддитивно: клиент и
    // тулы в реестре не меняются). enabled уже гарантирован (disabled вышел выше).
    if (target.watch) startWatch(target, handle);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(`[MCP] failed to connect "${c.id}":`, error);
    runtimes.set(c.id, { id: c.id, key, status: 'error', toolNames: [], error });
  }
}

/** Отключить один коннектор (если подключён) и забыть рантайм. Петлю вотчера гасим первой. */
async function bringDown(id: string): Promise<void> {
  stopWatch(id);
  const rt = runtimes.get(id);
  if (rt?.handle) await disconnectMcpServer(rt.handle);
  runtimes.delete(id);
}

/**
 * Подключить коннекторы из конфига при старте приложения (как initScheduler).
 * Fire-and-forget из main/index.ts — не блокирует старт; ошибки коннекторов изолированы
 * в статусы.
 */
export function initMcp(): void {
  void enqueue(async () => {
    // Сохраняем рабочие папки даже у временно недоступных паков.
    const stored = getStoredConnectors().map(resolveConnector);
    // GC осиротевших stdio-каталогов в workspace/mcp-stdio (удалённые коннекторы / Test-орфаны /
    // ручные правки). Каталог пакета = install-dir у custom И writable cwd у пресета (артефакты
    // вроде .playwright-mcp; пакет пресета — в resources, но cwd ему даём в workspace, см.
    // stdio-runtime). Поэтому keep-list включает и пресеты — иначе их cwd чистился бы как орфан.
    // Ключи — stdioCacheKey: имя пакета, у локального тарбола — суффикс __local.
    const keepStdio = stored
      .filter((c) => c.transport === 'stdio' && c.package)
      .map((c) => stdioCacheKey(c.package as string, !!c.packageTarball));
    await gcStdioInstalls(keepStdio);
    const connectors = stored.filter((c) => isPresetAvailable(c.presetId));
    await Promise.all(connectors.map((c) => bringUp(c)));
    console.log(`[MCP] init: ${connectors.length} connector(s) configured`);
  });
}

/**
 * Перечитать конфиг и привести подключения к нему (зеркало refreshProviders). Diff по id +
 * ключу соединения + enabled:
 *  - коннектор исчез → отключить;
 *  - ключ соединения изменился ИЛИ enabled переключился → переподключить (close+up);
 *  - новый id → подключить;
 *  - был error/unsupported, путь снова валиден → повторная попытка.
 * Подхватывает правки из UI (add/update/remove/configure). Возвращает актуальный статус.
 */
export async function refreshMcp(): Promise<McpServerStatus[]> {
  await enqueue(async () => {
    const desired = listResolvedConnectors();
    const byId = new Map(desired.map((c) => [c.id, c]));

    // Убрать исчезнувшие.
    for (const id of [...runtimes.keys()]) {
      if (!byId.has(id)) await bringDown(id);
    }

    // Привести существующие/новые к желаемому.
    for (const c of desired) {
      const rt = runtimes.get(c.id);
      const key = connectionKey(toConnectionTarget(c));
      const wasConnected = rt?.status === 'connected';
      const changed = !rt || rt.key !== key;
      // enabled: текущий рантайм disabled, а хотим включить (или наоборот).
      const enabledFlip = !!rt && (rt.status === 'disabled') !== !c.enabled;

      if (changed || enabledFlip) {
        stopWatch(c.id); // петля вотчера привязана к старому handle — гасим перед переподключением
        if (rt?.handle) await disconnectMcpServer(rt.handle);
        await bringUp(c);
      } else if (!rt) {
        await bringUp(c);
      } else if (!wasConnected && c.enabled && rt.status !== 'unsupported') {
        // Был error, путь тот же — повторная попытка по запросу refresh.
        await bringUp(c);
      } else if (wasConnected && rt.handle) {
        // Смена watchPolicy: connectionKey не изменился (сервер не трогаем) — горячо
        // перезапускаем ТОЛЬКО петлю вотчера на живом handle (startWatch идемпотентен).
        const target = toConnectionTarget(c);
        const wk = watchKeyOf(target);
        if (target.watch && rt.watchKey !== wk) {
          startWatch(target, rt.handle);
          rt.watchKey = wk;
        }
      }
    }
  });
  return getMcpStatus();
}

/** Текущий снимок статусов по id. */
export function getMcpStatus(): McpServerStatus[] {
  return [...runtimes.values()].map((rt) => ({
    id: rt.id,
    status: rt.status,
    toolNames: rt.toolNames,
    error: rt.error,
  }));
}

/** Статус одного коннектора по id. */
export function getConnectorStatus(id: string): McpServerStatus | undefined {
  const rt = runtimes.get(id);
  if (!rt) return undefined;
  return { id: rt.id, status: rt.status, toolNames: rt.toolNames, error: rt.error };
}

// --- пост-коннектный вход ---
// Для stdio-серверов с собственным OAuth: вход — не наша транспортная OAuth, а действие сервера.
// Зовём мимо агентского цикла и 45-сек guard — это осознанное действие пользователя. Два варианта
// (см. ConnectorSignIn):
//   - tool (Google Calendar): вызвать MCP-тул на УЖЕ подключённом клиенте (callMcpToolDirect). Тул
//     отдаёт auth_url — открываем сами (shell.openExternal), awaiting:true, renderer ждёт поллингом
//     статуса. (Нет extractAuthUrl ⇒ тул сам открыл браузер и завершил вход — awaiting:false.)
//   - spawnArgs (Gmail `@klodr/gmail-mcp`): вход у сервера — CLI-подкоманда (`auth`), не тул.
//     Запускаем сервер ОДНОРАЗОВО с этими аргументами (тем же resolveStdioSpawn): он сам открывает
//     браузер, ловит loopback-callback, пишет токен и ЗАВЕРШАЕТСЯ. Ждём выхода (exit 0 = успех);
//     Cancel/таймаут = kill процесса.

/** Результат запуска входа. awaiting:true ⇒ браузер открыт, renderer ждёт поллингом статуса. */
export type McpSignInResult = { ok: true; awaiting: boolean } | { ok: false; error: string };

// Идущий spawn-вход (Gmail) — держим процесс для Cancel/таймаута. Одновременно один (кнопка одна).
let signInProc: ChildProcess | null = null;

/** Раскрыть ведущий `~` в домашний каталог (для statusFile). */
function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
}

/**
 * Запустить пост-коннектный вход коннектора (клик Sign in). Требует подключённого клиента и
 * дескриптора signIn. НЕ бросает — возвращает результат для показа в модалке.
 */
export async function mcpSignIn(id: string): Promise<McpSignInResult> {
  const rt = runtimes.get(id);
  if (!rt?.handle || rt.status !== 'connected')
    return { ok: false, error: 'Connector is not connected' };
  const c = getResolvedConnector(id);
  const si = c?.signIn;
  if (!si) return { ok: false, error: 'Connector has no sign-in' };
  // Вариант spawn (Gmail/Spotify): одноразовый процесс сервера с доп. аргументами; ждём выхода.
  if (si.spawnArgs) {
    const res = await spawnSignIn(c, si.spawnArgs);
    // Переподключение после успешного spawn-входа: auth-процесс пишет токен на ДИСК,
    // а долгоживущий сервер его НЕ перечитывает (klodr строит OAuth-клиент и authorizedScopes один
    // раз на буте) — без рестарта модалка показывала «Signed in», а агент оставался с пустой
    // сессией (прецедент: перелогин Gmail). Spotify читает токены лениво с ретраем — ему рестарт
    // нужен только в крае «перелогин под другим аккаунтом при живом кэше»; переподключение generic
    // для всего spawn-варианта. Tool-вариант (Calendar) не трогаем — вход идёт в живом процессе.
    if (res.ok) {
      await enqueue(async () => {
        await bringDown(id);
        const fresh = getResolvedConnector(id);
        if (fresh) await bringUp(fresh);
      });
    }
    return res;
  }
  // Вариант tool (Calendar): вызвать тул на живом клиенте.
  const handle = standardHandle(rt);
  if (si.tool) {
    if (!handle) return { ok: false, error: 'Connector does not support tool sign-in' };
    try {
      // Таймаут только на сам ЗАПУСК (тул отдаёт URL быстро); ожидание логина — renderer-поллинг.
      const res = await callMcpToolDirect(
        handle,
        si.tool,
        si.args ?? {},
        AbortSignal.timeout(30_000),
      );
      if (mcpResultIsError(res))
        return { ok: false, error: mcpResultText(res) || 'Sign-in failed' };
      const text = mcpResultText(res);
      const url = si.extractAuthUrl?.(text);
      if (url) {
        const check = validateExternalUrl(url);
        if (!check.ok) return { ok: false, error: `Blocked sign-in URL: ${check.error}` };
        await shell.openExternal(check.url); // тул отдал URL — открываем браузер сами
        return { ok: true, awaiting: true };
      }
      // URL нет: тул уже завершил вход ИЛИ уже авторизован — подтверждаем статусом.
      const authed = await mcpAuthStatus(id);
      return authed
        ? { ok: true, awaiting: false }
        : { ok: false, error: text || 'Sign-in did not return an authorization URL' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: false, error: 'Sign-in is not configured' };
}

/**
 * Spawn-вход: запустить stdio-сервер одноразово с доп. аргументами (напр. `auth`). Сервер сам
 * открывает браузер и пишет токен, по завершении выходит. Ждём выхода: exit 0 → успех
 * (awaiting:false — renderer сразу перепроверит статус). Свой 5-мин таймаут + Cancel через kill.
 */
async function spawnSignIn(c: ResolvedConnector, extraArgs: string[]): Promise<McpSignInResult> {
  let cmd: Awaited<ReturnType<typeof resolveStdioSpawn>>;
  try {
    cmd = await resolveStdioSpawn(toConnectionTarget(c));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  // Ранний финиш по файлу токена: auth-процесс может пережить успешный вход на
  // десятки секунд — Spotify после колбэка делает server.close(), но keep-alive сокет браузера
  // держит event loop (у klodr exit(0) явный, ему это просто ускорение). Токен при этом УЖЕ на
  // диске. Если у пресета есть statusFile — поллим его штамп (mtime+size, снятый ДО спавна:
  // при перелогине файл существует) и завершаем вход, как только файл появился/обновился, не
  // дожидаясь exit; отставший процесс добиваем.
  const statusPath = c.signIn?.statusFile ? expandHome(c.signIn.statusFile) : null;
  const stampOf = (p: string): string | null => {
    try {
      const s = statSync(p);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return null;
    }
  };
  const stampBefore = statusPath ? stampOf(statusPath) : null;
  signInProc?.kill(); // предыдущий (если завис) — оборвать
  return new Promise<McpSignInResult>((resolve) => {
    const proc = spawn(cmd.command, [...cmd.args, ...extraArgs], {
      shell: false,
      env: cmd.env,
      cwd: cmd.cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    signInProc = proc;
    let stderr = '';
    proc.stderr?.on('data', (d) => {
      stderr = (stderr + String(d)).slice(-2000); // хвост — на случай ошибки
    });
    let settled = false;
    const finish = (r: McpSignInResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (signInProc === proc) signInProc = null;
      resolve(r);
    };
    const poll = statusPath
      ? setInterval(() => {
          const now = stampOf(statusPath);
          if (now !== null && now !== stampBefore) {
            finish({ ok: true, awaiting: false }); // токен на диске — успех, exit не ждём
            proc.kill();
          }
        }, 1200)
      : null;
    const timer = setTimeout(
      () => {
        proc.kill();
        finish({ ok: false, error: 'Sign-in timed out' });
      },
      5 * 60 * 1000,
    );
    proc.on('error', (e) => finish({ ok: false, error: e.message }));
    proc.on('exit', (code, signal) => {
      if (code === 0) finish({ ok: true, awaiting: false });
      else if (signal) finish({ ok: false, error: 'Sign-in cancelled' });
      else finish({ ok: false, error: stderr.trim() || `Sign-in failed (exit code ${code})` });
    });
  });
}

/** Прервать идущий spawn-вход (Cancel / закрытие модалки). Для tool-входа — no-op. */
export function mcpSignInCancel(): void {
  signInProc?.kill();
}

/**
 * Живая проверка статуса входа (модалка на открытии + поллинг завершения tool-входа). Возвращает
 * true/false, либо null — если проверить нельзя. tool-статус спрашивает сервер; statusFile —
 * наличие файла токена (presence-проверка, как hasOAuthTokens у Notion). Point-in-time, без залипания.
 */
export async function mcpAuthStatus(id: string): Promise<boolean | null> {
  const si = getResolvedConnector(id)?.signIn;
  if (!si) return null;
  // Файл-признак (Gmail): не требует живого клиента.
  if (si.statusFile) return existsSync(expandHome(si.statusFile));
  // Тул-статус (Calendar): нужен подключённый клиент.
  const rt = runtimes.get(id);
  const handle = standardHandle(rt);
  if (!handle || rt?.status !== 'connected' || !si.status) return null;
  try {
    const result = await callMcpToolDirect(
      handle,
      si.status.tool,
      si.status.args ?? {},
      AbortSignal.timeout(15_000),
    );
    return si.status.isAuthed(mcpResultText(result));
  } catch (e) {
    console.warn(`[MCP] authStatus "${id}" failed:`, e);
    return null; // не смогли проверить → не врём
  }
}

/** Закрыть все MCP-клиенты (на quit). Идемпотентно. Петли вотчеров гасим первыми. */
export async function closeMcp(): Promise<void> {
  await enqueue(async () => {
    stopAllWatches();
    const all = [...runtimes.values()];
    runtimes.clear();
    await Promise.all(all.map((rt) => (rt.handle ? disconnectMcpServer(rt.handle) : undefined)));
  });
}

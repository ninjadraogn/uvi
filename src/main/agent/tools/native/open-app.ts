// ============================================
// NATIVE TOOL — open_app
// ============================================
// Механизм запуска приложения по имени зависит от ОС.
//
// БЕЗОПАСНОСТЬ: имя от модели НИКОГДА не уходит в собранную нами shell-строку —
// запускаем через execFile/spawn с МАССИВОМ аргументов (имя = дискретный argv-элемент,
// не интерпретируется шеллом). Доп. защита — отсекаем управляющие символы (всегда) и
// cmd-метасимволы (на Windows `start` исполняется в cmd). Обычные имена приложений
// («Google Chrome», «Visual Studio Code», «Calculator») их не содержат. Скрипт поиска
// на Windows — константа, имя попадает в PowerShell только переменной окружения.
//
// Запуск программы по подсказке из файла или веб-страницы может быть нежелательным.
// При balanced запрашиваем подтверждение, если нет постоянного разрешения.
// Лаунчер должен быстро завершиться. Ограничиваем ожидание и учитываем отмену.
//
// Модель запуска по ОС:
//   - macOS — короткоживущий ЛАУНЧЕР `open -a`: дожидаемся его выхода, код возврата =
//     успех/неудача (Launch Services ищет по дружелюбному имени; не найдено → честный отказ).
//   - Windows — `cmd start` видит только программы из PATH и App Paths:
//     Telegram Desktop (%APPDATA%), Discord (%LOCALAPPDATA%, Update.exe) и приложения
//     Microsoft Store там не регистрируются. Поэтому ищем так же, как поиск Windows, —
//     по меню «Пуск» (PowerShell `Get-StartApps`, фолбэк — COM `shell:AppsFolder`) и
//     запускаем найденное `explorer.exe shell:AppsFolder\<AppID>`. Не нашлось — тот же
//     вызов PowerShell проверяет PATH и App Paths: есть там → прежний `cmd start`, нет
//     нигде → сразу честный отказ (иначе `start` висел бы до таймаута лаунчера на окне
//     «не удаётся найти»). Сам PowerShell не отработал → прежний `cmd start` как раньше.
//   - Linux — нативного «запуска по дружелюбному имени» нет: best-effort spawn бинаря
//     из PATH (firefox/code/gedit), процесс ОТЦЕПЛЯЕМ и НЕ ждём (GUI долгоживущее);
//     нет такого бинаря (ENOENT) → честный «not found».
// Отцеплённые процессы (Linux и explorer на Windows) сигнал отмены НЕ получают
// намеренно — иначе поздний Stop убил бы только что открытое пользователем приложение
// (промис и так сеттлится за миллисекунды).

import { execFile, spawn } from 'node:child_process';
import * as path from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry';
import { store } from '../../../store';
import { buildScrubbedEnv } from '../../../security/env';
import { checkOpenAppAllowed } from '../../../security/app-launch';

/** Результат попытки запуска (внутренний). `launched` — что реально запущено, если имя уточнилось. */
type LaunchResult = { ok: true; launched?: string } | { ok: false; error: string };

/** Управляющие символы (коды < 0x20 или 0x7f) недопустимы на любой ОС. */
function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

// cmd-метасимволы — опасны только на Windows (`start` исполняется в cmd.exe).
const WINDOWS_META = /[&|<>^%"]/;

/** Короткий таймаут самого лаунчера (мс) — `open`/`cmd start` отрабатывают мгновенно. */
const LAUNCHER_TIMEOUT_MS = 15_000;

/**
 * Запустить процесс отцеплённым и НЕ ждать его (GUI-приложение долгоживущее): успех —
 * событие `spawn`, неудача — `error` (ENOENT и пр.). Возвращает ошибку или null.
 */
function spawnDetached(file: string, args: string[]): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    let settled = false;
    // Без `signal`: процесс отцеплен и не ожидается, поздний Stop не должен его убивать.
    const child = spawn(file, args, {
      shell: false,
      detached: true,
      stdio: 'ignore',
      env: buildScrubbedEnv(),
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      resolve(err as NodeJS.ErrnoException);
    });
    child.on('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref(); // отцепляем — приложение переживёт наш процесс
      resolve(null);
    });
  });
}

/** macOS: `open -a <name>` — Launch Services резолвит имя, код возврата = успех/неудача. */
function launchMac(name: string, signal: AbortSignal): Promise<LaunchResult> {
  return new Promise((resolve) => {
    execFile(
      'open',
      ['-a', name],
      { shell: false, signal, timeout: LAUNCHER_TIMEOUT_MS, env: buildScrubbedEnv() },
      (err, _stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || '').trim();
          resolve({ ok: false, error: msg || `Could not open an application named "${name}".` });
        } else {
          resolve({ ok: true });
        }
      },
    );
  });
}

// ------------------------------------------------------------------ Windows

/** Элемент меню «Пуск»: отображаемое имя + AppID (то, что запускает shell:AppsFolder). */
interface StartApp {
  name: string;
  id: string;
}

/** Ответ скрипта поиска (WIN_LOOKUP_SCRIPT). */
interface WindowsLookup {
  apps: StartApp[];
  /** Имя находится как программа из PATH (Get-Command, с учётом PATHEXT). */
  onPath: boolean;
  /** Имя зарегистрировано в App Paths (HKCU/HKLM, включая 32-битное представление). */
  appPaths: boolean;
}

/** Переменная окружения, через которую имя приложения попадает в скрипт поиска. */
const LOOKUP_NAME_ENV = 'OPEN_APP_NAME';

/** Таймаут поиска (мс): старт PowerShell + Get-StartApps обычно укладываются в 0,5–2 с. */
const LOOKUP_TIMEOUT_MS = 10_000;

// Скрипт поиска — КОНСТАНТА: имя приходит только переменной окружения, в текст скрипта
// ничего не подставляется. Отдаёт JSON {apps:[{name,id}], onPath, appPaths}.
//   - Кодировка вывода — UTF-8 без BOM: по умолчанию Windows PowerShell пишет в pipe в
//     OEM-кодировке, и кириллические имена («Калькулятор») пришли бы битыми.
//   - Get-StartApps (модуль StartLayout) есть не во всех редакциях; без него — то же
//     перечисление через COM: элементы shell:AppsFolder, где Path = AppID.
//   - PATH — Get-Command с экранированием wildcard-символов имени; App Paths — три ветки
//     реестра (32-битные установщики пишут в WOW6432Node). Test-Path с -LiteralPath.
// Нельзя использовать последовательность «доллар + фигурная скобка» — это String.raw-шаблон.
const WIN_LOOKUP_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$name = $env:OPEN_APP_NAME
if (Get-Command Get-StartApps) {
  $apps = @(Get-StartApps | ForEach-Object { [pscustomobject]@{ name = $_.Name; id = $_.AppID } })
} else {
  $folder = (New-Object -ComObject Shell.Application).NameSpace('shell:AppsFolder')
  $apps = @($folder.Items() | ForEach-Object { [pscustomobject]@{ name = $_.Name; id = $_.Path } })
}
$onPath = [bool](Get-Command -CommandType Application -Name ([WildcardPattern]::Escape($name)))
$exe = if ($name -like '*.exe') { $name } else { $name + '.exe' }
$appPaths = $false
foreach ($root in 'HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node') {
  if (Test-Path -LiteralPath "$root\Microsoft\Windows\CurrentVersion\App Paths\$exe") { $appPaths = $true }
}
[pscustomobject]@{ apps = $apps; onPath = $onPath; appPaths = $appPaths } | ConvertTo-Json -Depth 3 -Compress
`;

// -EncodedCommand (base64 UTF-16LE) — без возни с кавычками многострочного скрипта в argv.
const WIN_LOOKUP_ENCODED = Buffer.from(WIN_LOOKUP_SCRIPT, 'utf16le').toString('base64');

/** Системный каталог Windows — абсолютные пути к powershell/explorer (не через PATH). */
function windowsDir(): string {
  return process.env['SystemRoot'] || 'C:\\Windows';
}

/** Разобрать JSON скрипта поиска; нечитаемый ответ → null (вызывающий откатится на cmd start). */
function parseLookup(stdout: string): WindowsLookup | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  // Причуды ConvertTo-Json в Windows PowerShell 5.1: массив иногда приходит обёрткой
  // {value:[…],Count:N}, а массив из одного элемента — самим элементом. Принимаем все формы.
  const wrapped = r.apps as { value?: unknown } | null | undefined;
  const appsRaw = wrapped && Array.isArray(wrapped.value) ? wrapped.value : r.apps;
  const list: unknown[] = Array.isArray(appsRaw) ? appsRaw : appsRaw ? [appsRaw] : [];
  const apps: StartApp[] = [];
  for (const item of list) {
    const o = item as Record<string, unknown> | null;
    if (o && typeof o.name === 'string' && typeof o.id === 'string' && o.id) {
      apps.push({ name: o.name, id: o.id });
    }
  }
  return { apps, onPath: r.onPath === true, appPaths: r.appPaths === true };
}

/** Поиск приложения: меню «Пуск» + PATH + App Paths одним вызовом PowerShell. Сбой → null. */
function lookupWindowsApp(name: string, signal: AbortSignal): Promise<WindowsLookup | null> {
  const started = Date.now();
  const powershell = path.win32.join(
    windowsDir(),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return new Promise((resolve) => {
    execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_LOOKUP_ENCODED],
      {
        shell: false,
        signal,
        timeout: LOOKUP_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: buildScrubbedEnv({ [LOOKUP_NAME_ENV]: name }),
      },
      (err, stdout) => {
        if (err) {
          console.warn(`[open_app] Start menu lookup failed: ${err.message}`);
          resolve(null);
          return;
        }
        const lookup = parseLookup(stdout);
        if (!lookup) {
          console.warn('[open_app] Start menu lookup returned unreadable output');
        } else {
          console.log(
            `[open_app] Start menu lookup: ${lookup.apps.length} apps in ${Date.now() - started} ms`,
          );
        }
        resolve(lookup);
      },
    );
  });
}

/** Свести имя к форме для сравнения: регистр, разделители (пробел/дефис/точка/скобки) → пробел. */
function normalizeAppName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s_.()-]+/g, ' ')
    .trim();
}

// Деинсталляторы, которые установщики кладут в «Пуск» рядом с приложением («Uninstall
// Telegram Desktop»): частичное совпадение не должно запустить удаление. Узнаём по имени
// файла в AppID (unins000.exe, uninstall.exe) — подписи локализованы, имя файла нет.
const UNINSTALLER_RE = /(^|\\)(unins[^\\]*|[^\\]*uninstall[^\\]*)\.exe$/i;

type StartMatch = 'exact' | 'word' | 'prefix';

/**
 * Выбрать элемент «Пуска» по запросу. Уровни по убыванию строгости: имя целиком →
 * запрос целыми словами («Telegram» → «Telegram Desktop», «Code» → «Visual Studio Code»)
 * → начало слова («Calc» → «Calculator»). На уровне с несколькими кандидатами — самое
 * короткое имя (ближе к запросу: «Word 2016» раньше «Microsoft Word 2010»). Совпадение в
 * середине слова не берём: короткий запрос открыл бы случайное приложение («ai» → «Paint»).
 */
function pickStartApp(
  apps: StartApp[],
  query: string,
): { app: StartApp; match: StartMatch } | null {
  const q = normalizeAppName(query.replace(/\.exe$/i, ''));
  if (!q) return null;
  const candidates = apps
    .filter((a) => !UNINSTALLER_RE.test(a.id))
    .map((a) => ({ app: a, n: normalizeAppName(a.name) }));
  const levels: Array<[StartMatch, (n: string) => boolean]> = [
    ['exact', (n) => n === q],
    ['word', (n) => ` ${n} `.includes(` ${q} `)],
    ['prefix', (n) => ` ${n}`.includes(` ${q}`)],
  ];
  for (const [match, test] of levels) {
    const hits = candidates.filter((c) => test(c.n));
    if (hits.length > 0) {
      hits.sort((a, b) => a.app.name.length - b.app.name.length);
      return { app: hits[0].app, match };
    }
  }
  return null;
}

/**
 * Прежний путь: `cmd /c start "" "<name>"` — `""` = заголовок окна (обязателен при
 * кавычках), `name` — дискретный аргумент (не часть собранной нами строки). Находит
 * программы из PATH и App Paths (notepad/chrome/calc). Окно cmd скрываем.
 */
function launchViaStart(name: string, signal: AbortSignal): Promise<LaunchResult> {
  return new Promise((resolve) => {
    execFile(
      'cmd',
      ['/c', 'start', '', name],
      {
        shell: false,
        signal,
        timeout: LAUNCHER_TIMEOUT_MS,
        windowsHide: true,
        env: buildScrubbedEnv(),
      },
      (err, _stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || '').trim();
          resolve({ ok: false, error: msg || `Could not start an application named "${name}".` });
        } else {
          resolve({ ok: true });
        }
      },
    );
  });
}

/**
 * Windows: меню «Пуск» → `explorer.exe shell:AppsFolder\<AppID>` (так Windows запускает
 * элементы «Пуска» — и обычные программы, и Store-приложения); иначе PATH/App Paths →
 * `cmd start`; нет нигде → честный отказ. Код возврата explorer ненадёжен (бывает 1 и при
 * успехе), поэтому его не ждём — AppID взят из системного списка, а не придуман моделью.
 */
async function launchWindows(name: string, signal: AbortSignal): Promise<LaunchResult> {
  const lookup = await lookupWindowsApp(name, signal);
  // Stop во время поиска — ничего не запускаем.
  if (signal.aborted) return { ok: false, error: 'Cancelled.' };

  if (lookup) {
    const hit = pickStartApp(lookup.apps, name);
    if (hit) {
      console.log(
        `[open_app] "${name}" → Start menu "${hit.app.name}" (${hit.match}), launching via shell:AppsFolder`,
      );
      const err = await spawnDetached(path.win32.join(windowsDir(), 'explorer.exe'), [
        `shell:AppsFolder\\${hit.app.id}`,
      ]);
      if (err) return { ok: false, error: `Could not launch "${hit.app.name}": ${err.message}` };
      return { ok: true, launched: hit.app.name };
    }
    if (!lookup.onPath && !lookup.appPaths) {
      console.log(`[open_app] "${name}" not found in Start menu, PATH or App Paths`);
      return {
        ok: false,
        error: `No application named "${name}" was found in the Start menu or on PATH. It may not be installed under this name — do not guess file paths; ask the user for the exact app name.`,
      };
    }
    console.log(
      `[open_app] "${name}" not in Start menu, found ${lookup.onPath ? 'on PATH' : 'in App Paths'}, launching via cmd start`,
    );
  } else {
    console.log(`[open_app] "${name}": lookup unavailable, falling back to cmd start`);
  }
  return launchViaStart(name, signal);
}

// ------------------------------------------------------------------ Linux

/**
 * Linux: best-effort — spawn имени как исполняемого файла из PATH, отцепляя процесс
 * (GUI-приложение долгоживущее, НЕ ждём его завершения). ENOENT → честный отказ с
 * подсказкой использовать command-имя.
 */
async function launchLinux(name: string): Promise<LaunchResult> {
  const err = await spawnDetached(name, []);
  if (!err) return { ok: true };
  return {
    ok: false,
    error:
      err.code === 'ENOENT'
        ? `No application named "${name}" was found. On Linux, use its command name (for example: firefox, code, gedit).`
        : `Could not launch "${name}": ${err.message}`,
  };
}

export const openAppTool = defineTool({
  name: 'open_app',
  description:
    'Launch an application by name, for example "Safari", "Calculator", or "Notepad". Use when the user asks to open or start an app. On Linux, use the application\'s command name (e.g. firefox, code).',
  inputSchema: z.object({
    name: z.string().min(1).describe('Name of the application to launch, e.g. "Calculator".'),
  }),
  risk: 'dangerous',
  speakLabel: 'Opening the app',
  timeoutMs: 20_000,
  execute: async ({ name: rawName }, ctx) => {
    const name = (rawName ?? '').trim();
    if (!name) return { ok: false, error: 'No application name was given.' };
    if (hasControlChars(name)) return { ok: false, error: 'Invalid application name.' };
    if (process.platform === 'win32' && WINDOWS_META.test(name)) {
      return { ok: false, error: 'Invalid application name.' };
    }
    const allowCheck = checkOpenAppAllowed(name, store.get('openAppAllowlist'));
    if (!allowCheck.ok) {
      return { ok: false, error: allowCheck.error };
    }

    let result: LaunchResult;
    switch (process.platform) {
      case 'darwin':
        result = await launchMac(name, ctx.signal);
        break;
      case 'win32':
        result = await launchWindows(name, ctx.signal);
        break;
      case 'linux':
        result = await launchLinux(name);
        break;
      default:
        return { ok: false, error: 'Launching applications is not supported on this OS.' };
    }

    if (!result.ok) return result;
    return { ok: true, launched: result.launched ?? name };
  },
});

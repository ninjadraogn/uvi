// ============================================
// FILE SAVE — общий слой записи скачанных байтов
// ============================================
// Общая запись новых файлов для download_file, save_attachment и take_screenshot.
// По умолчанию используем Downloads. Папка проходит ту же проверку доступа, что и
// явно заданный путь. Нормализуем имена файлов, полученные от сервера,
// расширение из mime; запись только внутри белого списка (resolveWriteTarget) и БЕЗ перезаписей —
// числовой суффикс «name (1).ext», flag 'wx' против TOCTOU-гонки (паттерн write_file).

import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { getWorkspaceDir } from '../../../paths';
import { expandTilde, resolveWriteTarget } from '../../fs-access';

/** Кап попыток подбора свободного имени («name (99).ext» — за глаза). */
const MAX_NAME_TRIES = 100;

// mime → расширение для имён, у которых расширения не вышло (URL вида /view?id=42, корень
// сайта, платформенные рефы без имени): файл на диске должен открываться двойным кликом.
// Частые типы; неизвестный mime — имя остаётся без расширения (честно).
const MIME_EXT: Record<string, string> = {
  'text/html': '.html',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/pdf': '.pdf',
  'application/json': '.json',
  'application/zip': '.zip',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
};

/** Расширение по mime (пустая строка — неизвестный тип). */
export function extFromMime(mime?: string): string {
  return (mime && MIME_EXT[mime]) || '';
}

// Обратная карта для mimeFromExt (send_file определяет тип по расширению файла) +
// синонимы расширений, которых нет в прямой карте.
const EXT_MIME: Record<string, string> = {
  ...Object.fromEntries(Object.entries(MIME_EXT).map(([mime, ext]) => [ext, mime])),
  '.jpeg': 'image/jpeg',
  '.oga': 'audio/ogg',
};

/** mime по расширению имени файла (undefined — неизвестный тип). */
export function mimeFromExt(fileName: string): string | undefined {
  return EXT_MIME[path.extname(fileName).toLowerCase()];
}

/**
 * Санитизация ВЫВЕДЕННОГО имени файла (Content-Disposition/URL/метаданные платформы — данные
 * чужого сервера): только basename, без управляющих символов и запрещённых в Windows
 * спецсимволов (файл должен быть валиден на любой ОС), кап длины. Явный save_as пользователя
 * не санитизируем (containment держит resolveWriteTarget).
 */
export function sanitizeFileName(name: string): string {
  const base = path.basename(name.trim());
  return [...base]
    .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
    .join('')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 150);
}

/** Имя из хвоста URL-пути (query отбрасывается); корень сайта без пути → undefined. */
export function nameFromUrl(u: URL): string | undefined {
  const tail = u.pathname.split('/').filter(Boolean).pop();
  if (!tail) return undefined;
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

/**
 * Isolated quarantine download folder outside File Access roots.
 * Prevents downloaded untrusted files from landing in Downloads / File Access folders.
 */
export function defaultQuarantineDownloadsDir(): string {
  return path.join(getWorkspaceDir(), 'quarantine-downloads');
}

/** @deprecated Kept for compatibility; defaults to isolated quarantine folder. */
export function defaultDownloadsDir(): string | null {
  return defaultQuarantineDownloadsDir();
}

/** Результат выбора назначения: папка + желаемое имя (свободное имя подберёт saveBytesUnique). */
export type SaveDestination =
  | { ok: true; dir: string; desired: string; quarantine?: boolean }
  | { ok: false; error: string };

/**
 * Resolve save destination:
 * - Explicit absolute or `~/…` path → validated against File Access allowlist (`quarantine: false`).
 * - Bare filename or omitted → saved into isolated `<workspace>/quarantine-downloads` outside File Access.
 */
export function resolveSaveDestination(
  saveAs: string | undefined,
  fallbackName: string,
): SaveDestination {
  const explicit = saveAs?.trim();
  if (explicit) {
    const expanded = expandTilde(explicit);
    if (path.isAbsolute(expanded)) {
      return {
        ok: true,
        dir: path.dirname(expanded),
        desired: path.basename(expanded),
        quarantine: false,
      };
    }
    const q = defaultQuarantineDownloadsDir();
    const safeName = sanitizeFileName(expanded) || fallbackName;
    return { ok: true, dir: q, desired: safeName, quarantine: true };
  }
  return {
    ok: true,
    dir: defaultQuarantineDownloadsDir(),
    desired: fallbackName,
    quarantine: true,
  };
}

/**
 * Save bytes atomically into the isolated quarantine folder (never overwrites existing files).
 */
export async function saveBytesQuarantine(
  dir: string,
  desired: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  await fsp.mkdir(dir, { recursive: true });
  const realDir = await fsp.realpath(dir);
  const safeBase = sanitizeFileName(desired) || 'download';
  const nameParts = path.parse(safeBase);
  for (let i = 0; i < MAX_NAME_TRIES; i++) {
    const candidate = i === 0 ? safeBase : `${nameParts.name} (${i})${nameParts.ext}`;
    const full = path.join(realDir, candidate);
    try {
      await fsp.writeFile(full, bytes, { flag: 'wx', signal });
      return { ok: true, path: full };
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      return { ok: false, error: 'Could not write the file to quarantine.' };
    }
  }
  return { ok: false, error: 'Could not find a free file name (too many copies exist).' };
}

/**
 * Записать байты под свободным именем внутри белого списка: занятое имя → числовой суффикс,
 * запись с flag 'wx' (атомарный отказ, если файл появился между проверкой и записью).
 */
export async function saveBytesUnique(
  dir: string,
  desired: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const nameParts = path.parse(desired);
  for (let i = 0; i < MAX_NAME_TRIES; i++) {
    const candidate = i === 0 ? desired : `${nameParts.name} (${i})${nameParts.ext}`;
    const target = await resolveWriteTarget(path.join(dir, candidate));
    if (!target.ok) return { ok: false, error: target.error };
    if (target.exists) continue;
    try {
      await fsp.writeFile(target.real, bytes, { flag: 'wx', signal });
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      return { ok: false, error: 'Could not write the file.' };
    }
    return { ok: true, path: target.real };
  }
  return { ok: false, error: 'Could not find a free file name (too many copies exist).' };
}

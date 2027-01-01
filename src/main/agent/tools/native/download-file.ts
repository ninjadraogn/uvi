// ============================================
// NATIVE TOOL — download_file (generic-скачивание из интернета)
// ============================================
// «curl без логина»: скачать файл по прямой http(s)-ссылке на диск пользователя. Сеть —
// Electron net.fetch из main (без браузерных куки/сессий/JS-рендера) — анти-бот, пейволы и
// требующие логина ссылки НЕ работают, это честная граница (модель пересказывает ошибку).
// Назначение/имя/запись — общий слой file-save.ts (дефолт — системная Downloads, белый
// список, числовые суффиксы вместо перезаписей).
//
// Кап 100 МБ (щедрее мессенджерских 20 МБ в mcp/watch/media.ts — generic-файлы крупнее):
// по Content-Length ДО чтения тела и по факту В ПРОЦЕССЕ (стрим-чтение обрывается на
// превышении — лишнее не докачиваем).

import { net } from 'electron';
import * as path from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry';
import {
  extFromMime,
  nameFromUrl,
  resolveSaveDestination,
  sanitizeFileName,
  saveBytesQuarantine,
  saveBytesUnique,
} from './file-save';

/** Кап скачивания generic-файлов (100 МБ). */
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

/** Свой таймаут (дефолтных 45с крупному файлу на небыстром канале может не хватить). */
const DOWNLOAD_TIMEOUT_MS = 180_000;

// Притворяемся браузером (как web_fetch): многие сайты отдают ботам 403 на дефолтный UA.
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Имя из Content-Disposition: RFC 5987 `filename*=UTF-8''…` приоритетно, затем `filename="…"`.
function nameFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*utf-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      // битая кодировка — ниже попробуем обычный filename=
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"/.exec(header) ?? /filename\s*=\s*([^;]+)/.exec(header);
  return plain ? plain[1].trim() : undefined;
}

function sizeError(size?: number): string {
  const known = typeof size === 'number' ? ` (${(size / (1024 * 1024)).toFixed(1)} MB)` : '';
  return `The file is too large${known} — the limit is ${MAX_DOWNLOAD_BYTES / (1024 * 1024)} MB.`;
}

// Прочитать тело с капом по факту: стрим-чтение с нарастающим счётчиком, превышение —
// cancel и ошибка (не докачиваем 2 ГБ ради сообщения «слишком большой»). Abort ctx.signal
// (Stop/таймаут) роняет reader.read — net.fetch уже получил тот же сигнал.
async function readBodyCapped(res: Response): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  // Тела-стрима нет (экзотика) — фолбэк на разовое чтение с пост-проверкой.
  if (!reader) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new Error(sizeError(bytes.byteLength));
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(sizeError());
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export const downloadFileTool = defineTool({
  name: 'download_file',
  description:
    "Download a file from a direct http(s) URL and save it on the user's disk. Default destination is the user's Downloads folder; any destination must be inside an allowed folder. Plain unauthenticated download (no login, no cookies, no JavaScript) — if the link requires sign-in or the site blocks automated downloads, this fails and you should tell the user honestly. If the URL is a web page, its HTML is saved as-is. Limit 100 MB. Existing files are never overwritten — a numeric suffix is added.",
  inputSchema: z.object({
    url: z.string().min(1).describe('Direct http(s) URL of the file to download.'),
    save_as: z
      .string()
      .optional()
      .describe(
        "Optional: a file name (saved into the user's Downloads folder) or an absolute path inside an allowed folder (may start with ~/). Default: a name derived from the response headers or the URL.",
      ),
  }),
  risk: 'sensitive',
  speakLabel: 'Downloading a file',
  timeoutMs: DOWNLOAD_TIMEOUT_MS,
  voiceNote: true, // внешнее/медленное действие — проговаривание
  execute: async ({ url, save_as }, { signal }) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: 'Invalid URL' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Only http(s) URLs are allowed' };
    }

    // --- скачивание (кап по Content-Length до тела + по факту в процессе) ---
    let res: Response;
    try {
      res = await net.fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: '*/*' },
        signal,
      });
    } catch (e) {
      return {
        ok: false,
        error: `Download failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (!res.ok) {
      // 403/анти-бот — частый случай границы «curl без логина»: подсказываем модели причину.
      const hint =
        res.status === 403 || res.status === 401
          ? ' (the site likely requires sign-in or blocks automated downloads)'
          : '';
      return { ok: false, error: `Download failed: HTTP ${res.status}${hint}` };
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_DOWNLOAD_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, error: sizeError(declared) };
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBodyCapped(res);
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : 'Download failed while reading the response.',
      };
    }
    const mime = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || undefined;

    // --- имя по умолчанию: Content-Disposition → хвост URL → hostname; расширение из mime ---
    let fallback =
      sanitizeFileName(
        nameFromContentDisposition(res.headers.get('content-disposition')) ??
          nameFromUrl(parsed) ??
          parsed.hostname,
      ) || 'download';
    if (!path.extname(fallback)) fallback += extFromMime(mime);

    // --- запись: изолированный quarantine по умолчанию, явный save_as — по белому списку ---
    const dest = resolveSaveDestination(save_as, fallback);
    if (!dest.ok) return { ok: false, error: dest.error };
    const saved = dest.quarantine
      ? await saveBytesQuarantine(dest.dir, dest.desired, bytes, signal)
      : await saveBytesUnique(dest.dir, dest.desired, bytes, signal);
    if (!saved.ok) return saved;
    return {
      ok: true,
      path: saved.path,
      bytes: bytes.byteLength,
      ...(mime ? { mimeType: mime } : {}),
      ...(mime === 'text/html'
        ? { note: 'The URL returned an HTML page — saved its HTML as-is.' }
        : {}),
    };
  },
});

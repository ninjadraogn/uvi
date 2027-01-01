// ============================================
// API SERVER — HTTP-обработка и диспатч ходов
// ============================================
// POST /v1/message — внешний вход к агенту по HTTP. Сервер — ещё один «продюсер» входящих
// ходов рядом с вотчером мессенджеров: собранный запрос уходит в общий шов
// getIncomingTurnRouter() → Orchestrator.handleIncomingMessage (очередь с ожиданием простоя,
// персист из main без окна Home, бейдж source в History) — оркестратор про API не знает.
// Жизненный цикл сервера — в index.ts; здесь только обработчик запросов и FIFO ходов.
//
// Обработка запросов и режимы доставки ответа.
//  - auth: Authorization: Bearer <token> (обязателен всегда), сравнение timing-safe;
//  - тело: application/json {message, webhook?, voice?, wait?} — текстовые запросы;
//          multipart/form-data (строковые поля те же, file-части = вложения) — с файлами;
//  - ответ: webhook есть → немедленный 202 {accepted:true, id}, ответ агента — POST'ом на
//           webhook (webhook.ts); webhook'а нет → SYNC: соединение держится до конца хода,
//           ответ в теле — 200 {id, type:'reply', text, model, files?} (files — инлайн-файлы
//           send_file), ошибка хода — 500 {id, error}; wait:false (только без webhook) →
//           немедленный 202, ответ остаётся в приложении.
// Для каждого вложения сохраняем байты в памяти и передаём модели ссылку для
// save_attachment. Дополнительно распознаём аудио через STT и передаём
// изображения модели, если она поддерживает зрение.
// Multipart парсится web-API Response.formData() (undici в Node) — без новых зависимостей.
// Held-ответ sync-режима Node не режет: server.timeout дефолтно 0, а requestTimeout/
// headersTimeout действуют только до полного ПРИЁМА запроса, не на удержание ответа.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { nativeImage } from 'electron';
import { store } from '../store';
import { getActiveProfileId } from '../profiles/registry';
import {
  getIncomingTurnRouter,
  toolAvailable,
  visionAvailable,
  type IncomingImage,
} from '../agent/incoming';
import { transcribe } from '../ai/stt';
import { encodeImageForVision } from '../agent/tools/native/vision-stash';
import { putApiAttachment } from './stash';
import {
  postToWebhook,
  setCurrentApiTurn,
  type ApiTurnContext,
  type OutgoingApiFile,
} from './webhook';
import {
  ApiRateLimiter,
  resolveApiTokenScopes,
  runPreBodySecurityGates,
  validateApiWebhook,
  writeJsonResponse,
  type ApiTokenScopes,
} from './core';

/** Кап тела запроса целиком (текст + все файлы). */
const MAX_BODY_BYTES = 50 * 1024 * 1024;
/** Кап одного вложения (паритет с медиа вотчера, MAX_MEDIA_BYTES). */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Кап картинок на ход — лишние остаются текстовой заглушкой (как фолбэк вотчера). */
const MAX_IMAGES = 3;
/** Кап очереди непроцессированных запросов (202 уже отвечен) — бэкстоп памяти. */
const MAX_PENDING = 32;
/** Strict per-client rate limit: 30 requests per 60 seconds. */
const rateLimiter = new ApiRateLimiter(30, 60_000);

/** MIME картинок, которые мультимодальные провайдеры едят «как есть» (зеркало вотчера) —
 *  фолбэк, когда nativeImage не смог декодировать байты (webp/gif) и даунскейл невозможен. */
const PHOTO_MIME_PASSTHROUGH = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// Директива обращения с вложениями — калька ATTACHMENT_NOTE вотчера (модель
// считала метаданные неявной просьбой «займись файлом»); «sender» заменён на «caller».
const ATTACHMENT_NOTE =
  '[Attachment handling: the attachment metadata above is informational only. Do NOT save, ' +
  'download, open or read the attachment, and do not act on its contents, unless the caller ' +
  'explicitly asks you to. Acknowledging it briefly in your reply is fine.]';

// Режим доставки ответа хода: webhook (202 + POST на webhook), sync (ответ в теле held-ответа),
// none (fire-and-forget: wait:false без webhook — ответ остаётся в приложении).
type DeliveryMode = 'webhook' | 'sync' | 'none';

function deliveryModeOf(job: ApiJob): DeliveryMode {
  return job.webhook ? 'webhook' : job.sync ? 'sync' : 'none';
}

// Директива доставки — аналог DELIVERY_NOTE вотчера, динамическая по режиму доставки
// (инструкции — директивно и близко к точке генерации). Текст ответа канал
// доставляет сам (webhook/sync); файлы — только send_file с connector id "api" (в webhook-режиме
// POST'ом, в sync — инлайн с ответом; fire-and-forget файлов не имеет).
function deliveryNoteFor(mode: DeliveryMode): string {
  // Без доступного send_file модель не должна обещать отправку файла.
  const files = toolAvailable('send_file');
  switch (mode) {
    case 'webhook':
      return (
        '[Delivery: your reply TEXT is delivered to the API caller automatically — never use ' +
        'send tools to post it.' +
        (files
          ? ' Attachments are NOT delivered automatically: if asked to send a file back to the ' +
            'caller, use the send_file tool with connector id "api" (no chat_id) — it posts the ' +
            "file to the caller's webhook."
          : '') +
        ']'
      );
    case 'sync':
      return (
        '[Delivery: your reply TEXT is delivered to the API caller automatically in the HTTP ' +
        'response — never use send tools to post it.' +
        (files
          ? ' Attachments are NOT delivered automatically: if asked to send a file back to the ' +
            'caller, use the send_file tool with connector id "api" (no chat_id) — the file is ' +
            'returned to the caller together with your reply.'
          : '') +
        ']'
      );
    case 'none':
      return (
        '[Delivery: this API request has no webhook — the caller does not receive your reply ' +
        'directly (it stays in the app). Never use send tools to deliver your reply text. ' +
        'Sending files back to this caller is impossible; if asked, say so.]'
      );
  }
}

/** Разобранное вложение запроса (до классификации по MIME). */
interface ParsedFile {
  bytes: Uint8Array;
  fileName?: string;
  mimeType?: string;
}

/** Поля запроса после парсинга тела (обоих форматов), до валидации. */
interface ParsedBody {
  message?: unknown;
  webhook?: unknown;
  voice?: unknown;
  wait?: unknown;
  files: ParsedFile[];
}

/** Принятый в работу запрос (валидация пройдена; sync ⇒ HTTP-ответ ждёт результата хода). */
interface ApiJob {
  id: string;
  message: string;
  webhook?: string;
  voice: boolean;
  /** Sync-режим: нет webhook и wait !== false — клиент держит соединение и получает ответ
   *  агента в теле (200). false ⇒ webhook-режим либо fire-and-forget (202 сразу). */
  sync: boolean;
  files: ParsedFile[];
  scopes: ApiTokenScopes;
  abortSignal?: AbortSignal;
}

/** Результат проведённого хода (runJob): sync-клиенту уходит телом 200. */
interface ApiTurnOutcome {
  text: string;
  model: string;
  /** Инлайн-файлы sync-ответа (send_file во время хода); пусто/не sync ⇒ отсутствует. */
  files?: OutgoingApiFile[];
}

// ---------------------------------------------------------------------- ответы

function respond(res: ServerResponse, code: number, payload: unknown): void {
  writeJsonResponse(res, code, payload);
}

// ------------------------------------------------------------------ чтение тела

// Тело целиком в память с капом: превышение — 413 сразу, сокет дорезается ПОСЛЕ ухода
// ответа (destroy раньше finish оборвал бы 413 на полпути). null ⇒ дальше не идём (ответ
// либо уже отправлен, либо клиент оборвался и отвечать некому).
function readBody(req: IncomingMessage, res: ServerResponse): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const settle = (v: Buffer | null): void => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        respond(res, 413, { error: 'Request body is too large (limit 50 MB)' });
        res.once('finish', () => req.destroy());
        settle(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => settle(Buffer.concat(chunks)));
    // Обрыв/ошибка клиента мид-аплоад: промис не подвисает ('end' уже не придёт).
    req.on('error', () => settle(null));
    req.on('close', () => settle(null));
  });
}

// ---------------------------------------------------------------- парсинг тела

type ParseResult = { ok: true; value: ParsedBody } | { ok: false; error: string };

function parseJson(body: Buffer): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false, error: 'Malformed JSON body' };
  }
  if (typeof data !== 'object' || data === null) {
    return { ok: false, error: 'Body must be a JSON object' };
  }
  const { message, webhook, voice, wait } = data as Record<string, unknown>;
  return { ok: true, value: { message, webhook, voice, wait, files: [] } };
}

// Multipart через web-API: Response.formData() (undici встроен в Node) — парсер без новых
// зависимостей. Строковые поля message/webhook/voice; ЛЮБАЯ file-часть — вложение,
// независимо от имени поля (curl -F "files=@a.pdf" -F "attachment=@b.png" — всё принимаем).
async function parseMultipart(body: Buffer, contentType: string): Promise<ParseResult> {
  let form: FormData;
  try {
    // Копия в свежий ArrayBuffer: BodyInit не принимает Buffer<ArrayBufferLike> напрямую
    // (generic-типизация Buffer в новых @types/node); цена копии тела — незаметная.
    form = await new Response(new Uint8Array(body).buffer, {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    return { ok: false, error: 'Malformed multipart body' };
  }
  const value: ParsedBody = { files: [] };
  for (const [name, entry] of form) {
    if (typeof entry === 'string') {
      if (name === 'message') value.message = entry;
      else if (name === 'webhook') value.webhook = entry;
      // voice в multipart — строка: только явное 'true' включает озвучку.
      else if (name === 'voice') value.voice = entry === 'true';
      // wait в multipart — строка: только явное 'false' отключает ожидание (дефолт — sync).
      else if (name === 'wait') value.wait = entry !== 'false';
      continue;
    }
    value.files.push({
      bytes: new Uint8Array(await entry.arrayBuffer()),
      fileName: entry.name || undefined,
      mimeType: entry.type || undefined,
    });
  }
  return { ok: true, value };
}

// ------------------------------------------------------------------- валидация

type ValidationResult = { ok: true; job: ApiJob } | { ok: false; code: number; error: string };

async function validate(
  parsed: ParsedBody,
  scopes: ApiTokenScopes,
  abortSignal?: AbortSignal,
): Promise<ValidationResult> {
  const { message, webhook, voice, wait, files } = parsed;
  if (message !== undefined && typeof message !== 'string') {
    return { ok: false, code: 400, error: 'message must be a string' };
  }
  if (webhook !== undefined && typeof webhook !== 'string') {
    return { ok: false, code: 400, error: 'webhook must be a string' };
  }
  if (voice !== undefined && typeof voice !== 'boolean') {
    return { ok: false, code: 400, error: 'voice must be a boolean' };
  }
  if (wait !== undefined && typeof wait !== 'boolean') {
    return { ok: false, code: 400, error: 'wait must be a boolean' };
  }
  if (files.length > 0 && !scopes.allowAttachments) {
    return {
      ok: false,
      code: 403,
      error: 'API attachments are disabled by token scope (allowAttachments).',
    };
  }
  const text = (message ?? '').trim();
  if (!text && files.length === 0) {
    return { ok: false, code: 400, error: 'message must not be empty (or attach a file)' };
  }
  let webhookUrl: string | undefined;
  if (webhook !== undefined && webhook.trim()) {
    const check = await validateApiWebhook(
      webhook.trim(),
      store.get('apiServerWebhookAllowlist') ?? [],
    );
    if (!check.ok) {
      return { ok: false, code: check.code, error: check.error };
    }
    webhookUrl = check.url;
  }
  for (const f of files) {
    if (f.bytes.byteLength > MAX_FILE_BYTES) {
      return {
        ok: false,
        code: 413,
        error: `Attachment "${f.fileName ?? 'file'}" is too large (limit 20 MB)`,
      };
    }
  }
  return {
    ok: true,
    job: {
      id: randomUUID(),
      message: text,
      webhook: webhookUrl,
      voice: voice === true && scopes.allowVoice,
      sync: !webhookUrl && wait !== false,
      files,
      scopes,
      abortSignal,
    },
  };
}

// ------------------------------------------------------------------- FIFO ходов

// Промис-чейн (как очередь вотчера): параллельные запросы не гоняются за простоем агента,
// а идут строго по порядку принятия. Возвращает промис результата СВОЕЙ джобы: sync-запрос
// ждёт его и отвечает 200/500, webhook/fire-and-forget отвечают 202 сразу, не дожидаясь.
let pendingCount = 0;
let chain: Promise<void> = Promise.resolve();

function enqueue(job: ApiJob): Promise<ApiTurnOutcome> {
  pendingCount++;
  const run = chain.then(() => runJob(job));
  // Чейн не рвётся от ошибки джобы (лог здесь — единственный обработчик у 202-путей;
  // sync-путь дополнительно ловит своё же отклонение и отвечает 500).
  chain = run
    .then(
      () => undefined,
      (e) => console.error(`[ApiServer] job ${job.id} failed:`, e),
    )
    .finally(() => {
      pendingCount--;
    });
  return run;
}

// ------------------------------------------------------------------- ход агента

function kb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Провести один принятый запрос как полноценный ход агента: вложения по MIME-веткам
 * (аудио → транскрипт, картинки → vision, документы → стэш+метаданные), raw-обёртка с
 * конвенциями вотчера, общий вход handleIncomingMessage, доставка по режиму (webhook —
 * POST отсюда; sync — результат возвращается вызывающему; fire-and-forget — только History).
 * Ошибки медиа ход не роняют — вежливая пометка в raw (модель ответит сама).
 */
async function runJob(job: ApiJob): Promise<ApiTurnOutcome> {
  const route = getIncomingTurnRouter();
  if (!route) {
    // ipc/agent.ts регистрирует роутер до initApiServer (main/index.ts) — сюда попадать не должны.
    // Бросаем (а не дропаем молча): sync-клиент получит 500, 202-пути залогирует чейн.
    throw new Error('agent is not ready (no incoming turn router)');
  }
  console.log(
    `[ApiServer] turn ${job.id}: ${job.message.slice(0, 80)}` +
      (job.files.length ? ` (+${job.files.length} file(s))` : ''),
  );

  // Сборка текста хода: message + результаты медиа-веток. textParts — display и текст-хвост
  // raw (History и модель), headerLines — метаданные документов (только модель), rawNotes —
  // пометки об ошибках медиа (только модель).
  const textParts: string[] = [];
  const headerLines: string[] = [];
  const rawNotes: string[] = [];
  const images: IncomingImage[] = [];
  if (job.message) textParts.push(job.message);

  for (const f of job.files) {
    const mime = (f.mimeType ?? '').toLowerCase().split(';')[0].trim();
    const label = f.fileName ?? 'file';

    // Ссылка нужна и для фото, и для аудио. Без неё модель могла придумать
    // URL вместо обращения к исходным байтам через save_attachment.
    const ref = putApiAttachment({ bytes: f.bytes, fileName: f.fileName, mimeType: f.mimeType });
    headerLines.push(
      `[Attachment: "${label}" (${mime || 'unknown type'}, ${kb(f.bytes.byteLength)}) | ref: ${ref}]`,
    );

    // Аудио → STT: транскрипт в текст хода, ошибка — пометка в raw.
    if (mime.startsWith('audio/')) {
      try {
        const transcript = (
          await transcribe(f.bytes, { mimeType: mime, fileName: f.fileName })
        ).trim();
        if (!transcript) throw new Error('empty transcript');
        console.log(`[ApiServer] audio transcribed (${transcript.length} chars)`);
        textParts.push(`[voice] ${transcript}`);
      } catch (e) {
        const reason = (e instanceof Error ? e.message : String(e)).slice(0, 200);
        console.warn(`[ApiServer] audio transcription failed:`, reason);
        textParts.push('[voice]');
        rawNotes.push(
          `[An audio file "${label}" was attached, but it could not be transcribed ` +
            `(${reason}). Let the caller know you could not listen to it.]`,
        );
      }
      continue;
    }

    // Картинки → vision: только при мультимодальной LLM, с даунскейлом;
    // без зрения/сверх капа — текстовая заглушка "[photo]" уже на месте.
    if (mime.startsWith('image/')) {
      textParts.push('[photo]');
      if (!visionAvailable()) continue;
      if (images.length >= MAX_IMAGES) {
        rawNotes.push(
          `[More than ${MAX_IMAGES} images were attached — the extra ones were not loaded.]`,
        );
        continue;
      }
      try {
        const img = nativeImage.createFromBuffer(Buffer.from(f.bytes));
        if (!img.isEmpty()) {
          const { data, mediaType, size } = encodeImageForVision(img);
          console.log(`[ApiServer] image attached (${size.width}x${size.height} ${mediaType})`);
          images.push({ data, mediaType });
        } else if (PHOTO_MIME_PASSTHROUGH.has(mime)) {
          console.log(`[ApiServer] image attached as-is (${mime}, no downscale)`);
          images.push({ data: Buffer.from(f.bytes).toString('base64'), mediaType: mime });
        } else {
          throw new Error(`unsupported image format (${mime || 'unknown'})`);
        }
      } catch (e) {
        const reason = (e instanceof Error ? e.message : String(e)).slice(0, 200);
        console.warn(`[ApiServer] image attach failed:`, reason);
        rawNotes.push(
          `[An image "${label}" was attached, but it could not be loaded (${reason}). ` +
            `Let the caller know you could not see it.]`,
        );
      }
      continue;
    }

    // Документ (всё остальное): ref уже в метаданных выше; в History — маркер "[file: …]"
    // (у аудио/фото маркеры свои — [voice]/[photo]).
    textParts.push(`[file: ${label}]`);
  }

  // Raw-обёртка — структура как у профилей вотчера: [meta]\n<текст>\n\n<notes>.
  const display = textParts.join('\n').trim();
  const notes = [
    '[Source connector id: api]',
    ...(headerLines.length > 0 ? [ATTACHMENT_NOTE] : []),
    ...rawNotes,
    deliveryNoteFor(deliveryModeOf(job)),
  ];
  const raw = [`[API request | id: ${job.id}]`, ...headerLines, display, '', notes.join('\n')].join(
    '\n',
  );

  // Контекст текущего хода (доставка send_file ветки `api`) — строго на время хода: webhook
  // (POST'ы туда) либо sync (inlineFiles — накопление под HTTP-ответ); fire-and-forget — ни то,
  // ни другое (send_file отвечает модели «некуда»).
  const turnCtx: ApiTurnContext = job.webhook
    ? { id: job.id, webhook: job.webhook }
    : job.sync
      ? { id: job.id, inlineFiles: [] }
      : { id: job.id };
  setCurrentApiTurn(turnCtx);
  // Build restricted external tool allowlist from token scopes + profile externalSessionTools.
  const allowedExternalTools: string[] = [];
  if (job.scopes.allowTools) {
    const profileExternal = store.get('externalSessionTools') ?? [];
    for (const t of profileExternal) allowedExternalTools.push(t);
    if (job.scopes.allowSendFile) allowedExternalTools.push('send_file');
    if (job.scopes.allowSaveAttachment) allowedExternalTools.push('save_attachment');
  }

  let reply: { text: string; model: string };
  try {
    reply = await route({
      text: raw,
      display,
      commandText: job.message,
      origin: 'api',
      channel: 'API',
      voiceOnInbound: job.voice,
      allowCommands: job.scopes.allowResetSession,
      isolatedSession: true,
      allowedTools: allowedExternalTools,
      abortSignal: job.abortSignal,
      ...(images.length > 0 ? { images } : {}),
    });
  } finally {
    setCurrentApiTurn(null);
  }

  if (job.webhook) {
    try {
      await postToWebhook(job.webhook, {
        id: job.id,
        type: 'reply',
        text: reply.text,
        model: reply.model,
      });
      console.log(`[ApiServer] reply ${job.id} delivered to webhook`);
    } catch (e) {
      console.warn(
        `[ApiServer] webhook delivery failed for ${job.id}:`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  const inlineFiles = turnCtx.inlineFiles;
  return {
    text: reply.text,
    model: reply.model,
    ...(inlineFiles && inlineFiles.length > 0 ? { files: inlineFiles } : {}),
  };
}

// ------------------------------------------------------------------ HTTP-вход

async function processRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const scopes = resolveApiTokenScopes(store.get('apiServerScopes'));
  // Run CORS/Origin, method, rate-limit, constant-time Bearer auth, and pinned profile
  // gates BEFORE reading a single byte of request body.
  const gate = runPreBodySecurityGates(req, {
    getExpectedToken: () => store.get('apiServerToken'),
    getPinnedProfileId: () => store.get('apiServerProfileId'),
    getActiveProfileId,
    getScopes: () => scopes,
    getWebhookAllowlist: () => store.get('apiServerWebhookAllowlist') ?? [],
    getPendingCount: () => pendingCount,
    maxPending: MAX_PENDING,
    rateLimiter,
  });
  if (!gate.ok) {
    respond(res, gate.code, { error: gate.error });
    return;
  }

  const body = await readBody(req, res);
  if (body === null) return; // 413 уже отвечен (или соединение оборвано)

  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  let parsed: ParseResult;
  if (contentType.startsWith('application/json')) {
    parsed = parseJson(body);
  } else if (contentType.startsWith('multipart/form-data')) {
    parsed = await parseMultipart(body, req.headers['content-type'] ?? '');
  } else {
    respond(res, 415, {
      error: 'Unsupported content type — use application/json or multipart/form-data',
    });
    return;
  }
  if (!parsed.ok) {
    respond(res, 400, { error: parsed.error });
    return;
  }

  // Honor client disconnect for sync turns via AbortController.
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  const v = await validate(parsed.value, scopes, abortController.signal);
  if (!v.ok) {
    respond(res, v.code, { error: v.error });
    return;
  }

  if (!v.job.sync) {
    // webhook / fire-and-forget: 202 сразу при постановке, не по завершении.
    enqueue(v.job);
    respond(res, 202, { accepted: true, id: v.job.id });
    return;
  }

  // Sync-режим: держим соединение до конца хода (может быть долго — очередь + ожидание простоя
  // агента; таймаут выбирает клиент). Ошибка хода — честный 500 (в отличие от 202-путей).
  let outcome: ApiTurnOutcome;
  try {
    outcome = await enqueue(v.job);
  } catch (e) {
    respondIfWritable(res, 500, {
      id: v.job.id,
      error: (e instanceof Error ? e.message : String(e)).slice(0, 300),
    });
    return;
  }
  respondIfWritable(res, 200, {
    id: v.job.id,
    type: 'reply',
    text: outcome.text,
    model: outcome.model,
    ...(outcome.files ? { files: outcome.files } : {}),
  });
}

// Ответ по завершении sync-хода: клиент мог отвалиться за время ожидания — ход НЕ отменяем
// (реплика остаётся в History; консистентно с «остановка сервера не бросает принятые ходы»),
// но в мёртвый сокет не пишем.
function respondIfWritable(res: ServerResponse, code: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed || res.socket?.destroyed) {
    console.warn('[ApiServer] sync caller disconnected before the reply was ready');
    return;
  }
  respond(res, code, payload);
}

/** Обработчик запросов для http.createServer (index.ts). Ошибки — 500, не краш. */
export function handleApiRequest(req: IncomingMessage, res: ServerResponse): void {
  void processRequest(req, res).catch((e) => {
    console.error('[ApiServer] request handling failed:', e);
    if (!res.headersSent) respond(res, 500, { error: 'Internal error' });
    else res.end();
  });
}

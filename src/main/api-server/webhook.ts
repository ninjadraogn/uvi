// ============================================
// Доставка ответа и контекст текущего хода.
// ============================================
// Три режима доставки ответа (server.ts): webhook (202 сразу, ответ POST'ом на webhook),
// sync (без webhook — соединение держится, ответ в теле HTTP-ответа), fire-and-forget
// (без webhook + wait:false — 202, ответ остаётся в приложении). Payload'ы типизированы,
// общий id запроса — корреляция на принимающей стороне:
//   {id, type:'reply', text, model, files?}               — финальный текст хода (files — только
//                                                           sync: инлайн-файлы send_file);
//   {id, type:'file', fileName, mediaType, data(base64)}  — исходящий файл (send_file, webhook).
// Доставка webhook — net.fetch из main (как вся сеть проекта), fire-and-forget с логом: ретраев
// в v1 нет намеренно (принимающая сторона — скрипт пользователя; для сверки у него есть id).
//
// Контекст «текущий ход» — привязка доставки к ходу для ветки `api` тула send_file: FIFO
// api-server ведёт один ход за раз, поэтому достаточно одной ячейки. Живёт ТОЛЬКО на время
// хода — «отправь файл в API» позже из локального разговора невозможен по построению
// (webhook/ожидающий ответ принадлежат запросу, а не каналу-подписке). В sync-режиме send_file
// не POST'ит, а копит файлы в контексте — server.ts кладёт их полем files[] в HTTP-ответ.

import { net } from 'electron';
import { store } from '../store';
import { postValidatedWebhook } from './core';

/** Таймаут POST'а на webhook — принимающая сторона может быть медленным скриптом. */
const WEBHOOK_TIMEOUT_MS = 30_000;
/** Кап исходящего файла (паритет с капом входящих вложений). */
const OUTGOING_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** Кап СУММЫ инлайн-файлов sync-ответа — бэкстоп памяти (в отличие от webhook-пути, где файлы
 *  уходят сразу, здесь они копятся до конца хода). */
const INLINE_FILES_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

/** Исходящий файл sync-ответа: send_file копит их в контексте хода, server.ts отдаёт полем
 *  files[] в HTTP-ответе (та же форма, что у webhook-payload'а {type:'file'}, минус id/type). */
export interface OutgoingApiFile {
  fileName: string;
  mediaType: string;
  /** base64 байтов файла. */
  data: string;
}

export interface ApiTurnContext {
  id: string;
  /** Есть ⇒ webhook-режим: send_file POST'ит {type:'file'} сюда. */
  webhook?: string;
  /** Есть (и нет webhook) ⇒ sync-режим: send_file копит файлы сюда, ответ ждёт клиент.
   *  Нет ни webhook, ни inlineFiles ⇒ fire-and-forget: отправка файлов невозможна. */
  inlineFiles?: OutgoingApiFile[];
  /** Сумма СЫРЫХ байтов накопленного в inlineFiles (бэкстоп INLINE_FILES_MAX_TOTAL_BYTES). */
  inlineBytesTotal?: number;
}

let currentTurn: ApiTurnContext | null = null;

/** Привязать контекст перед стартом хода (server.ts); снимается там же в finally (null). */
export function setCurrentApiTurn(ctx: ApiTurnContext | null): void {
  currentTurn = ctx;
}

/** POST JSON на webhook. Бросает на сетевой/HTTP-ошибке — вызывающий логирует/оборачивает. */
export async function postToWebhook(webhook: string, payload: unknown): Promise<void> {
  await postValidatedWebhook(webhook, payload, {
    allowlist: store.get('apiServerWebhookAllowlist') ?? [],
    signingSecret: store.get('apiServerWebhookSecret') || undefined,
    timeoutMs: WEBHOOK_TIMEOUT_MS,
    fetchImpl: net.fetch,
  });
}

/** Результат отправки файла вызвавшему (send_file — ошибки уходят текстом модели). */
export type ApiFileSendResult = { ok: true } | { ok: false; error: string };

/**
 * Отправить файл НАЗАД вызвавшему (send_file, ветка `api`): webhook-режим — POST {type:'file'}
 * на webhook ТЕКУЩЕГО API-хода; sync-режим — накопление в контексте (уедет инлайн полем files[]
 * HTTP-ответа). Вне API-хода / fire-and-forget без webhook — внятная ошибка модели.
 */
export async function sendFileToApiCaller(file: {
  bytes: Uint8Array;
  fileName: string;
  mimeType?: string;
}): Promise<ApiFileSendResult> {
  if (!currentTurn) {
    return {
      ok: false,
      error:
        'Files can only be sent back to the API caller while handling an API request — ' +
        'there is no caller to deliver to right now.',
    };
  }
  if (file.bytes.byteLength > OUTGOING_FILE_MAX_BYTES) {
    return { ok: false, error: 'The file is too large to send (limit 20 MB).' };
  }
  if (currentTurn.webhook) {
    try {
      await postToWebhook(currentTurn.webhook, {
        id: currentTurn.id,
        type: 'file',
        fileName: file.fileName,
        mediaType: file.mimeType ?? 'application/octet-stream',
        data: Buffer.from(file.bytes).toString('base64'),
      });
    } catch (e) {
      return {
        ok: false,
        error: `Could not deliver the file to the webhook: ${
          e instanceof Error ? e.message : String(e)
        }`,
      };
    }
    return { ok: true };
  }
  // Sync-режим: файл копится в контексте хода и уедет вместе с текстом ответа. Тул отвечает
  // модели «ok» сразу — реальная доставка в конце хода (клиент отвалился ⇒ файл тихо пропадёт,
  // тот же размен, что у fire-and-forget webhook-доставки).
  if (currentTurn.inlineFiles) {
    const total = (currentTurn.inlineBytesTotal ?? 0) + file.bytes.byteLength;
    if (total > INLINE_FILES_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        error:
          'Too much file data is already attached to this reply (limit 50 MB total per request).',
      };
    }
    currentTurn.inlineFiles.push({
      fileName: file.fileName,
      mediaType: file.mimeType ?? 'application/octet-stream',
      data: Buffer.from(file.bytes).toString('base64'),
    });
    currentTurn.inlineBytesTotal = total;
    return { ok: true };
  }
  return {
    ok: false,
    error: 'This API request has no webhook, so there is no address to deliver the file to.',
  };
}

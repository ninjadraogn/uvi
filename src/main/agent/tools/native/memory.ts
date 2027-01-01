// ============================================
// NATIVE TOOLS — remember / recall
// ============================================
// Долговременная память компаньона. Хранилище — один Markdown `MEMORY.md` профиля
// (третий контекстный документ рядом с AGENTS.md/USER.md): агент дописывает факты
// инструментом `remember`, читает их `recall`, а пользователь видит/правит файл на
// странице Character → Memory. В системный промпт память НЕ попадает — только по
// recall (контекст не пухнет). Доступ к файлу — через context-слой (readDoc/writeDoc
// по ключу `memory`): единый путь + seed-шаблон + фолбэк.
//
// Риск обоих — `safe`: это запись короткой заметки в НАШ workspace и чтение СВОЕГО
// файла памяти, а не сеть/произвольная ФС/exec. При политике `balanced` это даёт
// возможность обновлять память без подтверждения каждого вызова.
//
// Формат записи — строка-буллет `- {text}{ #tags}` (дату не пишем: порядок файла =
// recency, чище для чтения человеком). recall считает записью любую непустую строку
// (маркер списка срезается) — файл правит и пользователь, в своём формате; шапку,
// blockquote шаблона и прочую служебную разметку пропускает.
//
// Граница с update_user: ядро профиля пользователя (имя, обращение,
// интересы) живёт в USER.md и обновляется тулом update_user — сюда идут ПРОЧИЕ
// устойчивые факты (проекты, планы, события, договорённости). Перекрытие формулировок
// убрано сознательно, чтобы модель не выбирала инструмент монеткой.

import { z } from 'zod';
import { defineTool } from '../registry';
import { AGENT_CONFIG as CFG } from '../../config';
import { readDoc, writeDoc } from '../../../context';
import { truncate } from './search/shared';

/** Служебная разметка, а не факт: заголовок, blockquote, ограда блока кода, горизонтальная линия. */
const NON_ENTRY_RE = /^(?:#{1,6}(?:\s|$)|>|```|~~~|([-*_])(?:\s*\1){2,}\s*$)/;

/** Маркер пункта списка: `-`/`*`/`+` или номер `1.`/`1)`. Номер — до 3 цифр, чтобы
 *  строка вида «2024. Переехал в Берлин» не теряла год. */
const LIST_MARKER_RE = /^(?:[-*+]|\d{1,3}[.)])(?:\s+|$)/;

/**
 * Достать записи памяти из Markdown: каждая непустая строка — запись, маркер списка
 * (если есть) срезается. Файл правит и пользователь — он может писать абзацами,
 * `*`-списками или нумерацией, а не только буллетами `- …`, как `remember`.
 * Шапку/blockquote шаблона и прочую служебную разметку пропускаем.
 */
function parseEntries(md: string): string[] {
  return md
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !NON_ENTRY_RE.test(line))
    .map((line) => line.replace(LIST_MARKER_RE, '').trim())
    .filter(Boolean);
}

/** Текст записи без хвостовых `#tag` (для дедупа по самому факту, не по тегам). */
function entryText(entry: string): string {
  return entry.replace(/(?:\s+#[\p{L}\p{N}_-]+)+\s*$/u, '').trim();
}

/** Китайский, японский, корейский: значимые слова там бывают в 1–2 знака. */
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const wordSegmenter =
  typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;

/**
 * Токены запроса для подстрочного поиска (lowercased). Слова режет Intl.Segmenter — он
 * понимает письменности без пробелов (китайский/японский: без него весь запрос был
 * одним «словом» и не совпадал ни с чем); сегменты дополнительно делим по пунктуации
 * («eldar's» → «eldar»). Минимальная длина: 3 для алфавитных языков (мусорные «is/the/и»
 * мимо), для CJK — без минимума (частые частицы вроде の/的 гасит вес-редкость в recall).
 */
function queryTokens(query: string): string[] {
  const lower = query.toLowerCase();
  const words = wordSegmenter
    ? [...wordSegmenter.segment(lower)].filter((s) => s.isWordLike).map((s) => s.segment)
    : [lower];
  return words
    .flatMap((w) => w.split(/[^\p{L}\p{N}]+/u))
    .filter((tok) => tok.length >= (CJK_RE.test(tok) ? 1 : 3));
}

export const rememberTool = defineTool({
  name: 'remember',
  description:
    'Save a short, durable fact worth keeping for the long term — ongoing projects, plans, events, agreements, people and things the user cares about. Do NOT save trivia or one-off details from the current conversation. Do NOT use it for the core user profile (their name, how to address them, their interests) — that lives in the user profile document and is updated with update_user. The fact is stored in long-term memory and can be looked up later with recall.',
  inputSchema: z.object({
    text: z
      .string()
      .min(1)
      .describe('The fact to remember, written as one short self-contained sentence.'),
    tags: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Optional short topic tags (e.g. "preferences", "work") to make the memory easier to find later.',
      ),
  }),
  risk: 'sensitive',
  speakLabel: 'Saving to memory',
  execute: async ({ text, tags }) => {
    const fact = text.replace(/\s+/g, ' ').trim();
    if (!fact) return { ok: false, error: 'Nothing to remember (empty text).' };

    const current = await readDoc('memory');
    const existing = parseEntries(current);

    // Дедуп точного повтора (по тексту факта без тегов, без учёта регистра) — не
    // плодим дубли при повторной просьбе «запомни ...».
    const factLower = fact.toLowerCase();
    if (existing.some((e) => entryText(e).toLowerCase() === factLower)) {
      return { ok: true, alreadyKnown: true, text: fact };
    }

    const tagSuffix =
      tags && tags.length > 0
        ? ' ' +
          tags
            .map((t) => t.replace(/[^\p{L}\p{N}_-]/gu, '').trim())
            .filter(Boolean)
            .map((t) => `#${t}`)
            .join(' ')
        : '';
    const entry = `- ${fact}${tagSuffix}`;

    // Если файл кончается пунктом списка — продолжаем его одиночным переводом строки;
    // иначе (шапка-шаблон, абзац пользователя) отделяем буллет пустой строкой.
    // Хвостовые пробелы текущего файла срезаем.
    const trimmed = current.replace(/\s+$/, '');
    const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1).trim();
    const continuesList = !NON_ENTRY_RE.test(lastLine) && LIST_MARKER_RE.test(lastLine);
    const next = `${trimmed}${continuesList ? '\n' : '\n\n'}${entry}\n`;
    await writeDoc('memory', next);

    return { ok: true, saved: fact, total: existing.length + 1 };
  },
});

// Приписка к частичной выдаче (память больше recallMaxChars): на общий вопрос «что ты
// обо мне помнишь» модель получала одну запись и выдавала её за всё (живой прогон
// пометку «по другой теме вызови снова» сочла не про себя).
const PARTIAL_GENERAL_NOTE =
  'If the user asked in general what you remember about them, do not present this as everything — say it is part of what you remember, or call recall again with other keywords.';

export const recallTool = defineTool({
  name: 'recall',
  description:
    "Look up what you've saved about the user in long-term memory. Call this before answering questions about the user, their preferences or past context — your memory is NOT in your context automatically. Pass a short query describing what you're looking for.",
  inputSchema: z.object({
    query: z.string().min(1).describe('What to look up, e.g. "favorite music".'),
  }),
  risk: 'safe',
  speakLabel: 'Checking my memory',
  execute: async ({ query }) => {
    const cfg = CFG.tools.memory;
    const entries = parseEntries(await readDoc('memory'));
    if (entries.length === 0) {
      return { ok: true, memories: [], note: 'Nothing has been saved to memory yet.' };
    }

    const shorten = (list: string[]): string[] => list.map((e) => truncate(e, cfg.entryMaxChars));
    // Частичная выдача (поиск/фолбэк): лучшие записи по порядку, пока сумма влезает в
    // recallMaxChars; первую отдаём всегда, даже если она одна больше потолка.
    const compact = (list: string[]): string[] => {
      const out: string[] = [];
      let used = 0;
      for (const entry of shorten(list.slice(0, cfg.recallMaxEntries))) {
        if (out.length > 0 && used + entry.length > cfg.recallMaxChars) break;
        out.push(entry);
        used += entry.length;
      }
      return out;
    };

    // Памяти мало — вернуть всё (покрывает «что ты обо мне помнишь», где запрос общий).
    // Именно ВСЁ, без потолка recallMaxEntries: объём и так в пределах recallMaxChars,
    // а потолок брал первые (самые старые) записи файла и молча терял свежие.
    // Флаг `complete` говорит модели, можно ли дальше отвечать по этой выдаче из истории
    // сессии: полная — повторный вызов не нужен; частичная — по другой теме вызвать снова
    // (иначе, однажды вызвав recall про одно, модель отвечала «не знаю» про другое).
    const totalChars = entries.reduce((sum, e) => sum + e.length, 0);
    if (totalChars <= cfg.recallMaxChars) {
      return {
        ok: true,
        complete: true,
        memories: shorten(entries),
        note: 'This is everything saved in long-term memory.',
      };
    }

    // Памяти много — ищем по токенам запроса. Вес токена — его редкость (IDF):
    // log(N / df), где df — сколько записей его содержат. Слово, которое есть почти
    // везде (имя пользователя, «пользователь»), весит около нуля и не забивает выдачу;
    // редкое («бассейн») решает. Запись слабее recallMinScoreRatio от лучшей — шум, мимо.
    // Равные — свежие выше.
    const tokens = [...new Set(queryTokens(query))];
    const lowered = entries.map((e) => e.toLowerCase());
    const weights = tokens.map((tok) => {
      const df = lowered.filter((e) => e.includes(tok)).length;
      return df > 0 ? Math.log(entries.length / df) : 0;
    });
    const scored = lowered.map((lower, index) => {
      const score = tokens.reduce((s, tok, i) => (lower.includes(tok) ? s + weights[i] : s), 0);
      return { entry: entries[index], index, score };
    });
    const best = Math.max(0, ...scored.map((s) => s.score));
    const matched = scored
      .filter((s) => s.score > 0 && s.score >= best * cfg.recallMinScoreRatio)
      .sort((a, b) => b.score - a.score || b.index - a.index);

    if (matched.length === 0) {
      // Совпадений нет — отдаём самые свежие записи (новые сверху), чтобы агент не молчал.
      const recent = [...entries].reverse();
      return {
        ok: true,
        complete: false,
        memories: compact(recent),
        note: `No direct matches; these are only the most recent memories, not everything saved. To search further, call recall again with other keywords (other word forms, or the language the memories are written in). ${PARTIAL_GENERAL_NOTE}`,
      };
    }

    return {
      ok: true,
      complete: false,
      query,
      memories: compact(matched.map((s) => s.entry)),
      note: `Only the memories matching this query, not everything saved. For a different topic, call recall again with a query about it. ${PARTIAL_GENERAL_NOTE}`,
    };
  },
});

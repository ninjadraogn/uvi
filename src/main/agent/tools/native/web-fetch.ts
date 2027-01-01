// ============================================
// NATIVE TOOL — web_fetch
// ============================================
// Загрузить страницу по URL и вернуть её основной текст (читать конкретный результат
// web_search или ссылку от пользователя). Самостоятелен (не ходит через search-
// провайдера). risk `sensitive` (выход в сеть → approval при balanced). Гибрид очистки:
// @mozilla/readability (тело статьи без навигации/баннеров) → если пусто (страница-
// приложение/каталог/JSON) фолбэк на грубый strip тегов → усечение по лимиту (TTS).
// Сеть — Electron net.fetch (мимо CSP renderer); DOM для readability даёт linkedom
// (лёгкий headless-парсер, не jsdom).

import { net } from 'electron';
import { z } from 'zod';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { defineTool } from '../registry';
import { AGENT_CONFIG as CFG } from '../../config';
import { extractTitle, htmlToPlainText, normalizeWhitespace, truncate } from './search/shared';
import { fetchPublicUrlSafe } from '../../../security/url';

// Минимальный порог «статья найдена»: если readability дал меньше — считаем, что он
// промахнулся (не-статья), и падаем на грубый strip всей страницы.
const MIN_ARTICLE_CHARS = 200;

// Притворяемся браузером: многие сайты отдают ботам пустой/урезанный HTML.
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// readability на DOM из linkedom → {title,text}; при промахе/ошибке — грубый strip.
function extractReadable(html: string): { title: string; text: string } {
  try {
    const { document } = parseHTML(html);
    // linkedom-документ структурно подходит readability; типы расходятся — каст.
    const article = new Readability(document as unknown as Document).parse();
    const text = article?.textContent ? normalizeWhitespace(article.textContent) : '';
    if (text.length >= MIN_ARTICLE_CHARS) {
      return { title: normalizeWhitespace(article?.title ?? '') || extractTitle(html), text };
    }
  } catch {
    // не статья / парсер споткнулся — ниже грубый fallback
  }
  return { title: extractTitle(html), text: htmlToPlainText(html) };
}

export const webFetchTool = defineTool({
  name: 'web_fetch',
  description:
    'Fetch a web page by URL and return its main text content. Use to read a page in full — for example a result returned by web_search, or a link the user gives you.',
  inputSchema: z.object({
    url: z.string().url().describe('Absolute http(s) URL of the page to read.'),
  }),
  risk: 'sensitive',
  speakLabel: 'Reading the page',
  voiceNote: true, // внешнее/медленное действие — проговаривание
  execute: async ({ url }, { signal }) => {
    const fetched = await fetchPublicUrlSafe(
      url,
      {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        signal,
      },
      { fetchImpl: net.fetch },
    );
    if (!fetched.ok) return { ok: false, error: `Fetch failed: ${fetched.error}` };

    let html: string;
    try {
      const res = fetched.response;
      if (!res.ok) return { ok: false, error: `Fetch failed: HTTP ${res.status}` };
      // Отсекаем бинарные/нечитаемые типы (pdf/изображения) — текста из них не извлечём.
      const contentType = res.headers.get('content-type') ?? '';
      if (contentType && !/text\/html|text\/plain|xml/i.test(contentType)) {
        return { ok: false, error: `Unsupported content type: ${contentType}` };
      }
      html = await res.text();
    } catch (e) {
      return { ok: false, error: `Fetch failed: ${e instanceof Error ? e.message : String(e)}` };
    }

    const { title, text } = extractReadable(html);
    if (!text) {
      return {
        ok: true,
        url: fetched.finalUrl,
        title,
        content: '',
        note: 'No readable text found on the page.',
      };
    }
    return { ok: true, url: fetched.finalUrl, title, content: truncate(text, CFG.tools.web.pageChars) };
  },
});

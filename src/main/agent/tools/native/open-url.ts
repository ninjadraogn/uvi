// ============================================
// NATIVE TOOL — open_url
// ============================================
// Открываем только HTTP(S)-адреса в системном браузере через shell.openExternal.
// При политике balanced для этого достаточно уровня safe.

import { shell } from 'electron';
import { z } from 'zod';
import { defineTool } from '../registry';
import { validateExternalUrl } from '../../../security/url';

export const openUrlTool = defineTool({
  name: 'open_url',
  description:
    "Open a URL in the user's default web browser. Use when the user asks to open a website or link.",
  inputSchema: z.object({
    url: z.string().url().describe('Absolute URL to open, including the https:// scheme.'),
  }),
  risk: 'sensitive',
  speakLabel: 'Opening the link',
  execute: async ({ url }) => {
    const check = validateExternalUrl(url);
    if (!check.ok) {
      return { ok: false, error: check.error };
    }
    await shell.openExternal(check.url);
    return { ok: true, opened: check.url };
  },
});

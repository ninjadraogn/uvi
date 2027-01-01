// ============================================
// NATIVE TOOL — open_path
// ============================================
// Открыть файл/папку в приложении по умолчанию ОС: документ — в его редакторе,
// картинку — в просмотрщике, папку — в файловом менеджере. `shell.openPath` —
// кроссплатформенно, без OS-веток. Ограничен БЕЛЫМ СПИСКОМ директорий
// (`resolveWithinRoots`, как файловые инструменты) — сужает радиус
// prompt-injection: открыть можно только то, что лежит в разрешённых папках.
//
// risk `sensitive`: открытие меняет состояние системы
// (запускает приложение/может выполнить файл), но в пределах уже разрешённых папок.
// При `balanced` — окно подтверждения, «Allow always» делает бесшовным. Пара к
// show_in_folder (тот лишь подсвечивает в проводнике, ничего не открывая).
// Замечание: открытие ИСПОЛНЯЕМОГО файла из разрешённой папки его запустит — если
// захотим строже, поднять risk до `dangerous` (тривиально, поле `risk`).

import { shell } from 'electron';
import { z } from 'zod';
import { defineTool } from '../registry';
import { resolveWithinRoots } from '../../fs-access';
import { checkOpenPathAllowed } from '../../../security/app-launch';

export const openPathTool = defineTool({
  name: 'open_path',
  description:
    'Open a file or folder with the default application: a document in its editor, an image in the image viewer, or a folder in the file manager. The path must be inside an allowed folder. To only reveal where a file is without opening it, use show_in_folder instead.',
  inputSchema: z.object({
    path: z
      .string()
      .min(1)
      .describe('Absolute path of the file or folder to open. Must be inside an allowed folder.'),
  }),
  risk: 'sensitive',
  speakLabel: 'Opening it',
  execute: async ({ path: input }) => {
    const r = await resolveWithinRoots(input);
    if (!r.ok) return { ok: false, error: r.error };
    const extCheck = checkOpenPathAllowed(r.real);
    if (!extCheck.ok) return { ok: false, error: extCheck.error };
    // shell.openPath: пустая строка = успех, непустая = текст ошибки ОС.
    const err = await shell.openPath(r.real);
    if (err) return { ok: false, error: err };
    return { ok: true, opened: r.real };
  },
});

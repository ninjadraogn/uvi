// ============================================
// NATIVE TOOL — update_user
// ============================================
// Обновление профиля пользователя USER.md руками агента (основной потребитель —
// скилл first-meeting, но тул общий: «называй меня теперь X» работает и без него).
// Отличие от remember: MEMORY.md в промпт НЕ попадает (только по recall), а профиль
// ВСЕГДА в системном промпте — сюда идёт ядро знаний о пользователе (имя, обращение,
// интересы, ожидания), которое должно влиять на каждый ответ.
//
// Форма — ПОЛНЫЙ новый текст документа, не append: модель видит текущий USER.md в
// своём системном промпте, поэтому может корректно смержить старое с новым и
// заменить шаблонные заглушки «(Your name…)» (append оставлял бы их мусором).
// Дисциплину «всегда передавай полный документ» держит description.
//
// После записи системный промпт пересобирается refreshContext'ом оркестратора —
// через хук ниже, а не прямым импортом (ipc/agent.ts → orchestrator → native/index →
// update-user — был бы цикл). Обновление подхватится со следующего хода: текущий ход
// извлёк system-строку при старте (splitSystem в loop.ts) — это не конфликт, а
// штатное отложенное применение (так же работает Save на Character-странице).
//
// Риск — safe: запись в НАШ workspace-файл, который пользователь видит и правит на
// Character → Me (тот же уровень доверия, что remember → MEMORY.md); окно
// подтверждения ломало бы естественный флоу знакомства.
//
// Ограничения на изменение заполненного профиля заданы в описании инструмента.
// Модель должна менять профиль только в трёх случаях
// (шаблонный профиль при знакомстве / явная просьба / явная поправка «зови меня X»)
// + запрет переписывать/сокращать/реорганизовывать написанное пользователем.
// Граница с remember: сюда — ядро профиля; прочие факты — в MEMORY.md.

import { z } from 'zod';
import { defineTool } from '../registry';
import { writeDoc } from '../../../context';

/** Кап размера профиля (символы) — предохранитель от «убежавшей» генерации. */
const USER_DOC_MAX_CHARS = 20000;

// Хук пересборки системного промпта. Выставляет оркестратор при создании
// (setUserProfileRefresher) — см. комментарий выше про цикл импортов.
let refreshContext: (() => Promise<void>) | null = null;

/** Подключить пересборку промпта после записи профиля (зовёт оркестратор). */
export function setUserProfileRefresher(fn: () => Promise<void>): void {
  refreshContext = fn;
}

export const updateUserTool = defineTool({
  name: 'update_user',
  description:
    'Update the user profile document (USER.md — shown in your system prompt as "About the user"). ' +
    'Call it ONLY in three cases: the profile still contains unfilled template placeholders and you are ' +
    'getting to know the user; the user explicitly asks you to update their profile; or the user explicitly ' +
    'corrects a profile fact (e.g. "call me X from now on"). The profile belongs to the user: NEVER rewrite, ' +
    'trim or reorganize what they wrote there themselves — only fill in placeholders, append new facts or ' +
    'apply exactly the correction they asked for; when in doubt, ask the user first. ' +
    'Pass the COMPLETE new text of the document, based on the current version in your system prompt. ' +
    'Never quote the document text back to the user — after saving, confirm in one short sentence. ' +
    'For other durable facts (projects, plans, events) use remember instead.',
  inputSchema: z.object({
    content: z
      .string()
      .min(1)
      .describe('The complete new text of the user profile document (Markdown).'),
  }),
  risk: 'sensitive',
  speakLabel: 'Updating your profile',
  execute: async ({ content }) => {
    const text = content.trim();
    if (!text) return { ok: false, error: 'Nothing to save (empty content).' };
    if (text.length > USER_DOC_MAX_CHARS) {
      return {
        ok: false,
        error: `The profile is too long (max ${USER_DOC_MAX_CHARS} characters).`,
      };
    }
    await writeDoc('user', text + '\n');
    // Пересобрать messages[0] — новый профиль виден со следующего хода.
    await refreshContext?.();
    // Напоминаем при возврате результата, чтобы модель не зачитывала весь профиль.
    return {
      ok: true,
      saved: true,
      note: 'Profile saved. Confirm to the user in ONE short sentence — do NOT read or quote the document text back to them.',
    };
  },
});

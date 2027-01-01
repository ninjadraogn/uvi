// ============================================
// NATIVE TOOLS — get_time / set_reminder / schedule_task / list_scheduled
// ============================================
// Время и планировщик отложенных задач голосового компаньона.
//  - `get_time` — текущие дата/время/таймзона (агент использует их, чтобы посчитать
//    абсолютное время задачи).
//  - `set_reminder` — простой кейс «просто напомни» (одиночная задача-проговаривание,
//    без дополнительных действий).
//  - `schedule_task` — задача с ДЕЙСТВИЯМИ (instructions) и/или РЕГУЛЯРНОСТЬЮ.
//  - `list_scheduled` — просмотр планировщика: задачи из других сессий и со
//    страницы Scheduler модель иначе не видит. Список общий для всех профилей, как и сам
//    планировщик. С voice_note («сейчас гляну») — фраза закрывает паузу второго запроса к
//    LLM, хотя сам тул мгновенный.
// Все четыре `risk: safe` — узнать время, поставить или посмотреть задачи не sensitive (нет
// сети/ФС/exec); само ВЫПОЛНЕНИЕ задачи при срабатывании идёт через обычный агентский цикл,
// где каждый реальный инструмент проходит свой approval. Хранение/таймеры — в
// `src/main/scheduler`.

import { z } from 'zod';
import { defineTool } from '../registry';
import {
  addTask,
  buildRecurringSchedule,
  listTasks,
  type Task,
  type TaskSchedule,
} from '../../../scheduler';

// Локальное «YYYY-MM-DDTHH:mm:ss» (без таймзоны) — формат, в котором агент задаёт
// dueAt. new Date(этой строки) парсится как ЛОКАЛЬНОЕ время.
function localDateTime(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

// Горизонт планирования одиночных задач: дальше года не ставим. Ловит и абсурдные
// delaySeconds (напр. MAX_SAFE_INTEGER, который модель иногда генерит) — даём внятную
// ошибку вместо нефинитного/гигантского таймера.
const MAX_HORIZON_MS = 366 * 24 * 60 * 60 * 1000;

// Человеко-читаемое подтверждение момента (для модели/пользователя).
function humanTime(ms: number): string {
  return new Date(ms).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

// Полная читаемая форма текущего момента (get_time.human и list_scheduled.now).
function humanNow(d: Date): string {
  return d.toLocaleString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

// Время суток «8:00 PM».
function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

// Момент относительно «сейчас»: «in 2 h 15 min» / «3 days ago». До двух суток — часы и
// минуты (вопросы «что сегодня вечером»), дальше — дни.
function relativeTime(ms: number, now: number): string {
  const diff = ms - now;
  const totalMin = Math.round(Math.abs(diff) / 60_000);
  if (totalMin < 1) return diff >= 0 ? 'now' : 'just now';
  let span: string;
  if (totalMin < 60) {
    span = `${totalMin} min`;
  } else if (totalMin < 48 * 60) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    span = m ? `${h} h ${m} min` : `${h} h`;
  } else {
    span = `${Math.round(totalMin / (24 * 60))} days`;
  }
  return diff >= 0 ? `in ${span}` : `${span} ago`;
}

// Регулярное расписание словами («every 3 days at 8:00 PM»): фазу читаем из anchor — то
// же, что describeSchedule карточки страницы Scheduler (TaskCard), только по-английски.
function describeRecurring(s: Extract<TaskSchedule, { type: 'recurring' }>): string {
  const n = s.interval;
  const every = n > 1 ? `every ${n} ${s.unit}s` : `every ${s.unit}`;
  const anchor = new Date(s.anchor);
  const time = clockTime(s.anchor);
  switch (s.unit) {
    case 'minute':
      // interval > 1 — сетка выровнена по времени старта, interval = 1 — старт несущественен.
      return n > 1 ? `${every} starting from ${time}` : every;
    case 'hour':
      return n > 1
        ? `${every} starting from ${time}`
        : `every hour at :${String(anchor.getMinutes()).padStart(2, '0')}`;
    case 'day':
      return `${every} at ${time}`;
    case 'week': {
      const weekday = anchor.toLocaleDateString('en-US', { weekday: 'long' });
      return n > 1 ? `${every} on ${weekday} at ${time}` : `every ${weekday} at ${time}`;
    }
    case 'month':
      return `${every} on day ${anchor.getDate()} at ${time}`;
  }
}

// Разрешить одиночный момент терпимо: приоритет — абсолютный dueAt; иначе относительный
// delaySeconds. НЕ требуем «ровно одно из двух» (модель часто шлёт оба и зацикливается
// на ошибке валидации). Возвращает epoch ms или текст ошибки.
function resolveOnceDue(
  delaySeconds: number | undefined,
  dueAt: string | undefined,
): number | { error: string } {
  const now = Date.now();
  let due: number | null = null;
  const rawDueAt = typeof dueAt === 'string' ? dueAt.trim() : '';
  if (rawDueAt) {
    const parsed = new Date(rawDueAt);
    if (!Number.isNaN(parsed.getTime())) due = parsed.getTime();
  }
  if (due === null && typeof delaySeconds === 'number' && delaySeconds > 0) {
    due = now + Math.round(delaySeconds * 1000);
  }
  if (due === null) {
    return {
      error:
        'Specify when: pass dueAt as a local date-time "YYYY-MM-DDTHH:mm" (call get_time first), or delaySeconds for a relative delay.',
    };
  }
  if (!Number.isFinite(due) || due <= now) {
    return { error: 'That time is in the past — pick a future time.' };
  }
  if (due > now + MAX_HORIZON_MS) {
    return { error: 'That is too far in the future (more than a year ahead). Pick a closer time.' };
  }
  return due;
}

export const getTimeTool = defineTool({
  name: 'get_time',
  description:
    'Get the current local date, time, weekday and timezone. Call this before scheduling something for a specific clock time (e.g. "at 6pm", "tomorrow morning") so you can compute the absolute dueAt correctly.',
  inputSchema: z.object({}),
  risk: 'safe',
  speakLabel: 'Checking the time',
  execute: async () => {
    const now = new Date();
    let timezone = 'local';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
    } catch {
      // окружение без полного Intl — отдаём «local»
    }
    return {
      ok: true,
      localDateTime: localDateTime(now),
      weekday: now.toLocaleDateString('en-US', { weekday: 'long' }),
      timezone,
      human: humanNow(now),
      epochMs: now.getTime(),
    };
  },
});

export const setReminderTool = defineTool({
  name: 'set_reminder',
  description:
    'Set a one-time reminder that you will deliver to the user out loud when the time comes. Use this for simple "remind me…" requests with NO action to perform — only something to say. Give the time as dueAt (an absolute local date-time, for clock times like "at 8am tomorrow") OR delaySeconds (a relative delay, for "in 20 minutes"). For dueAt call get_time FIRST to anchor today\'s date. One field is enough; if you pass both, dueAt is used. Call this ONCE and confirm the result — do not call it again for the same reminder. For tasks that require you to DO something, or that should repeat on a schedule, use schedule_task instead. Persists across restarts.',
  inputSchema: z.object({
    text: z
      .string()
      .min(1)
      .describe(
        'What to remind the user about, in their own words (kept as-is and interpreted at delivery time).',
      ),
    delaySeconds: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Relative delay in seconds from now, e.g. 1200 for "in 20 minutes". Use this OR dueAt.',
      ),
    dueAt: z
      .string()
      .optional()
      .describe(
        'Absolute local date-time "YYYY-MM-DDTHH:mm" to fire at, e.g. "2026-06-22T08:00". Preferred for specific clock times; call get_time first. Use this OR delaySeconds.',
      ),
  }),
  risk: 'safe',
  speakLabel: 'Setting a reminder',
  execute: async ({ text, delaySeconds, dueAt }) => {
    const due = resolveOnceDue(delaySeconds, dueAt);
    if (typeof due !== 'number') return { ok: false, error: due.error };
    const task = addTask({ title: text.trim(), schedule: { type: 'once', dueAt: due } });
    return { ok: true, id: task.id, text: task.title, dueAt: humanTime(task.nextRunAt) };
  },
});

export const scheduleTaskTool = defineTool({
  name: 'schedule_task',
  description:
    'Schedule a deferred task that you will carry out yourself when the time comes — either once or on a recurring schedule. Use this (not set_reminder) when the user wants you to DO something later (e.g. "tonight search the news and save a note"), or to repeat on a schedule (e.g. "every morning", "every hour", "every 5 minutes"). title is a short human-readable label (safe to say aloud). instructions is what you should actually do when it fires — write it as a clear directive to yourself (omit it for a plain recurring reminder where you only need to say the title). For repeat="once" give the time as dueAt (absolute local "YYYY-MM-DDTHH:mm", call get_time first) or delaySeconds. For recurring, set atHour/atMinute (and weekday for weekly, dayOfMonth for monthly); for other cadences like "every 3 days" or "every 5 minutes" set interval (e.g. repeat="daily", interval=3; repeat="minutely", interval=5). Call this ONCE per task and confirm it. Persists across restarts. Note: if the app is off when a one-time task is due, it will NOT run automatically — you will just tell the user it was missed.',
  inputSchema: z.object({
    title: z
      .string()
      .min(1)
      .describe('Short human-readable label for the task, safe to say aloud (e.g. "News digest").'),
    instructions: z
      .string()
      .optional()
      .describe(
        'What to actually do when the task fires, as a directive to yourself (e.g. "search the web for today\'s top news, summarize it, and write the summary to a note"). Omit for a plain recurring reminder where you only need to say the title.',
      ),
    repeat: z
      .enum(['once', 'minutely', 'hourly', 'daily', 'weekly', 'monthly'])
      .describe('How often the task runs. "once" for a single time; the others repeat.'),
    interval: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Recurring only: repeat every N periods of the chosen unit. Defaults to 1. Use it for "every 3 days" (repeat="daily", interval=3), "every 5 minutes" (repeat="minutely", interval=5), etc.',
      ),
    // --- once ---
    delaySeconds: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('repeat="once" only: relative delay in seconds from now. Use this OR dueAt.'),
    dueAt: z
      .string()
      .optional()
      .describe(
        'repeat="once" only: absolute local date-time "YYYY-MM-DDTHH:mm". Call get_time first. Use this OR delaySeconds.',
      ),
    // --- recurring anchors ---
    atHour: z
      .number()
      .int()
      .min(0)
      .max(23)
      .optional()
      .describe(
        'Recurring hour of day 0–23. For daily/weekly/monthly it is the time of day (defaults to 9). For hourly/minutely it is OPTIONAL — the start hour the cycle aligns to (e.g. "every 3 hours starting at 9am"); omit it for a plain "every N hours"/"every N minutes".',
      ),
    atMinute: z
      .number()
      .int()
      .min(0)
      .max(59)
      .optional()
      .describe(
        'Recurring: minute 0–59. Defaults to 0. For minutely it only matters together with atHour (the start time the cycle aligns to).',
      ),
    weekday: z
      .number()
      .int()
      .min(0)
      .max(6)
      .optional()
      .describe('Recurring weekly: day of week, 0=Sunday … 6=Saturday. Defaults to Monday (1).'),
    dayOfMonth: z
      .number()
      .int()
      .min(1)
      .max(31)
      .optional()
      .describe(
        'Recurring monthly: day of month 1–31 (clamped to the month length). Defaults to 1.',
      ),
  }),
  risk: 'dangerous',
  speakLabel: 'Scheduling a task',
  execute: async ({
    title,
    instructions,
    repeat,
    interval,
    delaySeconds,
    dueAt,
    atHour,
    atMinute,
    weekday,
    dayOfMonth,
  }) => {
    let schedule: TaskSchedule;
    if (repeat === 'once') {
      const due = resolveOnceDue(delaySeconds, dueAt);
      if (typeof due !== 'number') return { ok: false, error: due.error };
      schedule = { type: 'once', dueAt: due };
    } else {
      const unit = (
        {
          minutely: 'minute',
          hourly: 'hour',
          daily: 'day',
          weekly: 'week',
          monthly: 'month',
        } as const
      )[repeat];
      // Фазовые поля → anchor + interval (внутренний формат). buildRecurringSchedule
      // вычислит первое срабатывание от «сейчас» и зафиксирует шаг.
      schedule = buildRecurringSchedule({
        unit,
        interval: interval ?? 1,
        minute: atMinute ?? 0,
        // day/week/month — время суток обязательно (default 9). minute/hour — atHour
        // опционален (время старта/фаза); без него minute → anchor = «сейчас»,
        // hour → anchor = ближайшая :minute.
        ...(unit === 'minute' || unit === 'hour'
          ? atHour !== undefined
            ? { hour: atHour }
            : {}
          : { hour: atHour ?? 9 }),
        ...(unit === 'week' ? { weekday: weekday ?? 1 } : {}),
        ...(unit === 'month' ? { day: dayOfMonth ?? 1 } : {}),
      });
    }

    const task = addTask({ title: title.trim(), instructions, schedule });
    return {
      ok: true,
      id: task.id,
      title: task.title,
      repeat,
      ...(repeat !== 'once' && (interval ?? 1) > 1 ? { interval } : {}),
      // Подтверждение ближайшего срабатывания (локальная читаемая форма).
      nextRun: humanTime(task.nextRunAt),
    };
  },
});

// Кап на число задач в ответе list_scheduled: выполненные одиночные задачи из хранилища не
// удаляются, «прошедших» со временем становится много.
const LIST_CAP = 20;

// Пометка в результате, когда среди показанных есть задачи с инструкциями. Без неё flash-lite на
// «что делает задача с дайджестом?» искала инструкции тулом по файлам и додумывала детали
// даже при пояснении в описании инструмента.
const INSTRUCTIONS_NOTE =
  'hasInstructions: true — when the task fires, you carry out its instructions. Their text is not shown here: if the user asks what such a task does, go only by its title, do not make up details, and say the full instructions are on the Scheduler page.';

// Предстоящая: регулярная (всегда) или одиночная, ещё не доставленная.
function isUpcoming(t: Task): boolean {
  return t.schedule.type === 'recurring' || !t.delivered;
}

// Задача для модели. when — следующий запуск регулярной / момент одиночной (для
// прошедших — когда должна была сработать), relative — то же относительно «сейчас».
// Текст instructions не отдаём, только флаг: сводка пропущенных тоже не передаёт его в LLM.
function describeTask(t: Task, now: number): Record<string, unknown> {
  const common = {
    title: t.title,
    hasInstructions: Boolean(t.instructions),
    when: humanTime(t.nextRunAt),
    relative: relativeTime(t.nextRunAt, now),
  };
  if (t.schedule.type === 'recurring') {
    return {
      ...common,
      type: 'recurring',
      repeats: describeRecurring(t.schedule),
      ...(t.lastRunAt ? { lastRun: humanTime(t.lastRunAt) } : {}),
    };
  }
  // due now — срок наступил, но ещё не доставлена: агент был занят в момент срабатывания
  // (повтор через 20 с) или сводка пропущенных после запуска приложения ещё не прозвучала.
  const status = t.delivered
    ? t.missed
      ? 'missed'
      : 'done'
    : t.nextRunAt > now
      ? 'scheduled'
      : 'due now';
  return { ...common, type: 'one-time', status };
}

export const listScheduledTool = defineTool({
  name: 'list_scheduled',
  description:
    // Условия вызова и область видимости описывает сегмент промпта
    // list_scheduled (agent/config.ts), значения include — его describe, смысл hasInstructions —
    // INSTRUCTIONS_NOTE в результате (рядом с моментом ответа и без цены в каждом запросе).
    // Пример про дайджест не убирать: без него flash-lite на «когда следующий дайджест новостей
    // SpaceX?» в чистой сессии шла в web_search.
    'List the reminders and tasks in this app\'s Scheduler (not calendars or to-do apps), including ones set in other conversations or by the user. Call it when the user asks what is planned or coming up ("what do I have tonight?", "any reminders?", "when is the next news digest?"). Read-only.',
  inputSchema: z.object({
    include: z
      .enum(['upcoming', 'past', 'all'])
      .optional()
      .describe('"upcoming" (default), "past" (done or missed one-time tasks) or "all".'),
  }),
  risk: 'safe',
  speakLabel: 'Checking the schedule',
  voiceNote: true,
  execute: async ({ include }) => {
    const nowDate = new Date();
    const now = nowDate.getTime();
    const all = listTasks();
    const upcoming = all.filter(isUpcoming).sort((a, b) => a.nextRunAt - b.nextRunAt);
    const past = all.filter((t) => !isUpcoming(t)).sort((a, b) => b.nextRunAt - a.nextRunAt);
    const mode = include ?? 'upcoming';
    const selected = mode === 'past' ? past : mode === 'all' ? [...upcoming, ...past] : upcoming;
    const shown = selected.slice(0, LIST_CAP);

    const notes: string[] = [];
    if (selected.length === 0) {
      notes.push(
        mode === 'past'
          ? 'No past one-time tasks in the Scheduler.'
          : mode === 'all'
            ? 'The Scheduler is empty.'
            : 'Nothing upcoming in the Scheduler.',
      );
    } else if (selected.length > shown.length) {
      notes.push(
        `Showing ${shown.length} of ${selected.length}; the rest are on the Scheduler page.`,
      );
    }
    if (shown.some((t) => t.instructions)) notes.push(INSTRUCTIONS_NOTE);

    return {
      ok: true,
      now: humanNow(nowDate),
      tasks: shown.map((t) => describeTask(t, now)),
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
  },
});

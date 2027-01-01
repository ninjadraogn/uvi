// ============================================
// AGENT ORCHESTRATOR — «мозг» в main
// ============================================
// Оркестратор хранит контекст диалога в messages, управляет ходом и его
// отменой. Голос проходит через STT, введённый текст сразу поступает в LLM.
// Для озвучки TextChunker делит ответ на фразы, TtsSession синтезирует их
// с опережением. При сжатии контекста историю в файле сохраняем целиком.
//
// Окно Home получает звук через audioChunk. После speechEnd оркестратор
// ждёт подтверждения playbackDone либо истечения таймаута. Для текстового
// ответа ожидания нет. Привязка событий TurnEvent к IPC — в ipc/agent.ts.

import {
  runAgentTurn,
  runAgentTurnBlocking,
  summarizeConversation,
  toTurnRecords,
  reconstructModelMessages,
  type AgentTurnHandlers,
  type AgentTurnResult,
  type TurnRecord,
  type PersistedMessage,
} from './loop';
import {
  estimateContextTokens,
  consumeCompactionRequest,
  COMPACTION_SUGGESTION_NOTE,
} from './compaction';
import { randomUUID } from 'node:crypto';
import type { AvatarInteraction } from '../../preload/avatar-interaction';
import { interactionFact, reactionInstruction, shortReaction } from './interaction';
import {
  buildToolSet,
  getTool,
  resolveAvailableTools,
  VOICE_NOTE_PARAM,
  type ApproveFn,
  type ToolRisk,
} from './tools/registry';
import { builtinToolNames, registerNativeTools } from './tools/native';
import { builtinToolsUserFilter } from './builtin-tools';
import { setUserProfileRefresher } from './tools/native/update-user';
import { evaluateApproval, addToAllowlist, logToolAction } from './approval';
import { synthesizeSpeech, createTtsSession, type TTSResult } from '../ai/tts';
import { transcribe } from '../ai/stt';
import { cancelSttPrefetch, consumeSttPrefetch } from './stt-prefetch';
import { warmupProviderConnections } from '../ai/warmup';
import { ProviderDisabledError, ProviderNotConfiguredError } from '../ai/provider';
import { getActiveProvider, getModuleAvailability } from '../modules';
import type { ModuleAvailability, ModuleId } from '../modules/types';
import { identifyUtteranceSpeaker, isSpeakerIdEnabled, UNKNOWN_SPEAKER_LABEL } from '../speakers';
import { applyWakeWordGate, readWakeWordSettings } from './wake-word';
import { takePendingAttachments, processChatAttachments } from './attachments';
import { readAllDocs, readDoc } from '../context';
import { closeApprovalWindow } from '../ipc/approval';
import { DEFAULT_USER_MD } from '../context/templates';
import { listEnabledSkillsForPrompt, setSkillEnabled } from '../skills';
import { store } from '../store';
import { readSessionContext, appendMessage } from '../sessions';
import type { ScheduledDelivery } from '../scheduler';
import {
  AGENT_CONFIG as CFG,
  buildSystemPrompt,
  promptSegmentToolNames,
  type LlmCapabilities,
} from './config';
import type { ModelMessage, ToolSet } from 'ai';
import { TextChunker } from './text-chunker';
import { sanitizeForTTS } from './tts-sanitize';
import {
  GestureTagFilter,
  TurnGesture,
  stripGestureTags,
  stripGestureTagsInResponse,
} from './gesture-tags';

/** Фаза хода. Renderer домешивает локальный micState (standby/ready/mic-error). */
export type TurnPhase = 'idle' | 'transcribing' | 'thinking' | 'speaking';

/** Источник реплики — пробрасывается в persist сессии. */
export type MessageVia = 'text' | 'voice' | 'interaction';

/** Источник захвата голосовой реплики (тегируется renderer'ом per-utterance). */
export type UtteranceSource = 'always' | 'ptt' | 'oneshot';

/**
 * Метаданные реплики `agent:utterance` — расширяемый payload per-utterance
 * сигналов (объект, а не позиционный аргумент: будущие поля не ломают контракт).
 * Wake-word гейтит только `source: 'always'`; отсутствие тега = «явный жест».
 */
export interface UtteranceMeta {
  source: UtteranceSource;
  /**
   * id спекулятивного STT-запроса этого сегмента: renderer уже
   * отправил звук в STT на паузе внутри сегмента — забираем готовый/летящий
   * транскрипт из stt-prefetch вместо нового вызова.
   */
  prefetchId?: string;
}

/** Один синтезированный чанк для воспроизведения в renderer (wav — Groq). */
export interface AudioChunkPayload {
  interactionStartedAt?: number;
  data: Uint8Array;
  format: 'pcm' | 'mp3' | 'wav';
  sampleRate?: number;
  turnId: number;
  index: number;
  analyze?: boolean;
}

/** Статус вызова инструмента для чипа в UI. */
export type ToolCallStatus = 'running' | 'done' | 'error';

/** Решение пользователя по запросу подтверждения (renderer → main). */
export type ToolApprovalDecision = 'allow' | 'allow-always' | 'deny';

/**
 * Вид ошибки пайплайна: 'not-configured' — у модуля нет активного
 * провайдера (модалка ведёт в Modules); 'disabled' — модуль выключен свитчером
 * (в модалке можно включить модуль). 'provider' — сетевая/
 * провайдерская ошибка (модалка показывает тело ошибки как есть).
 */
export type PipelineErrorKind = 'not-configured' | 'disabled' | 'provider';

/** События одного хода (main → renderer). Эмитятся одним каналом `agent:event`. */
export type TurnEvent =
  | { type: 'status'; phase: TurnPhase; turnId: number; reacting?: boolean }
  // В ControlBar статус зависит от LLM. Готовность STT и TTS проверяют
  // отдельно при включении микрофона и озвучки.
  | { type: 'providers'; llm: ModuleAvailability; stt: ModuleAvailability; tts: ModuleAvailability }
  | { type: 'transcript'; text: string }
  // persisted: реплика УЖЕ записана в сессию main'ом (watcher-ход) — renderer-sink
  // показывает её в чате, но НЕ пишет в файл (один писатель на ход, без двойной записи).
  | {
      type: 'userMessage';
      text: string;
      via: MessageVia;
      source?: string;
      persisted?: boolean;
      interaction?: AvatarInteraction;
    }
  | { type: 'textDelta'; piece: string }
  // Черновик стрима устарел: вход в блокирующий фолбэк — ответ генерируется
  // заново с нуля, уже отправленные дельты первой попытки renderer должен выбросить.
  | { type: 'textReset' }
  | { type: 'toolCall'; id: string; name: string; label: string; status: ToolCallStatus }
  | { type: 'toolApproval'; id: string; name: string; label: string; args: unknown; risk: ToolRisk }
  | { type: 'assistantTurn'; records: TurnRecord[]; persisted?: boolean }
  | { type: 'compacted'; summary: string; replaces: number; model: string }
  | { type: 'audioChunk'; chunk: AudioChunkPayload }
  | { type: 'speechEnd'; turnId: number }
  | { type: 'speechCancel'; turnId: number }
  // Сброс сессии по системной команде из мессенджер-канала (/new): renderer нулит
  // currentSessionId → следующее сообщение лениво создаёт свежую сессию (main контекст уже сброшен).
  | { type: 'sessionReset' }
  // Зеркало id сессии: main завёл сессию для watcher-хода (или отдаёт своё зеркало в
  // снапшоте на attach) — renderer «усыновляет» её в currentSessionId, чтобы последующие локальные
  // реплики шли в тот же разговор. null renderer игнорирует.
  | { type: 'sessionId'; id: string | null }
  // Mute изменился НА СТОРОНЕ main (авто-снятие при появлении
  // активного TTS) — renderer обновляет свои поверхности без эха-персиста.
  | { type: 'muted'; muted: boolean }
  // Ошибка пайплайна: module — стадия каскада STT→LLM→TTS, kind — «не
  // настроен» против сетевой/провайдерской, message — тело ошибки (без трейса).
  // Renderer показывает глобальную модалку (PipelineErrorModal).
  | { type: 'error'; module: ModuleId; kind: PipelineErrorKind; message: string };

export type EmitFn = (event: TurnEvent) => void;

// Бэкстоп против вечной блокировки busy, если renderer не прислал playbackDone
// (краш/закрытие окна посреди речи). Длинная речь для 150-токенных ответов
// маловероятна; по таймауту просто разблокируемся с предупреждением.
const PLAYBACK_ACK_TIMEOUT_MS = 120_000;

// Системные команды из внешних каналов обрабатываем до вызова LLM.
// Сравниваем весь текст без учёта регистра. Команда /new сбрасывает сессию.
const SYSTEM_COMMANDS: Record<string, 'new'> = { '/new': 'new' };
function systemCommandOf(text: string): 'new' | null {
  return SYSTEM_COMMANDS[text.trim().toLowerCase()] ?? null;
}

// ------------------------------------------------------------------
// Срез мимикрии под метки говорящих: слабые LLM
// копируют паттерн «[Имя]: …» из user-реплик и начинают СВОЙ ответ с "[Unknown voice]:"
// или "[Имя]:" — TTS проговаривает мусор, а попав в историю, паттерн самоподкрепляется
// (модель видит свой прошлый ответ с префиксом и повторяет форму). Вырезаем ведущий
// бракет-префикс ответа ассистента (только В НАЧАЛЕ, один раз) из всех стоков: стрим в
// UI, озвучка, контекст/персист. Промпт это тоже запрещает — код здесь страховка.
const LEADING_SPEAKER_LABEL = /^\s*\[[^\]\n]{1,60}\]:\s*/;

function stripLeadingSpeakerLabel(text: string): string {
  return text.replace(LEADING_SPEAKER_LABEL, '');
}

// Срез в транскрипте хода: первый assistant-месседж (строка или text-часть).
function stripLeadingLabelInResponse(messages: ModelMessage[]): void {
  const first = messages.find((m) => m.role === 'assistant');
  if (!first) return;
  if (typeof first.content === 'string') {
    first.content = stripLeadingSpeakerLabel(first.content);
    return;
  }
  for (const part of first.content) {
    if (part.type === 'text') {
      part.text = stripLeadingSpeakerLabel(part.text);
      break;
    }
  }
}

/**
 * Стриминговый вариант stripLeadingSpeakerLabel: префикс может прийти разрезанным
 * границами дельт — копим голову стрима, пока она остаётся ВОЗМОЖНЫМ началом метки,
 * затем либо вырезаем сложившуюся метку, либо отдаём голову как есть и дальше
 * работаем прозрачно. flush() — конец стрима (недосказанная голова уходит наружу).
 */
class LeadingLabelFilter {
  private head = '';
  private resolved = false;

  feed(delta: string): string {
    if (this.resolved) return delta;
    this.head += delta;
    const m = this.head.match(LEADING_SPEAKER_LABEL);
    if (m) {
      this.resolved = true;
      const rest = this.head.slice(m[0].length);
      this.head = '';
      return rest;
    }
    // Голова всё ещё может оказаться началом метки (пробелы + '[' + до 60 не-']')?
    if (/^\s*(\[[^\]\n]{0,60})?$/.test(this.head)) return '';
    this.resolved = true;
    const out = this.head;
    this.head = '';
    return out;
  }

  flush(): string {
    const out = this.head;
    this.head = '';
    this.resolved = true;
    return out;
  }
}

/** Maximum time an unattended approval prompt may wait before auto-denying (60s). */
const APPROVAL_TIMEOUT_MS = 60_000;

/** Simple line diff preview for USER.md approval dialog. */
function computeLineDiff(before: string, after: string): string {
  const prevLines = before.replace(/\r\n/g, '\n').split('\n');
  const nextLines = after.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  const max = Math.max(prevLines.length, nextLines.length);
  for (let i = 0; i < max; i++) {
    const a = prevLines[i];
    const b = nextLines[i];
    if (a === b) continue;
    if (a !== undefined) out.push(`- ${a}`);
    if (b !== undefined) out.push(`+ ${b}`);
  }
  return out.length > 0 ? out.join('\n') : '(no changes)';
}
// text-частей. Используется turnContext'ом, когда активная LLM не мультимодальна — текстовый
// фолбэк ("[photo]"+caption в raw-обёртке) в text-части уже есть, смысл сообщения не теряется.
function stripImageParts(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((m) => {
    if (m.role !== 'user' || !Array.isArray(m.content)) return m;
    const text = m.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    return { role: 'user', content: text };
  });
}

export class Orchestrator {
  private readonly emit: EmitFn;
  // Контекст хранится в формате AI SDK (ModelMessage) — так tool-call/tool-result
  // живут в истории и модель помнит свои действия на следующих ходах. system —
  // первым элементом (пересобирается из AGENTS.md/USER.md).
  private messages: ModelMessage[];

  private isProcessing = false;
  private interactionId?: number;
  private interactionPrompt = '';
  private loadingSessions = 0;
  // Mute восстанавливается из store самим main: глобальный тогл
  // персистится, и ходы из внешних каналов (watcher/API) не должны зависеть от
  // того, успел ли renderer прислать agent:setMuted после старта. Дефолт при
  // отсутствии ключа — ПРОИЗВОДНЫЙ: нет активного TTS ⇒ muted
  // (первый запуск без TTS молчит текстом, без модалок «TTS not configured» на
  // каждый ход); появление активного TTS снимает mute (autoUnmuteOnTtsActivated).
  // Та же формула — в settings:getMuted (ipc/settings.ts).
  private muted = store.get('muted') ?? getActiveProvider('tts') === null;
  private suspended = false;
  // Доступность модулей — тристейт: active / disabled (выключен
  // свитчером) / not-configured. LLM гейтит ходы (только 'active' пускает).
  private llmAvailability: ModuleAvailability = 'not-configured';
  // Для обычных ходов ошибки STT/TTS обрабатываем при использовании.
  // Для автоответа сразу требуется активный TTS.
  private sttAvailability: ModuleAvailability = 'not-configured';
  private ttsAvailability: ModuleAvailability = 'not-configured';
  // Зеркало currentSessionId. Источник — useSessionStore, renderer передаёт сюда
  // каждое изменение (agent:setSessionId) + loadSession. Main пользуется зеркалом ТОЛЬКО для
  // персиста watcher-ходов; если зеркало пусто, а watcher-ходу нужна сессия — main создаёт id сам
  // и отдаёт renderer'у на усыновление (событие sessionId).
  private sessionId: string | null = null;
  // Пробник «можно ли озвучивать» (окно Home подключено) — инжектится из ipc/agent.ts. Зовётся в
  // МОМЕНТ старта хода (не при постановке в очередь): окно могло закрыться, пока ход ждал.
  private voicedProbe: () => boolean = () => false;
  // Ожидающие простоя: waitUntilReady резолвится, когда нет хода/паузы (notifyReady из
  // setPhase('idle') и setSuspended(false)). Очередь watcher-ходов дренится через это ожидание.
  private readyWaiters: Array<() => void> = [];
  // Компакция: эфемерная заметка-сигнал ТЕКУЩЕГО хода (взводится, если
  // контекст перешёл порог) — кладётся в контекст одного хода, this.messages чист.
  private turnNote: string | null = null;
  // Пер-ходовая заметка идентификации говорящего: отдельный слот рядом с
  // turnNote (тот занят компакцией) — эфемерное system-сообщение хода с меткой
  // говорящего (known/unknown), см. prompts.speakerNote* и turnContext.
  private speakerTurnNote: string | null = null;
  // Наджа знакомства: третий слот эфемерной заметки — «профиль ещё
  // шаблонный, познакомься через first-meeting» (prompts.firstMeetingNudge).
  // Взводится не чаще раза за сессию (firstMeetingNudged сбрасывают loadSession/reset).
  private profileTurnNote: string | null = null;
  private firstMeetingNudged = false;
  // Снимки состояния для наджи (обновляет refreshContext): USER.md всё ещё равен
  // сид-шаблону; включённый скилл first-meeting есть в каталоге.
  private userDocIsTemplate = false;
  private firstMeetingEnabled = false;
  // Когда последний раз подкладывали заметку-сигнал (по turnId) — rate-limit, чтобы не
  // предлагать сжатие каждый ход. -Infinity = ещё не предлагали (первый раз сработает).
  private lastCompactionSuggestTurn = Number.NEGATIVE_INFINITY;

  // --- состояние воспроизведения текущего хода ---
  private turnId = 0;
  private phase: TurnPhase = 'idle';
  private speaking = false; // в этом ходе renderer'у есть что доигрывать (эмитили аудио-чанки)
  // Жест хода по тегу в тексте ответа ([wave]) — пересоздаётся в handleUserText.
  private gesture = new TurnGesture(false);
  // Озвученные заметки voice_note этого хода: id вызова тула → текст (пишет гейт в streamReply).
  // По ним обёртка тула дописывает в результат «уже сказано вслух, не повторяй».
  private readonly spokenNotes = new Map<string, string>();
  private chunkIndex = 0; // индекс следующего аудио-чанка в ходе
  private playbackResolve: (() => void) | null = null;
  private playbackTimer: ReturnType<typeof setTimeout> | null = null;
  // Отмена хода (Stop/barge-in): abort обрывает LLM-стрим и синтез TTS; canceled
  // гасит дальнейший эмит звука и ожидание playbackDone. Аудио в renderer сбрасывает
  // сам клиент (audio-bus.stop), поэтому ack здесь не ждём.
  private abortController: AbortController | null = null;
  private canceled = false;
  // Ошибка пайплайна уже показана в этом ходе: одна модалка на ход —
  // первая ошибка каскада выигрывает, последующие (например, каждый упавший
  // TTS-чанк) идут только в лог. Сбрасывается в beginTurn и на входе handleUtterance.
  private pipelineErrorEmitted = false;
  // Watchdog фазы хода: предохранитель против залипания busy, если
  // ход перестал двигаться (нет событий) — например, инструмент завис, не слушая
  // сигнал отмены. Взводится в beginTurn, сбрасывается на каждом emit, снимается
  // перед ожиданием воспроизведения (у того свой бэкстоп). Ожидание approval НЕ
  // считается зависанием (см. onWatchdogFire).
  private turnWatchdog: ReturnType<typeof setTimeout> | null = null;
  // Висящие запросы подтверждения: toolCallId → резолвер ожидающего
  // execute. Заполняется, когда политика требует `ask`; снимается решением
  // пользователя (approveTool) или отменой хода (cancel → всем `deny`).
  private pendingApprovals = new Map<
    string,
    {
      name: string;
      resolve: (decision: 'allow' | 'deny') => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  /** Ephemeral isolated message list for external/unattended turns (never touches this.messages). */
  private isolatedTurnMessages: ModelMessage[] | null = null;
  /** Restrictive tool allowlist for the current external turn (null = normal desktop turn). */
  private turnAllowedTools: ReadonlySet<string> | null = null;

  constructor(emit: EmitFn) {
    // Событие хода продлевает таймаут. bumpWatchdog не заводит новый таймер,
    // поэтому снимки состояния в простое не запускают отсчёт.
    this.emit = (event: TurnEvent) => {
      this.bumpWatchdog();
      emit(event);
    };
    // Зарегистрировать встроенные инструменты в реестр (идемпотентно). MCP-инструменты
    // подключает отдельный менеджер (src/main/mcp/) по конфигу mcp.json —
    // initMcp() зовётся из main/index.ts при старте, тулы влетают в тот же реестр
    // (buildToolSet видит их со следующего хода). Оркестратор к MCP-lifecycle не привязан.
    registerNativeTools();
    // Сегменты промпта ссылаются на тулы по имени: опечатка или переименование
    // тула молча выключили бы сегмент — проверяем один раз на старте.
    for (const name of promptSegmentToolNames()) {
      if (!getTool(name)) console.warn(`[Agent] prompt segment references unknown tool "${name}"`);
    }
    // Тул update_user после записи USER.md пересобирает системный промпт —
    // хук вместо прямого импорта (иначе цикл orchestrator ↔ tools/native).
    setUserProfileRefresher(() => this.refreshContext());
    // Старт с ядра промпта-заглушки; полный контекст под способности активного
    // провайдера подтянет refreshProviders() → refreshContext() (читает AGENTS/USER).
    this.messages = [{ role: 'system', content: CFG.llm.prompts.core }];
    void this.refreshProviders();
    console.log('[Agent] Online (main). Pipeline: STT → LLM → TTS.');
  }

  // ------------------------------------------------------------------ snapshot
  /** Переслать текущее состояние новому подключившемуся клиенту (после attach). */
  emitSnapshot(): void {
    this.emit({
      type: 'providers',
      llm: this.llmAvailability,
      stt: this.sttAvailability,
      tts: this.ttsAvailability,
    });
    this.emit({
      type: 'status',
      phase: this.phase,
      turnId: this.turnId,
      reacting: this.interactionId !== undefined,
    });
    // Усыновление сессии: свежий renderer стартует с currentSessionId=null, а у main могла
    // идти watcher-переписка при закрытом окне — отдаём зеркало, чтобы разговор не «форкнулся».
    this.emit({ type: 'sessionId', id: this.sessionId });
  }

  /** Синк currentSessionId из renderer (владелец — он; см. поле sessionId). */
  setSessionId(id: string | null): void {
    this.sessionId = id;
  }

  /**
   * Дождаться готовности к внешнему ходу: нет хода в полёте (включая транскрибацию) и не на
   * паузе. НЕ атомарно с последующим стартом хода (локальная реплика может проскочить между
   * резолвом и стартом) — вызывающий обязан перепроверять результат старта и ждать снова.
   */
  async waitUntilReady(): Promise<void> {
    while (this.isProcessing || this.suspended || this.phase !== 'idle') {
      await new Promise<void>((resolve) => this.readyWaiters.push(resolve));
    }
  }

  // Разбудить ожидающих простоя (если он действительно наступил).
  private notifyReady(): void {
    if (this.isProcessing || this.suspended || this.phase !== 'idle') return;
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const w of waiters) w();
  }

  /** Инжект пробника «окно Home подключено» (ipc/agent.ts при старте). */
  setVoicedProbe(fn: () => boolean): void {
    this.voicedProbe = fn;
  }

  // ------------------------------------------------------------------ контекст
  /**
   * Перечитать AGENTS.md/USER.md (main читает напрямую) и пересобрать системный
   * промпт под доступные инструменты (см. availableTools). Зовётся на старте, после
   * «Save» на Character-странице, при смене провайдера (из refreshProviders) и после
   * переключений на странице Settings → Tools (из renderer).
   */
  async refreshContext(): Promise<void> {
    try {
      // Скиллы читаем параллельно с документами; их сбой не валит
      // пересборку промпта (битая папка skills → пустой Discovery-блок).
      const [docs, skills] = await Promise.all([
        readAllDocs(),
        listEnabledSkillsForPrompt().catch((e) => {
          console.warn('[Agent] failed to read skills for prompt:', e);
          return [];
        }),
      ]);
      // speakerId: при включённом распознавании говорящих в промпт добавляются
      // объяснение меток `[Имя]:` и (при supportsTools) флоу enroll_speaker.
      // Тогл в Settings после переключения зовёт agent.refreshContext через IPC.
      // skills: Discovery-блок включённых скиллов (мутации каталога на странице
      // Skills тоже завершаются refreshContext из renderer — useSkillsStore).
      // Снимки для наджи знакомства: профиль ещё сид-шаблонный (правка
      // пользователем через Character → Save или тулом update_user снимает флаг —
      // оба пути завершаются этим же refreshContext) и first-meeting включён.
      this.userDocIsTemplate = docs.user.trim() === DEFAULT_USER_MD.trim();
      // Одноразовое автоотключение first-meeting: при ПЕРВОМ появлении
      // заполненного профиля скилл выключается штатным свитчем (skillsEnabled) —
      // пользователь видит честное состояние на Skills-странице и волен включить
      // обратно (тогда больше не трогаем: флаг one-shot). Гарантия «заполненный
      // профиль ⇒ скилла нет в промпте» выходит по построению: Discovery/наджа/
      // load_skill уже фильтруют по включённости. Оба пути заполнения (update_user
      // и Character → Save) и старт после правки USER.md вне приложения проходят
      // через этот refreshContext.
      let promptSkills = skills;
      if (!this.userDocIsTemplate && !store.get('firstMeetingAutoDisabled')) {
        store.set('firstMeetingAutoDisabled', true); // шанс потрачен независимо от исхода ниже
        if (skills.some((s) => s.name === 'first-meeting')) {
          try {
            await setSkillEnabled('first-meeting', false);
            promptSkills = skills.filter((s) => s.name !== 'first-meeting');
            console.log('[Agent] first-meeting skill auto-disabled (profile filled, one-shot)');
          } catch (e) {
            console.warn('[Agent] first-meeting auto-disable failed:', e);
          }
        }
      }
      this.firstMeetingEnabled = promptSkills.some((s) => s.name === 'first-meeting');
      const caps = this.llmCapabilities();
      const available = this.availableTools(caps);
      const prompt = buildSystemPrompt(
        docs,
        { enabled: caps.tools, available },
        { speakerId: isSpeakerIdEnabled(), skills: promptSkills },
      );
      this.logToolAvailability(caps, available);
      this.interactionPrompt = buildSystemPrompt(docs, { enabled: false, available: new Set() });
      if (this.messages[0]?.role === 'system') {
        this.messages[0] = { role: 'system', content: prompt };
      } else {
        this.messages.unshift({ role: 'system', content: prompt });
      }
    } catch (e) {
      console.error('[Agent] refreshContext failed:', e);
    }
  }

  /**
   * Обновить доступность трёх модулей. При смене LLM могут измениться
   * поддержка инструментов и зрение, поэтому пересобираем системный промпт.
   */
  async refreshProviders(): Promise<void> {
    this.llmAvailability = getModuleAvailability('llm');
    this.sttAvailability = getModuleAvailability('stt');
    this.ttsAvailability = getModuleAvailability('tts');
    // Прогрев соединений к активным провайдерам: сюда попадают
    // старт приложения и смена провайдера — самые частые «холодные» моменты.
    warmupProviderConnections('providers-refresh');
    await this.refreshContext();
    this.emit({
      type: 'providers',
      llm: this.llmAvailability,
      stt: this.sttAvailability,
      tts: this.ttsAvailability,
    });
    if (!this.isProcessing) this.setPhase('idle');
  }

  // ------------------------------------------------------------------- команды
  /** Глушитель озвучки (тогл TTS): при true ответы только текстом. */
  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.cancelInteraction();
  }

  /**
   * Авто-снятие Mute при появлении активного TTS: «настроил
   * голос ⇒ голос заработал». Зовётся из ipc/modules.ts на переходе доступности
   * TTS в 'active' (выбор провайдера / включение свитчера / мастер настройки —
   * все пути идут через modules:select / modules:setEnabled). Персист пишет main
   * (renderer НЕ должен эхом звать settings:setMuted), renderer узнаёт событием
   * `muted` и обновляет свои поверхности (ChatPage/Home/трей).
   */
  autoUnmuteOnTtsActivated(): void {
    if (!this.muted) return;
    this.muted = false;
    store.set('muted', false);
    this.emit({ type: 'muted', muted: false });
    console.log('[Agent] TTS became active — mute lifted automatically');
  }

  /**
   * Пауза агента (renderer редактирует положение модели): входы игнорируются.
   * Микрофоном рулит renderer локально — здесь только гейт логики.
   */
  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (!suspended) this.notifyReady(); // очередь watcher-ходов могла ждать снятия паузы
  }

  /**
   * Восстановить контекст из журнала сессии. К текущему системному промпту
   * добавляем последнюю сводку и сообщения после неё. Если сводки нет,
   * загружаем все сообщения.
   */
  async loadSession(id: string): Promise<void> {
    this.cancelInteraction();
    this.loadingSessions++;
    const system = this.messages[0];
    this.sessionId = id; // зеркало: открытая сессия = текущая
    this.firstMeetingNudged = false; // наджа знакомства — раз за сессию
    try {
      const { summary, messages } = await readSessionContext(id);
      // SessionMessage → PersistedMessage (минимальная форма) → ModelMessage[].
      const persisted: PersistedMessage[] = messages.map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'tool',
            name: m.name ?? 'tool',
            toolCallId: m.toolCallId ?? '',
            result: m.result,
          };
        }
        if (m.role === 'assistant') {
          return {
            role: 'assistant',
            content: m.content,
            ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
          };
        }
        return { role: 'user', content: m.content };
      });
      const head: ModelMessage[] = summary
        ? [system, { role: 'system', content: summary }]
        : [system];
      this.messages = [...head, ...reconstructModelMessages(persisted)];
    } catch (e) {
      console.error('[Agent] loadSession failed:', e);
      this.messages = [system];
    } finally {
      this.loadingSessions--;
    }
  }

  /** Сбросить диалог к чистому контексту (новая сессия). Системный промпт цел. */
  reset(): void {
    this.cancelInteraction();
    this.messages = [this.messages[0]];
    this.firstMeetingNudged = false; // наджа знакомства — раз за сессию
    // Зеркало сессии — в null: renderer после reset либо синкает новый id (newSession), либо
    // обнулён сам (sessionReset по /new); следующий watcher-ход заведёт свежую сессию.
    this.sessionId = null;
  }

  // ------------------------------------------------------------------- профили
  /** Простой (нет хода, Home не в режиме редактирования) — можно сменить профиль. */
  isIdle(): boolean {
    return !this.isProcessing && !this.suspended && this.phase === 'idle';
  }

  canReact(): boolean {
    return (
      this.isIdle() &&
      !this.loadingSessions &&
      !!this.interactionPrompt &&
      !this.muted &&
      this.llmAvailability === 'active' &&
      this.ttsAvailability === 'active' &&
      this.voicedProbe()
    );
  }

  // Захват не проходит через очередь входящих сообщений. До первого await
  // занимаем ход и отдаём Home единственную запись действия для сессии.
  react(target: AvatarInteraction, locale: string): void {
    if (!this.canReact() || store.get('companionInteractionReplies') === false) return;
    this.isProcessing = true;
    this.beginTurn();
    this.interactionId = this.turnId;
    this.setPhase('thinking');
    const text = interactionFact(target);
    this.messages.push({ role: 'user', content: text });
    this.emit({ type: 'userMessage', text, via: 'interaction', interaction: target });
    void this.replyToInteraction(this.turnId, locale);
  }

  private async replyToInteraction(id: number, locale: string): Promise<void> {
    const startedAt = Date.now();
    let reply = '';
    try {
      // Инструкция и сокращённый промпт действуют ровно один запрос.
      // Обычные настройки инструментов пользователя не меняются.
      const system = this.interactionPrompt + '\n\n' + reactionInstruction(locale);
      const history = stripImageParts(this.messages.slice(1));
      const result = await runAgentTurnBlocking([{ role: 'system', content: system }, ...history], {
        maxTokens: 96,
        maxRetries: 0,
        signal: this.signal,
        sessionId: this.sessionId,
      });
      if (id !== this.interactionId) return;
      reply = shortReaction(stripGestureTags(stripLeadingSpeakerLabel(result.text)).text);
      if (!reply) return;
      this.emit({ type: 'textDelta', piece: reply });
      const text = sanitizeForTTS(reply);
      if (!text) return;
      const tts = createTtsSession({
        signal: this.signal,
        onAudio: (chunk) => {
          if (id === this.interactionId) this.emitAudio(chunk, startedAt);
        },
        onError: (error) => {
          if (id === this.interactionId) console.warn('[Agent] Interaction TTS failed:', error);
        },
        lookahead: 1,
        minChunkBytes: CFG.tts.streamMinChunkBytes,
      });
      await tts.push(text);
      await tts.end();
      if (id === this.interactionId) await this.finishSpeaking();
    } catch (error) {
      if (id === this.interactionId) console.warn('[Agent] Interaction reply failed:', error);
    } finally {
      this.endInteraction(id, reply);
    }
  }

  cancelInteraction(): void {
    if (this.interactionId !== undefined) this.cancel();
  }

  // Снимаем занятость синхронно при отмене. Запоздалый результат провайдера
  // не должен закрыть следующий ход, отправить звук или дописать историю.
  private endInteraction(id: number, reply: string): void {
    if (this.interactionId !== id) return;
    this.interactionId = undefined;
    this.clearWatchdog();
    this.speaking = false;
    if (reply) this.messages.push({ role: 'assistant', content: reply });
    this.emit({
      type: 'assistantTurn',
      records: reply ? [{ role: 'assistant', content: reply }] : [],
    });
    this.isProcessing = false;
    this.setPhase('idle');
  }

  /**
   * Перейти на уже активированный профиль: настройки и документы теперь
   * читаются из его папки, поэтому здесь — чистый контекст без сессии, mute этого
   * профиля и пересборка провайдеров с промптом. Зовётся только в простое.
   */
  async switchProfile(): Promise<void> {
    this.reset();
    this.interactionPrompt = '';
    this.muted = store.get('muted') ?? getActiveProvider('tts') === null;
    await this.refreshProviders();
  }

  // ----------------------------------------------------------------- компакция
  /**
   * Оценка размера рабочего контекста: эвристика символы/4 по messages
   * (usage.inputTokens НЕ используем — ненадёжен у части провайдеров, см. config).
   */
  contextTokens(): number {
    return estimateContextTokens(this.messages);
  }

  /** Перешёл ли контекст порог компакции (триггер «модель предлагает»). */
  shouldCompact(): boolean {
    return this.contextTokens() >= CFG.llm.compaction.thresholdTokens;
  }

  /**
   * Ручной триггер компакции (из DevTools `window.electronAgent.compact()`).
   * Гейтит isProcessing (вне хода) — мутировать messages посреди streamText нельзя.
   */
  async compact(): Promise<boolean> {
    if (this.isProcessing) {
      console.warn('[Agent] compact() skipped — turn in progress');
      return false;
    }
    return this.runCompaction();
  }

  /**
   * Сама компакция: свернуть диалог в структурированное резюме. Берёт
   * текущий контекст (минус system-сообщения), суммаризирует его (+ предыдущее резюме,
   * если было — rolling-накопление), заменяет рабочие messages на `[system, {system:
   * summary}]` и эмитит `compacted` для дозаписи чекпойнта в .jsonl (через renderer-
   * sink — main не владеет currentSessionId). «Сворачиваем всё»: дословный хвост не
   * держим, свежесть несёт текст резюме. БЕЗ гейта isProcessing — зовётся
   * публичным compact() (вне хода) и отложенно из конца хода (пока
   * isProcessing держится → новый ход не стартует, гонки с заменой messages нет).
   * `signal` — отмена хода (Stop) для отложенного пути. Возвращает true при успехе.
   */
  private async runCompaction(signal?: AbortSignal): Promise<boolean> {
    if (this.llmAvailability !== 'active') return false;
    const systemPrompt = this.messages[0];
    // Предыдущее резюме (rolling): loadSession/compact кладут его system-сообщением
    // сразу за основным промптом — сворачиваем вместе с накопленным после него.
    const maybeSummary = this.messages[1];
    const prevSummary = maybeSummary?.role === 'system' ? maybeSummary.content : null;
    const convo = this.messages.filter((m) => m.role !== 'system');
    if (convo.length === 0) return false; // нечего сворачивать
    const before = this.contextTokens();
    try {
      const summary = await summarizeConversation(convo, {
        prevSummary,
        maxTokens: CFG.llm.compaction.maxTokens,
        signal,
        sessionId: this.sessionId,
      });
      if (!summary) {
        console.warn('[Agent] compact(): empty summary — context left as is');
        return false;
      }
      this.messages = [systemPrompt, { role: 'system', content: summary }];
      // Контекст свёрнут — снимаем rate-limit, чтобы предложить снова, когда дорастёт.
      this.lastCompactionSuggestTurn = Number.NEGATIVE_INFINITY;
      const model = getActiveProvider('llm')?.model ?? 'unknown';
      console.log(
        `[Agent] compacted: ~${before}tok / ${convo.length} msgs → summary ` +
          `${summary.length} chars (~${this.contextTokens()}tok)`,
      );
      this.emit({ type: 'compacted', summary, replaces: convo.length, model });
      return true;
    } catch (e) {
      console.error('[Agent] compaction failed:', e);
      return false;
    }
  }

  // Только на текущий ход добавляем подсказки о говорящем, сжатии контекста
  // и знакомстве. Сохраняем исходную историю в this.messages, даже когда
  // для новой модели без поддержки изображений убираем их из запроса.
  private turnContext(): ModelMessage[] {
    if (this.isolatedTurnMessages) {
      return this.visionAvailable()
        ? this.isolatedTurnMessages
        : stripImageParts(this.isolatedTurnMessages);
    }
    const base = this.visionAvailable() ? this.messages : stripImageParts(this.messages);
    const notes: ModelMessage[] = [];
    if (this.speakerTurnNote) notes.push({ role: 'system', content: this.speakerTurnNote });
    if (this.turnNote) notes.push({ role: 'system', content: this.turnNote });
    if (this.profileTurnNote) notes.push({ role: 'system', content: this.profileTurnNote });
    return notes.length ? [...base, ...notes] : base;
  }

  // Взвести заметку-сигнал компакции, если контекст перешёл порог и мы
  // давно не предлагали (rate-limit rearmTurns). Только на реальных ходах пользователя
  // (не на «тихих» доставках напоминаний). Живёт один ход (turnNote снимается в beginTurn).
  private maybeArmCompactionNote(): void {
    if (!this.shouldCompact()) return;
    // Заметка просит вызвать compact_conversation — без него (выключен в Settings → Tools или
    // нет function calling) предлагать нечего.
    if (!this.isToolAvailable('compact_conversation')) return;
    if (this.turnId - this.lastCompactionSuggestTurn < CFG.llm.compaction.rearmTurns) return;
    this.turnNote = COMPACTION_SUGGESTION_NOTE;
    this.lastCompactionSuggestTurn = this.turnId;
    // Диагностика: видно в логах main, что заметка-сигнал реально
    // подкладывается в контекст хода — отделяет «логика не сработала» от «модель
    // проигнорировала предложение».
    console.log(
      `[Agent] compaction suggestion armed (~${this.contextTokens()}tok ≥ ` +
        `${CFG.llm.compaction.thresholdTokens})`,
    );
  }

  // Одного списка навыков в системном промпте может не хватить для знакомства.
  // Пока USER.md совпадает с шаблоном, раз за сессию подсказываем модели
  // начать знакомство. Нужны включённый first-meeting и оба инструмента.
  private maybeArmFirstMeetingNote(): void {
    if (this.firstMeetingNudged) return;
    if (!this.userDocIsTemplate || !this.firstMeetingEnabled) return;
    // Знакомство идёт скиллом (load_skill) и пишет профиль (update_user) — нужны оба.
    const available = this.availableTools();
    if (!available.has('load_skill') || !available.has('update_user')) return;
    this.profileTurnNote = CFG.llm.prompts.firstMeetingNudge;
    this.firstMeetingNudged = true;
    console.log('[Agent] first-meeting nudge armed (profile is still the seed template)');
  }

  /**
   * Текстовая реплика пользователя (из чат-инпута). attachmentIds — вложения из
   * стэша выбора (agent/attachments.ts): перед ходом файлы прогоняются
   * по MIME-веткам (картинки → vision, аудио → STT-транскрипт, документы →
   * инлайн-извлечение текста); в History идёт текст + маркеры (displayText),
   * извлечённое содержимое видит только LLM (raw).
   */
  async sendText(text: string, attachmentIds?: string[]): Promise<void> {
    if (this.suspended) return;
    const trimmed = text.trim();
    if (trimmed || attachmentIds?.length) this.cancelInteraction();
    if (!attachmentIds?.length) {
      if (!trimmed) return;
      await this.handleUserText(trimmed, 'text');
      return;
    }
    if (this.isProcessing) return; // ход в полёте — реплика всё равно отбросилась бы ниже
    const atts = takePendingAttachments(attachmentIds);
    if (atts.length === 0) {
      // Все id протухли/вытеснены (лог — внутри takePendingAttachments): текст,
      // если он есть, отправляем обычным путём — реплику не теряем целиком.
      if (trimmed) await this.handleUserText(trimmed, 'text');
      return;
    }
    // Обработка вложений (STT аудио / извлечение текста) занимает время ДО старта
    // хода — на это окно поднимаем фазу transcribing: UI показывает busy (инпуты
    // блокируются — двойной отправки нет), а очередь внешних ходов (waitUntilReady
    // смотрит на фазу) не влезает между обработкой и ходом. Гонка с голосовой
    // репликой (handleUtterance гейтится только isProcessing) остаётся теоретически
    // возможной — как и у текстового пути раньше: проигравший ход отбрасывается.
    this.setPhase('transcribing');
    // Не бросает: любая проблема файла превращается в пометку для модели
    // (при ошибке одного файла продолжаем обрабатывать остальные).
    const processed = await processChatAttachments(atts, this.visionAvailable());
    const display = [trimmed, ...processed.markers].filter(Boolean).join('\n');
    const rawTail = [...processed.blocks, ...processed.notes].join('\n');
    const raw = trimmed ? `${trimmed}\n\n${rawTail}` : rawTail;
    const started = await this.handleUserText(raw, 'text', {
      displayText: display,
      ...(processed.images.length > 0 ? { images: processed.images } : {}),
    });
    if (!started) {
      console.warn('[Agent] text turn with attachments dropped (agent became busy/suspended)');
      this.setPhase('idle');
    }
  }

  /**
   * Захваченная VAD реплика (WAV-байты от renderer): транскрибируем и ведём ход.
   * Упорядоченный конвейер стадий: STT и спикер-идентификация —
   * ПАРАЛЛЕЛЬНО (локальный эмбеддинг прячется под сетевой round-trip STT, к
   * задержке хода ≈ ничего не добавляет) → wake-word гейт (по сырому
   * транскрипту) → подкрепление галереи → метка говорящего → ход.
   * identifyUtteranceSpeaker безопасен: любая его ошибка гасится внутри (→ null,
   * реплика идёт без метки, как до фичи).
   */
  async handleUtterance(wavBytes: Uint8Array, meta?: UtteranceMeta): Promise<void> {
    this.cancelInteraction();
    if (this.suspended || this.isProcessing) {
      // suspended — пауза (редактирование положения); isProcessing — реплика посреди
      // ответа отбрасывается, если не сработало прерывание речи. Спекуляцию отброшенной
      // реплики гасим сразу — иначе провисит в prefetch-сторе до TTL.
      if (meta?.prefetchId) cancelSttPrefetch(meta.prefetchId);
      return;
    }
    this.pipelineErrorEmitted = false; // новый заход в каскад — модалка снова разрешена
    this.setPhase('transcribing');
    // Спекулятивный ранний STT: renderer уже отправил этот звук в
    // STT на паузе внутри сегмента — забираем его промис вместо нового запроса (к
    // этому моменту он обычно долетел или почти долетел). Отказ спекуляции ⇒ честный
    // повторный transcribe: его ошибка идёт в модалку тем же путём, что и раньше.
    const prefetched = meta?.prefetchId ? consumeSttPrefetch(meta.prefetchId) : null;
    const sttPromise = prefetched
      ? prefetched.catch((e) => {
          console.warn(
            '[Agent] STT prefetch failed, falling back to a fresh request:',
            e?.message ?? e,
          );
          return transcribe(wavBytes);
        })
      : transcribe(wavBytes);
    // Замер параллельных стадий: ход стартует по МЕДЛЕННЕЙШЕЙ из двух; штатно это
    // STT (сеть ~1-2с) — speakerId (локально ~100мс) прячется под ним целиком.
    const speakerIdOn = isSpeakerIdEnabled();
    const t0 = Date.now();
    let sttMs = 0;
    let speakerMs = 0;
    let text: string;
    let speaker: Awaited<ReturnType<typeof identifyUtteranceSpeaker>>;
    try {
      [text, speaker] = await Promise.all([
        sttPromise.finally(() => {
          sttMs = Date.now() - t0;
        }),
        identifyUtteranceSpeaker(wavBytes).finally(() => {
          speakerMs = Date.now() - t0;
        }),
      ]);
    } catch (e) {
      // Первая стадия каскада: ошибка STT («не настроен» / сеть / провайдер) —
      // модалка в UI, ход не начинается, дальше по цепочке не идём.
      console.error('[Agent] STT error:', e);
      this.emitPipelineError('stt', e);
      this.setPhase('idle');
      return;
    }
    try {
      if (speakerIdOn) {
        // При спекуляции stt = остаток ожидания промиса (round-trip уже прятался
        // под redemption-хвост VAD) — именно это и есть вклад STT в задержку хода.
        console.log(
          `[LATENCY] UTTERANCE — stt: ${sttMs}ms${prefetched ? ' (prefetched)' : ''} | ` +
            `speakerId: ${speakerMs}ms (in parallel; turn waits for the slower one)`,
        );
      }
      if (!text) {
        this.setPhase('idle');
        return;
      }
      // В режиме ALWAYS ищем обращение по исходному тексту STT до добавления
      // метки говорящего. PTT и разовый захват пользователь запускает явно.
      // Если обращения нет, пропускаем ход без событий transcript и userMessage.
      // Распознанный текст при этом попадает в журнал и в установленной версии.
      // Если обращение в середине сегмента, отсекаем фон до имени.
      const wakeWord = readWakeWordSettings();
      if (meta?.source === 'always' && wakeWord.enabled) {
        const gated = applyWakeWordGate(text, wakeWord.name);
        if (gated === null) {
          console.log(`[WakeWord] utterance not addressed (no name at start), ignored: "${text}"`);
          this.setPhase('idle');
          return;
        }
        if (gated !== text) {
          console.log(
            `[WakeWord] mid-segment address, dropped ${text.length - gated.length} chars ` +
              `of pre-address speech, turn text: "${gated}"`,
          );
          text = gated;
        }
      }
      // Авто-подкрепление спикер-галереи — только для реплик, прошедших гейт:
      // отсеянное — кросс-толк, такими сэмплами центроид не кормим (см.
      // speakers.SpeakerIdResult.commitReinforce).
      speaker?.commitReinforce?.();
      // transcript — «что услышал STT» после гейта (срез фона до обращения уже
      // применён — в чате то же, что уходит в LLM), метка говорящего — только в ходе.
      this.emit({ type: 'transcript', text });
      // Метка `[Имя]:` уходит и в контекст LLM, и в History (displayText не разводим
      // намеренно: видеть, кого узнал агент, полезно и человеку при чтении истории).
      // Плюс пер-ходовая system-заметка (speakerNote): слабые LLM игнорируют метку
      // под инерцией диалога — свежая инструкция вплотную к реплике надёжнее.
      const label = speaker?.label;
      const note = label
        ? label === UNKNOWN_SPEAKER_LABEL
          ? CFG.llm.prompts.speakerNoteUnknown
          : CFG.llm.prompts.speakerNoteKnown.replaceAll('{name}', label)
        : undefined;
      await this.handleUserText(
        label ? `[${label}]: ${text}` : text,
        'voice',
        note ? { speakerNote: note } : undefined,
      );
    } catch (e) {
      // Стадии после STT свои ошибки показывают сами (handleUserText) — тут только
      // подстраховка от неожиданного: лог + возврат в idle, чтобы не залипнуть.
      console.error('[Agent] utterance error:', e);
      this.setPhase('idle');
    }
  }

  /** Подтверждение renderer'а, что очередь воспроизведения хода опустела. */
  onPlaybackDone(turnId: number): void {
    if (turnId !== this.turnId) return; // ack от устаревшего хода
    this.resolvePlayback();
  }

  /**
   * Отмена текущего хода (Stop / barge-in). Обрывает LLM-стрим и синтез TTS
   * (AbortController), помечает ход отменённым: дальнейший звук не эмитим, ack
   * воспроизведения не ждём (renderer уже сбросил audio-bus). Уже сгенерированный
   * текст ответа сохраняется как реплика ассистента (см. handleUserText).
   */
  cancel(): void {
    if (!this.isProcessing) return;
    this.canceled = true;
    this.clearWatchdog(); // дальше всё сворачивается — предохранитель не нужен
    // Висящие подтверждения отклоняем — иначе execute (и весь стрим) не разблокируется.
    this.rejectPendingApprovals();
    this.abortController?.abort();
    // Если ход стоял в ожидании playbackDone — разблокируем немедленно.
    this.resolvePlayback();
    if (this.interactionId !== undefined) {
      this.emit({ type: 'speechCancel', turnId: this.interactionId });
      this.endInteraction(this.interactionId, '');
    }
  }

  /**
   * Решение пользователя по запросу подтверждения (renderer → main). `allow-always`
   * дополнительно заносит инструмент в allowlist. Неизвестный id (устаревший/уже
   * снятый запрос) игнорируем.
   */
  approveTool(id: string, decision: ToolApprovalDecision): void {
    const pending = this.pendingApprovals.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingApprovals.delete(id);
    if (decision === 'allow-always') addToAllowlist(pending.name);
    pending.resolve(decision === 'deny' ? 'deny' : 'allow');
  }

  // Отклонить все висящие подтверждения (отмена хода): ожидающие execute получают
  // `deny`, стрим разворачивается, busy снимается.
  private rejectPendingApprovals(): void {
    for (const p of this.pendingApprovals.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve('deny');
    }
    this.pendingApprovals.clear();
  }

  /**
   * Approval-гейт для одного вызова инструмента (передаётся в buildToolSet).
   * - On external turns (`turnAllowedTools !== null`), never silently auto-approve dangerous/sensitive tools
   *   and enforce deny-on-timeout (`APPROVAL_TIMEOUT_MS`) so unattended turns cannot hang forever.
   * - For `update_user`, compute and attach an exact diff against current USER.md for review.
   */
  private readonly approveToolCall: ApproveFn = async ({ tool, args, toolCallId }) => {
    // External turns must still require approval for any non-safe tool (never bypass via desktop allowlist).
    const verdict =
      this.turnAllowedTools !== null && tool.risk !== 'safe'
        ? 'ask'
        : evaluateApproval(tool, args);
    let displayArgs = args;
    if (tool.name === 'update_user' && args && typeof args === 'object') {
      const nextContent = (args as Record<string, unknown>).content;
      if (typeof nextContent === 'string') {
        const before = await readDoc('user').catch(() => '');
        displayArgs = {
          diff: computeLineDiff(before, nextContent.trim()),
          content: nextContent,
        };
      }
    }
    logToolAction(tool.name, displayArgs, verdict);
    if (verdict === 'allow') return 'allow';
    if (verdict === 'deny') return 'deny';
    // ask → open approval window and auto-deny on timeout if unattended.
    return new Promise<'allow' | 'deny'>((resolve) => {
      const timer = setTimeout(() => {
        const p = this.pendingApprovals.get(toolCallId);
        if (!p) return;
        this.pendingApprovals.delete(toolCallId);
        console.warn(`[Agent] approval for "${tool.name}" timed out after ${APPROVAL_TIMEOUT_MS}ms — auto-denied`);
        if (this.pendingApprovals.size === 0) closeApprovalWindow();
        p.resolve('deny');
      }, APPROVAL_TIMEOUT_MS);
      this.pendingApprovals.set(toolCallId, { name: tool.name, resolve, timer });
      this.emit({
        type: 'toolApproval',
        id: toolCallId,
        name: tool.name,
        label: getTool(tool.name)?.speakLabel ?? tool.name,
        args: displayArgs,
        risk: tool.risk,
      });
    });
  };

  /**
   * Доставить сработавшую задачу планировщика: запустить
   * «тихий» ход (директива-`user` в контекст без user-пузыря), где LLM интерпретирует/
   * выполняет задачу и проговаривает (LLM → TTS, не голый текст). Три формы:
   *  - live + instructions → агент ВЫПОЛНЯЕТ инструкции (полный агентский цикл, tools);
   *  - live без instructions → проговаривает title как напоминание;
   *  - overdue → СВОДКА пропущенных одиночных задач ТОЛЬКО по titles (instructions НЕ
   *    передаём — иначе агент начнёт выполнять действия пропущенной задачи!), агент
   *    сообщает о пропуске и предлагает запустить вручную в Планировщике.
   * Возвращает false, если сейчас доставить нельзя (на паузе / занят / нет LLM) —
   * планировщик повторит позже.
   */
  deliverScheduled(req: ScheduledDelivery): boolean {
    if (this.suspended || this.isProcessing || this.llmAvailability !== 'active') return false;

    let directive: string;
    if (req.kind === 'overdue') {
      if (req.titles.length === 0) return true; // нечего доставлять
      const list = req.titles.map((t) => `"${t}"`).join('; ');
      const many = req.titles.length > 1;
      directive =
        `[Overdue scheduled tasks] While the app was closed, ${
          many ? `${req.titles.length} scheduled tasks` : 'a scheduled task'
        } came due and were NOT run: ${list}. Let the user know ${
          many ? 'these tasks were' : 'this task was'
        } missed and were not performed automatically, and suggest opening the Scheduler page ` +
        `to run ${many ? 'them' : 'it'} manually if still needed. Do NOT perform ${
          many ? 'them' : 'it'
        } now — only mention the title${many ? 's' : ''}. Say it in one or two short spoken ` +
        `sentences, in the language you speak.`;
    } else if (req.instructions && req.instructions.trim()) {
      directive =
        `[Scheduled task] It is time for a task the user scheduled — "${req.title}". ` +
        `Carry it out now, using your tools as needed: ${req.instructions.trim()}. ` +
        `First say one short sentence about what you are doing (in the language you speak), then do it.`;
    } else {
      directive =
        `[Reminder] Earlier the user asked you to remind them: "${req.title}". The time has now ` +
        `come. Deliver this reminder now — interpret what they meant and say it naturally in one ` +
        `short spoken sentence, in the language you normally speak.`;
    }
    void this.handleUserText(directive, 'voice', { silent: true });
    return true;
  }

  // --- Входящие сообщения мессенджеров и API ---
  /**
   * Общий вход для вотчера мессенджеров и API-сервера через agent/incoming.ts.
   * Ждём завершения активного хода, затем обрабатываем сообщение в текущей сессии.
   * Main сохраняет реплики даже без окна. Источник задаёт режим озвучки и отвечает
   * за доставку текста. При ошибке возвращаем резервный ответ.
   */
  async handleIncomingMessage(req: {
    text: string;
    display?: string;
    commandText?: string;
    origin: string;
    channel?: string;
    voiceOnInbound?: boolean;
    allowCommands?: boolean;
    images?: { data: string; mediaType: string }[];
    isolatedSession?: boolean;
    allowedTools?: string[];
    abortSignal?: AbortSignal;
  }): Promise<{ text: string; model: string }> {
    const raw = req.text.trim();
    const display = (req.display ?? req.text).trim();
    const commandSource = (req.commandText ?? display).trim();
    if ((req.allowCommands ?? false) && systemCommandOf(commandSource) === 'new') {
      if (this.isProcessing)
        return { text: 'Busy — please try again in a moment.', model: this.modelId() };
      this.reset();
      this.emit({ type: 'sessionReset' });
      console.log(`[Agent] incoming "/new" from "${req.origin}" — session reset`);
      return { text: 'New session started.', model: this.modelId() };
    }
    if (this.llmAvailability !== 'active') {
      return {
        text:
          this.llmAvailability === 'disabled'
            ? 'My AI model module is turned off in Modules. Turn it back on and try again.'
            : 'I need an AI model set up in Modules before I can reply.',
        model: this.modelId(),
      };
    }
    if (!raw) return { text: '…', model: this.modelId() };
    return this.queuedIncomingTurn(
      raw,
      display,
      req.origin,
      req.channel,
      !!req.voiceOnInbound,
      req.images,
      {
        isolatedSession: req.isolatedSession,
        allowedTools: req.allowedTools,
        abortSignal: req.abortSignal,
      },
    );
  }

  // id активной LLM-модели (текст ответа наружу сопровождаем меткой модели; вотчер лишь логирует).
  private modelId(): string {
    return getActiveProvider('llm')?.model ?? 'uvi';
  }

  private queuedIncomingTurn(
    raw: string,
    display: string,
    origin: string,
    channel: string | undefined,
    voiceOnInbound: boolean,
    images?: { data: string; mediaType: string }[],
    externalOpts?: {
      isolatedSession?: boolean;
      allowedTools?: string[];
      abortSignal?: AbortSignal;
    },
  ): Promise<{ text: string; model: string }> {
    console.log(`[Agent] incoming queued turn for "${origin}"`);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (text: string): void => {
        if (settled) return;
        settled = true;
        resolve({ text: text || "Sorry, I couldn't reply right now.", model: this.modelId() });
      };
      void (async () => {
        for (;;) {
          if (externalOpts?.abortSignal?.aborted) {
            finish('Request cancelled.');
            return;
          }
          await this.waitUntilReady();
          if (externalOpts?.abortSignal?.aborted) {
            finish('Request cancelled.');
            return;
          }
          const voiced = this.voicedProbe() && voiceOnInbound;
          const started = await this.handleUserText(raw, 'text', {
            suppressCompactionNote: true,
            source: channel,
            displayText: display,
            textOnly: !voiced,
            persistToSession: !externalOpts?.isolatedSession,
            isolatedSession: externalOpts?.isolatedSession,
            allowedTools: externalOpts?.allowedTools,
            abortSignal: externalOpts?.abortSignal,
            noGestures: true,
            images,
            onReplyText: (t) => finish(t),
          }).catch((e) => {
            console.error(`[Agent] queued incoming turn "${origin}" failed:`, e);
            finish('');
            return true;
          });
          if (started) break;
        }
        finish('');
      })();
    });
  }

  // ------------------------------------------------------------ core pipeline
  // opts.silent — «тихий» ход (доставка задачи планировщика): директива идёт в
  // контекст как user, но событие userMessage НЕ эмитим (нет user-пузыря/персиста
  // реплики); ответ ассистента озвучивается и персистится как обычно.
  // Возвращает false, если ход НЕ стартовал (пауза/занято) — очередь watcher-ходов
  // (queuedIncomingTurn) по этому признаку повторяет попытку после простоя.
  private async handleUserText(
    text: string,
    via: MessageVia,
    opts?: {
      silent?: boolean;
      suppressCompactionNote?: boolean;
      /** Метка внешнего канала (watcher) — пометка реплики в History ('Telegram', 'Discord'). */
      source?: string;
      /**
       * Ход внешнего канала (мессенджер/API): теги жестов ([wave]) только вырезаются,
       * аватар на экране не машет — пишущий не смотрит на десктоп.
       */
      noGestures?: boolean;
      /**
       * Текст для History (пузырёк/персист), если он должен ОТЛИЧАТЬСЯ от `text` (контекста ЮВИ).
       * watcher-ходы: ЮВИ видит `text` = сырую обёртку источника (chat_id/user_id/… — можно
       * попросить запомнить id), а в History пишем `displayText` (текст с `[ник]`). Нет ⇒ `text`.
       */
      displayText?: string;
      /** Ход без озвучки (watcher-ход при выключенном voice-on-inbound) — как muted, но per-turn. */
      textOnly?: boolean;
      /**
       * Персист реплик хода из MAIN (watcher-ходы): один писатель на ход — main пишет файлы
       * сам, события уходят с persisted:true (renderer-sink показывает, но не дублирует запись).
       * Работает и без окна Home. Сессия — зеркало sessionId; пусто ⇒ main создаёт id и отдаёт
       * renderer'у на усыновление (событие sessionId).
       */
      persistToSession?: boolean;
      /**
       * Фото входящего сообщения (watcher-ходы): уходят image-частями в user-сообщение
       * контекста LLM (шов — как file-части visionPrepareStep). Байты живут ТОЛЬКО в памяти
       * контекста: в персист идёт display-текст, при reload/компакции картинка уходит.
       */
      images?: { data: string; mediaType: string }[];
      /**
       * Эфемерная system-заметка идентификации говорящего (голосовые реплики
       * с меткой): впрыскивается в контекст ТОЛЬКО этого хода (turnContext), в историю/
       * персист не попадает. Составляет handleUtterance из prompts.speakerNote*.
       */
      speakerNote?: string;
      onReplyText?: (text: string) => void;
      isolatedSession?: boolean;
      allowedTools?: string[];
      abortSignal?: AbortSignal;
    },
  ): Promise<boolean> {
    if (this.suspended) return false; // STT мог завершиться уже после входа в паузу
    if (this.isProcessing) return false;
    this.isProcessing = true;
    this.beginTurn();
    this.speakerTurnNote = opts?.speakerNote ?? null; // после beginTurn (тот чистит слот)
    this.gesture = new TurnGesture(!opts?.noGestures); // жест по тегу — только на своих ходах
    this.turnAllowedTools = opts?.allowedTools ? new Set(opts.allowedTools) : null;
    const onExternalAbort = (): void => this.cancel();
    if (opts?.abortSignal) {
      if (opts.abortSignal.aborted) {
        this.isProcessing = false;
        this.turnAllowedTools = null;
        this.setPhase('idle');
        return true;
      }
      opts.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    console.log(opts?.silent ? '[Agent] Scheduled:' : '[Agent] User:', opts?.displayText ?? text);

    let persistId: string | null = null;
    if (opts?.persistToSession && !opts?.isolatedSession) {
      persistId = this.sessionId ?? randomUUID();
      if (this.sessionId !== persistId) {
        this.sessionId = persistId;
        this.emit({ type: 'sessionId', id: persistId }); // renderer усыновит
      }
    }

    const userMsg: ModelMessage = opts?.images?.length
      ? {
          role: 'user',
          content: [
            { type: 'text', text },
            ...opts.images.map((i) => ({
              type: 'file' as const,
              data: i.data,
              mediaType: i.mediaType,
            })),
          ],
        }
      : { role: 'user', content: text };

    if (opts?.isolatedSession) {
      this.isolatedTurnMessages = [
        {
          role: 'system',
          content:
            CFG.llm.prompts.core +
            '\n[Security isolation: this turn is from an external session. Do not assume access to private desktop conversation history or user profile memory.]',
        },
        userMsg,
      ];
    } else {
      this.isolatedTurnMessages = null;
      this.messages.push(userMsg);
    }
    if (!opts?.silent && !opts?.isolatedSession) {
      const shown = opts?.displayText ?? text;
      // Персист user-реплики из main — ДО эмита события: когда renderer отреагирует (усыновление
      // читает файл, refreshList — meta), запись уже на диске.
      if (persistId) {
        await appendMessage(persistId, {
          role: 'user',
          content: shown,
          via,
          ...(opts?.source ? { source: opts.source } : {}),
        }).catch((e) => console.error('[Agent] persist user message failed:', e));
      }
      this.emit({
        type: 'userMessage',
        text: shown,
        via,
        ...(opts?.source ? { source: opts.source } : {}),
        ...(persistId ? { persisted: true } : {}),
      });
      // В ответах внешним каналам пропускаем предложение сжать историю.
      if (!opts?.suppressCompactionNote) this.maybeArmCompactionNote();
      // При наличии метки внешнего канала пропускаем подсказку о знакомстве.
      if (!opts?.source) this.maybeArmFirstMeetingNote();
    }

    let reply = '';
    // Сообщения хода AI SDK (assistant + tool) — дописываются в контекст и идут в
    // персист сессии транскриптом (toTurnRecords).
    let responseMessages: ModelMessage[] = [];
    try {
      if (this.llmAvailability !== 'active') {
        // Для ненастроенной LLM предлагаем выбрать провайдера, для выключенной
        // — включить модуль. Ход завершается без ответа и без обращения к TTS.
        this.emitPipelineError(
          'llm',
          this.llmAvailability === 'disabled'
            ? new ProviderDisabledError('llm')
            : new ProviderNotConfiguredError('llm'),
        );
      } else if (this.muted || opts?.textOnly) {
        ({ text: reply, responseMessages } = await this.textOnlyReply());
      } else if (CFG.llm.stream && CFG.tts.streaming) {
        try {
          ({ text: reply, responseMessages } = await this.streamReply());
        } catch (e) {
          console.warn('[Agent] streaming pipeline failed, falling back:', e);
          // Фолбэк генерирует ответ заново — дельты первой попытки в черновике UI устарели.
          this.emit({ type: 'textReset' });
          ({ text: reply, responseMessages } = await this.blockingReply(true));
        }
      } else {
        ({ text: reply, responseMessages } = await this.blockingReply(true));
      }

      // Срез мимикрии под метки говорящих (см. LEADING_SPEAKER_LABEL): нормализуем
      // финальный текст ДО контекста/персиста/колбэка вотчера — иначе "[Unknown voice]:"
      // из ответа модели поселился бы в истории и самоподкреплялся.
      reply = stripLeadingSpeakerLabel(reply);
      stripLeadingLabelInResponse(responseMessages);
      // Теги жестов ([wave]) — вон из финального текста: контекст, персист, ответ
      // вотчеру/API. Живые дельты и озвучку уже очистили фильтры путей ответа.
      reply = stripGestureTags(reply).text;
      stripGestureTagsInResponse(responseMessages);

      if (responseMessages.length === 0 && reply) {
        responseMessages = [{ role: 'assistant', content: reply }];
      }
      if (!opts?.isolatedSession) {
        this.messages.push(...responseMessages);
      }
      console.log('[Agent] Avatar:', reply);
    } catch (e) {
      if (!this.canceled) {
        console.error('[Agent] error:', e);
        this.emitPipelineError('llm', e);
      }
    } finally {
      opts?.abortSignal?.removeEventListener('abort', onExternalAbort);
      this.isolatedTurnMessages = null;
      this.turnAllowedTools = null;
      opts?.onReplyText?.(reply);
      await this.finishSpeaking();
      const records = toTurnRecords(responseMessages);
      if (persistId && records.length > 0) await this.persistTurnRecords(persistId, records);
      if (!opts?.isolatedSession) {
        this.emit({ type: 'assistantTurn', records, ...(persistId ? { persisted: true } : {}) });
      }
      const wantCompact = consumeCompactionRequest();
      if (wantCompact && !this.canceled && !opts?.isolatedSession) {
        await this.runCompaction(this.signal);
      }
      this.isProcessing = false;
      this.setPhase('idle');
    }
    return true;
  }

  // Записываем ответы на внешние сообщения в том же формате, что и
  // useSessionStore для локальных ходов, включая вызовы и результаты инструментов.
  private async persistTurnRecords(sessionId: string, records: TurnRecord[]): Promise<void> {
    for (const r of records) {
      try {
        await appendMessage(
          sessionId,
          r.role === 'assistant'
            ? {
                role: 'assistant',
                content: r.content,
                ...(r.toolCalls ? { toolCalls: r.toolCalls } : {}),
              }
            : {
                role: 'tool',
                content: '',
                name: r.name,
                toolCallId: r.toolCallId,
                result: r.result,
              },
        );
      } catch (e) {
        console.error('[Agent] persist turn record failed:', e);
      }
    }
  }

  // Mute-путь: получить ответ LLM текстом (с инструментами), без озвучки.
  private async textOnlyReply(): Promise<AgentTurnResult> {
    this.setPhase('thinking');
    try {
      // Срез "[Имя]:"-мимикрии из живых дельт (см. LEADING_SPEAKER_LABEL); финальный
      // текст нормализует handleUserText.
      const labelFilter = new LeadingLabelFilter();
      // Теги жестов ([wave]): вырезаем из дельт; звука нет — жест сразу по тегу,
      // вместе с первыми словами ответа.
      const gestureFilter = new GestureTagFilter((tag) => this.gesture.arm(tag));
      this.gesture.go();
      const result = await runAgentTurn(
        this.turnContext(),
        {
          onTextDelta: (delta) => {
            const piece = gestureFilter.feed(labelFilter.feed(delta));
            if (piece) this.emit({ type: 'textDelta', piece });
          },
          ...this.toolHandlers(),
        },
        {
          maxTokens: CFG.llm.maxTokens,
          signal: this.signal,
          tools: this.buildTurnTools(),
          sessionId: this.sessionId,
        },
      );
      const tail = gestureFilter.feed(labelFilter.flush()) + gestureFilter.flush();
      if (tail) this.emit({ type: 'textDelta', piece: tail });
      // Пустой ответ без активности инструментов — короткий филлер (как прежде).
      if (!result.text && result.responseMessages.length === 0) {
        const filler = "Hmm, I don't have an answer.";
        return { text: filler, responseMessages: [{ role: 'assistant', content: filler }] };
      }
      return result;
    } catch (e) {
      if (this.canceled) return { text: '', responseMessages: [] }; // отмена — пусто
      console.warn('[Agent] muted stream failed, falling back to blocking:', e);
      this.emit({ type: 'textReset' }); // дельты первой попытки устарели (см. runTurn)
      return this.blockingReply(false); // текстовый ход — фолбэк тоже без озвучки
    }
  }

  // Блокирующий путь: один вызов LLM (generateText, с инструментами), затем озвучка
  // финального текста. Фолбэк, когда стрим упал до первого звука. voiced=false —
  // текстовый ход (mute / opts.textOnly — watcher и API-сервер): озвучка пропускается
  // целиком, иначе повторный запрос озвучил бы ответ при выключенном голосе. Флаг
  // передаёт вызывающий — маршрут «голос/текст» решён один раз на старте хода, и
  // mid-turn переключение mute на уже идущий ход не влияет (как и в стриминговом пути).
  private async blockingReply(voiced: boolean): Promise<AgentTurnResult> {
    const t0 = Date.now(); // [LATENCY]
    this.setPhase('thinking');
    const result = await runAgentTurnBlocking(this.turnContext(), {
      maxTokens: CFG.llm.maxTokens,
      signal: this.signal,
      tools: this.buildTurnTools(),
      sessionId: this.sessionId,
    });
    const tLlm = Date.now(); // [LATENCY]
    // До озвучки убираем метки говорящего и жестов. Тег [wave] запускает жест.
    const { text: cleaned, tags } = stripGestureTags(stripLeadingSpeakerLabel(result.text));
    for (const tag of tags) this.gesture.arm(tag);
    const reply = cleaned || "Hmm, I don't have an answer.";

    let tFirstAudio = 0; // [LATENCY]
    if (voiced) {
      this.setPhase('speaking');
      await this.speak(reply, () => {
        tFirstAudio = Date.now();
        this.gesture.go(); // жест — вместе с первым звуком
      });
    }
    // Текстовый ход — жест сразу; голос без звука (ошибка TTS) — жест не теряем.
    if (!this.canceled) this.gesture.go();
    const tEnd = Date.now(); // [LATENCY]
    console.log(
      `[LATENCY] BLOCKING${voiced ? '' : ' (text-only)'} — llmFull: ${tLlm - t0}ms | ` +
        `TTFA(produce): ${tFirstAudio ? tFirstAudio - t0 : 0}ms | ` +
        `produce total: ${tEnd - t0}ms`,
    );
    return {
      text: reply,
      responseMessages: result.responseMessages.length
        ? result.responseMessages
        : [{ role: 'assistant', content: reply }],
    };
  }

  // TextChunker выделяет фразы из потока LLM. TtsSession синтезирует их
  // с опережением и выдаёт фрагменты PCM по порядку. При обрыве потока
  // переходим к повторному запросу только до отправки первого звука.
  private async streamReply(): Promise<AgentTurnResult> {
    const chunker = new TextChunker(CFG.tts.chunking);
    // Живой срез "[Имя]:"-мимикрии из начала стрима (UI-дельты и озвучка); финальный
    // текст для контекста дополнительно нормализует handleUserText.
    const labelFilter = new LeadingLabelFilter();
    // Теги жестов ([wave]): вырезаем из дельт (UI и озвучка), тег лишь взводит
    // жест — запуск с первым аудио-чанком хода, синхронно с голосом.
    const gestureFilter = new GestureTagFilter((tag) => this.gesture.arm(tag));
    let assembled = '';

    const t0 = Date.now(); // [LATENCY]
    let tFirstToken = 0;
    let tFirstChunk = 0;
    let tFirstAudio = 0;
    let chunkCount = 0;

    // Стриминговая TTS-сессия: порядок фрагментов, lookahead и бэкпрешер — внутри неё;
    // onAudio = эмит чанка в renderer (индекс ставит emitAudio, контракт без изменений).
    // onError — ошибка синтеза чанка («не настроен» / сеть / провайдер) → модалка в UI
    // (emitPipelineError оставляет одну модалку на ход).
    const tts = createTtsSession({
      signal: this.signal,
      onAudio: (audio) => {
        if (!tFirstAudio) {
          tFirstAudio = Date.now(); // [LATENCY] первый фрагмент звука
          this.gesture.go(); // жест по тегу — вместе с первым звуком хода
        }
        this.emitAudio(audio);
      },
      onError: (e) => this.emitPipelineError('tts', e),
      lookahead: CFG.tts.lookahead,
      minChunkBytes: CFG.tts.streamMinChunkBytes,
    });

    const speakChunk = (chunkText: string): void => {
      const text = sanitizeForTTS(chunkText);
      if (!text) return;
      if (!tFirstChunk) tFirstChunk = Date.now(); // [LATENCY]
      chunkCount++; // [LATENCY]
      void tts.push(text); // синтез и эмит — внутри сессии (бэкпрешер по lookahead)
    };

    this.setPhase('thinking');
    const toolHandlers = this.toolHandlers();
    // Проговаривание тулов: у voiced-тулов модель кладёт фразу «что я делаю»
    // в параметр voice_note. Озвучиваем её, ТОЛЬКО если модель не проговорила преамбулу
    // текстом сама (GPT-класс соблюдает toolsOutro, flash-lite шлёт голый вызов) —
    // детерминированный гейт по факту текста в текущем шаге, без кооперации модели.
    // Максимум одна фраза на шаг (параллельные вызовы не дают очередь филлеров).
    let stepTextLen = 0; // непробельные символы преамбулы текущего шага
    let stepNoteSpoken = false;
    let streamError: unknown = null;
    let result: AgentTurnResult = { text: '', responseMessages: [] };
    try {
      result = await runAgentTurn(
        this.turnContext(),
        {
          onTextDelta: (delta) => {
            if (!tFirstToken) tFirstToken = Date.now(); // [LATENCY]
            const piece = gestureFilter.feed(labelFilter.feed(delta));
            if (!piece) return; // голова стрима копится в фильтрах — метка/тег ли это
            assembled += piece;
            stepTextLen += piece.replace(/\s/g, '').length;
            this.emit({ type: 'textDelta', piece });
            for (const c of chunker.push(piece)) speakChunk(c);
          },
          onToolCall: (info) => {
            // Договорить преамбулу ДО исполнения инструмента: флашим накопленный текст
            // шага в TTS, чтобы он звучал во время работы инструмента и второго запроса
            // к LLM (маскировка паузы), а не слипался с основным ответом. Чанкер сам по
            // себе держит последнее предложение шага в буфере (нет завершающего пробела
            // перед tool-call) — поэтому флашим явно на границе шага.
            for (const c of chunker.flush()) speakChunk(c);
            // Голый вызов без преамбулы (порог 2 символа — отсечь случайный мусор
            // стрима) → озвучить voice_note. Фраза идёт ТОЛЬКО в TTS: ни в textDelta,
            // ни в assembled/сессию (в персисте она остаётся лишь внутри args вызова).
            if (stepTextLen < 2 && !stepNoteSpoken && getTool(info.name)?.voiceNote) {
              const note = (info.args as Record<string, unknown> | null | undefined)?.[
                VOICE_NOTE_PARAM
              ];
              if (typeof note === 'string' && note.trim()) {
                stepNoteSpoken = true;
                const spoken = note.trim().slice(0, 200); // кап от разгула длины
                speakChunk(spoken);
                // Для напоминания в результате тула (хук spokenNote в buildTurnTools).
                this.spokenNotes.set(info.id, spoken);
              }
            }
            toolHandlers.onToolCall?.(info);
          },
          onToolResult: (info) => {
            // Граница шага цикла: следующая генерация — с чистого листа гейта.
            stepTextLen = 0;
            stepNoteSpoken = false;
            toolHandlers.onToolResult?.(info);
          },
        },
        {
          maxTokens: CFG.llm.maxTokens,
          signal: this.signal,
          tools: this.buildTurnTools(),
          sessionId: this.sessionId,
        },
      );
    } catch (e) {
      streamError = e;
    }
    const tLlmDone = Date.now(); // [LATENCY]
    if (!this.canceled) {
      // Недосказанная голова фильтра (стрим кончился, метка так и не сложилась) —
      // это обычный текст, отдаём его в UI/озвучку.
      const tail = gestureFilter.feed(labelFilter.flush()) + gestureFilter.flush();
      if (tail) {
        assembled += tail;
        this.emit({ type: 'textDelta', piece: tail });
        for (const c of chunker.push(tail)) speakChunk(c);
      }
      for (const c of chunker.flush()) speakChunk(c);
    }

    await tts.end(); // все чанки синтезированы и отправлены по порядку

    console.log(
      `[LATENCY] STREAMING — firstToken: ${tFirstToken ? tFirstToken - t0 : 0}ms | ` +
        `firstChunk: ${tFirstChunk ? tFirstChunk - t0 : 0}ms | ` +
        `TTFA(produce): ${tFirstAudio ? tFirstAudio - t0 : 0}ms | ` +
        `llmFull: ${tLlmDone - t0}ms | chunks: ${chunkCount}`,
    );

    // Отмена (Stop/barge-in) — отдаём собранное (транскрипт из result, если есть).
    if (this.canceled) {
      this.gesture.reset();
      return { text: assembled.trim(), responseMessages: result.responseMessages };
    }
    // Стрим умер, не дав ни звука → пусть вызывающий откатится на блокирующий путь (он
    // заново сгенерирует ответ и сам разберёт его теги — взведённый здесь жест снимаем).
    if (streamError && !this.speaking) {
      this.gesture.reset();
      throw streamError;
    }
    // Звука в ходе так и не было (TTS не дал ни фрагмента) — взведённый жест не теряем.
    this.gesture.go();
    // Если часть ответа уже прозвучала, повторный запрос озвучил бы её дважды.
    // Показываем ошибку и сохраняем полученную часть ответа в истории.
    // Об ошибках синтеза сообщает onError сессии TTS.
    if (streamError) this.emitPipelineError('llm', streamError);
    return { text: result.text || assembled.trim(), responseMessages: result.responseMessages };
  }

  // Синтезировать `text` и эмитнуть один чанк. onProduced() — момент готовности
  // синтеза (для [LATENCY]-замера). На ошибке — модалка в UI; текст
  // ответа при этом остаётся в чате/истории, ход закрывается штатно.
  private async speak(text: string, onProduced?: () => void): Promise<void> {
    const clean = sanitizeForTTS(text);
    if (!clean) return;
    try {
      const audio = await synthesizeSpeech(clean, this.signal);
      onProduced?.();
      this.emitAudio(audio);
    } catch (e) {
      if (this.canceled) return; // отмена — не ошибка
      console.error('[Agent] TTS error:', e);
      this.emitPipelineError('tts', e);
    }
  }

  // Сигнал отмены текущего хода (для adapters LLM/TTS).
  private get signal(): AbortSignal | undefined {
    return this.abortController?.signal;
  }

  // Способности активного LLM-провайдера — вход единой функции доступности тулов
  // (availableTools). Отсутствие активного провайдера → нет ни tools, ни vision.
  // supportsTools default-on (флаг пишется в конфиг только если булев); vision — только
  // при явном true.
  private llmCapabilities(): LlmCapabilities {
    const provider = getActiveProvider('llm');
    const tools = provider !== null && provider.supportsTools !== false;
    const vision = tools && provider?.supportsVision === true;
    return { tools, vision };
  }

  /**
   * Умеет ли активная LLM принимать картинки (фото из мессенджеров). Гейт ТОЛЬКО по
   * supportsVision, БЕЗ требования тулов (в отличие от llmCapabilities().vision): image-часть
   * в user-сообщении function-calling не требует — это гейт vision-ИНСТРУМЕНТОВ, не входа.
   * Зовёт вотчер через пробу agent/incoming.ts перед скачиванием фото.
   */
  visionAvailable(): boolean {
    return getActiveProvider('llm')?.supportsVision === true;
  }

  /**
   * Доступные в ходе инструменты — ЕДИНЫЙ источник для набора тулов
   * (buildTurnTools), сегментов системного промпта (refreshContext) и заметок хода.
   * Пересечение условий: function calling, зрение (vision-тулы), распознавание говорящих
   * (speaker-тулы) и ручные настройки Settings → Tools. Всё читается per-вызов —
   * переключения применяются со следующего хода без рестарта.
   */
  private availableTools(caps: LlmCapabilities = this.llmCapabilities()): Set<string> {
    return resolveAvailableTools({
      tools: caps.tools,
      vision: caps.vision,
      speaker: isSpeakerIdEnabled(),
      userAllows: builtinToolsUserFilter(),
    });
  }

  // Диагностика: при каждой пересборке промпта — какие встроенные тулы недоступны
  // (выключены в Settings → Tools, нет зрения у модели, выключено распознавание говорящих).
  // По логу видно, с каким набором шли следующие ходы.
  private logToolAvailability(caps: LlmCapabilities, available: ReadonlySet<string>): void {
    if (!caps.tools) {
      console.log('[Agent] tools: function calling is off for the active LLM — no tools');
      return;
    }
    const builtin = builtinToolNames();
    const missing = builtin.filter((n) => !available.has(n));
    console.log(
      `[Agent] tools: built-in available ${builtin.length - missing.length}/${builtin.length}` +
        (missing.length ? `, not available: ${missing.join(', ')}` : '') +
        `, vision: ${caps.vision ? 'on' : 'off'}`,
    );
  }

  /** Доступен ли тул в ходе (проба для вотчера и API-сервера — agent/incoming.ts). */
  isToolAvailable(name: string): boolean {
    return this.availableTools().has(name);
  }

  // Инструменты текущего хода: пусто, если активный LLM-провайдер не поддерживает
  // function-calling — тогда цикл деградирует в обычный ответ. Остальные условия
  // (зрение, распознавание говорящих, Settings → Tools) — в availableTools.
  private buildTurnTools(): ToolSet | undefined {
    const caps = this.llmCapabilities();
    if (!caps.tools) return undefined;
    let available = this.availableTools(caps);
    // For external/unattended turns (API, group chats), intersect with explicit restrictive allowlist.
    if (this.turnAllowedTools !== null) {
      available = new Set([...available].filter((name) => this.turnAllowedTools!.has(name)));
    }
    return buildToolSet({
      available,
      vision: caps.vision,
      approve: this.approveToolCall,
      spokenNote: (id) => this.spokenNotes.get(id),
    });
  }

  // Колбэки разбора tool-call/tool-result → эмит событий toolCall для чипов в UI.
  // label берём из метаданных инструмента (speakLabel), иначе — имя.
  private toolHandlers(): Pick<AgentTurnHandlers, 'onToolCall' | 'onToolResult'> {
    const labelOf = (name: string): string => getTool(name)?.speakLabel ?? name;
    return {
      onToolCall: ({ id, name }) =>
        this.emit({ type: 'toolCall', id, name, label: labelOf(name), status: 'running' }),
      onToolResult: ({ id, name, ok }) =>
        this.emit({
          type: 'toolCall',
          id,
          name,
          label: labelOf(name),
          status: ok ? 'done' : 'error',
        }),
    };
  }

  /**
   * Показать пользователю ошибку пайплайна: событие error → глобальная
   * модалка в renderer. Вид различается по instanceof ProviderNotConfiguredError
   * («настрой модуль в Modules», module берём из самой ошибки — точнее, чем стадия)
   * против остальных (тело ошибки как есть). Одна модалка на ход: первая ошибка
   * каскада выигрывает — «не плодим окна», когда упало несколько стадий/чанков.
   */
  private emitPipelineError(module: ModuleId, e: unknown): void {
    if (this.pipelineErrorEmitted) return;
    this.pipelineErrorEmitted = true;
    if (e instanceof ProviderDisabledError) {
      // Модуль выключен свитчером — модалка с кнопкой включения.
      this.emit({ type: 'error', module: e.module, kind: 'disabled', message: e.message });
    } else if (e instanceof ProviderNotConfiguredError) {
      this.emit({ type: 'error', module: e.module, kind: 'not-configured', message: e.message });
    } else {
      this.emit({
        type: 'error',
        module,
        kind: 'provider',
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // --- управление воспроизведением хода ---
  private beginTurn(): void {
    this.turnId++;
    this.turnNote = null; // снять эфемерную заметку-сигнал прошлого хода
    this.speakerTurnNote = null; // и заметку говорящего — живёт один ход
    this.profileTurnNote = null; // и наджу знакомства — тоже одноразовая
    this.speaking = false;
    this.chunkIndex = 0;
    this.spokenNotes.clear(); // заметки voice_note прошлого хода
    this.canceled = false;
    this.pipelineErrorEmitted = false; // новый ход — модалка ошибки снова разрешена
    this.rejectPendingApprovals(); // чистый старт — на всякий случай снять остатки
    this.abortController = new AbortController();
    this.clearPlaybackTimer();
    this.playbackResolve = null;
    this.armWatchdog(); // предохранитель фазы думает/инструмент
  }

  private emitAudio(audio: TTSResult, interactionStartedAt?: number): void {
    if (this.canceled) return; // ход отменён — звук в renderer не шлём
    if (!this.speaking) {
      this.speaking = true;
      this.setPhase('speaking');
    }
    this.emit({
      type: 'audioChunk',
      chunk: {
        data: audio.data,
        format: audio.format,
        sampleRate: audio.sampleRate,
        turnId: this.turnId,
        ...(this.chunkIndex === 0 && interactionStartedAt !== undefined
          ? { interactionStartedAt }
          : {}),
        index: this.chunkIndex++,
      },
    });
  }

  // Дождаться окончания воспроизведения озвучки хода в renderer. Если в ходе не
  // было звука — мгновенно. Иначе эмитим speechEnd и ждём playbackDone (с
  // бэкстоп-таймаутом против потери ack).
  private finishSpeaking(): Promise<void> {
    // Дальше — ожидание воспроизведения со СВОИМ бэкстопом (PLAYBACK_ACK_TIMEOUT_MS);
    // watchdog фазы хода тут снимаем, чтобы он не оборвал долгую озвучку.
    this.clearWatchdog();
    if (this.canceled) return Promise.resolve(); // аудио сброшено в renderer — ack не ждём
    if (!this.speaking) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.playbackResolve = resolve;
      this.emit({ type: 'speechEnd', turnId: this.turnId });
      this.playbackTimer = setTimeout(() => {
        console.warn('[Agent] playbackDone ack timed out — unblocking turn');
        this.resolvePlayback();
      }, PLAYBACK_ACK_TIMEOUT_MS);
    });
  }

  private resolvePlayback(): void {
    this.clearPlaybackTimer();
    const resolve = this.playbackResolve;
    this.playbackResolve = null;
    resolve?.();
  }

  private clearPlaybackTimer(): void {
    if (this.playbackTimer) {
      clearTimeout(this.playbackTimer);
      this.playbackTimer = null;
    }
  }

  // --- watchdog фазы хода ---
  private armWatchdog(): void {
    this.clearWatchdog();
    this.turnWatchdog = setTimeout(() => this.onWatchdogFire(), CFG.tools.turnStallTimeoutMs);
  }

  // Сбросить таймер (re-arm), но только если он уже взведён — иначе события в
  // простое (snapshot/providers) его не поднимут.
  private bumpWatchdog(): void {
    if (this.turnWatchdog) this.armWatchdog();
  }

  private clearWatchdog(): void {
    if (this.turnWatchdog) {
      clearTimeout(this.turnWatchdog);
      this.turnWatchdog = null;
    }
  }

  // Ход не двигался дольше turnStallTimeoutMs. Если ждём решения пользователя по
  // approval — это легитимное ожидание (не зависание), просто перевзводим таймер.
  // Иначе форсим отмену хода — abort инструмента/стрима + разблокировка busy.
  private onWatchdogFire(): void {
    this.turnWatchdog = null;
    if (!this.isProcessing) return;
    if (this.pendingApprovals.size > 0) {
      this.armWatchdog();
      return;
    }
    console.warn(`[Agent] turn stalled >${CFG.tools.turnStallTimeoutMs}ms — forcing cancel`);
    this.cancel();
    // В отличие от Stop в Home, у watchdog нет локального вызова audioBus.stop().
    if (this.speaking) this.emit({ type: 'speechCancel', turnId: this.turnId });
  }

  private setPhase(phase: TurnPhase): void {
    this.phase = phase;
    this.emit({
      type: 'status',
      phase,
      turnId: this.turnId,
      reacting: this.interactionId !== undefined,
    });
    // Простой наступил → разбудить очередь внешних (watcher) ходов. Транскрибация без
    // isProcessing тоже держит «не простой» (waitUntilReady смотрит на фазу) — локальный голос
    // приоритетнее: его STT-ход не перехватывается внешним.
    if (phase === 'idle') this.notifyReady();
  }
}

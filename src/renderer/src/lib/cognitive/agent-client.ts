// ============================================
// AGENT CLIENT — голосовой ввод и воспроизведение в окне Home
// ============================================
// Оркестратор работает в main. Клиент Home управляет микрофоном, VAD,
// клавишами PTT и воспроизведением TTS. Команды идут через window.electronAgent,
// события хода приходят по каналу agent:event.
//
// По audioChunk добавляем фрагменты в очередь audio-bus. После speechEnd
// ждём опустошения очереди и отвечаем playbackDone для того же turnId.
// Из status и providers вместе с состоянием микрофона получаем AssistantStatus.
// Реплики и результаты инструментов передаём в useSessionStore. Для внешних
// сообщений main сам пишет историю, поэтому передаём признак persisted.
// Ошибки пайплайна передаём в onPipelineError.

import { COGNITIVE_CONFIG as CFG, type VoiceMode } from './config';
import { VoiceInput, type CaptureSource, type MicState } from './voice-input';
import * as audioBus from '../audio-bus';
import { getTrayLabels, onTrayLabelsChanged } from '../tray-labels';
import { utils } from '@ricky0123/vad-web';

// Типы контракта выводим из API на window (единый источник — preload/api/agent.ts),
// чтобы не дублировать форму событий и не разъезжаться (как useSessionStore с
// window.electronSession).
type AgentEvent = Parameters<Parameters<typeof window.electronAgent.onEvent>[0]>[0];
type AgentAudioChunk = Extract<AgentEvent, { type: 'audioChunk' }>['chunk'];
/** Доступность модуля пайплайна (тристейт) — из контракта события providers. */
export type ModuleAvailability = Extract<AgentEvent, { type: 'providers' }>['llm'];

/** Карта доступности модулей пайплайна — для статусов/перехватчиков в UI. */
export interface ModulesAvailability {
  llm: ModuleAvailability;
  stt: ModuleAvailability;
  tts: ModuleAvailability;
}

export type AssistantStatus =
  | 'standby' // микрофон выключен, пайплайн свободен
  | 'ready' // микрофон включён, ждём реплику
  | 'no-provider' // не настроен LLM (бадж NOT CONFIGURED только про LLM)
  | 'llm-disabled' // LLM выключен свитчером (бадж TURNED OFF; клик — модалка с включением)
  | 'transcribing' // STT обрабатывает голос
  | 'thinking' // ждём LLM
  | 'speaking' // идёт озвучка
  | 'mic-error'; // ошибка микрофона/VAD

/** Строгость barge-in (выводим из API настроек — единый источник). */
export type BargeInSensitivity = Awaited<
  ReturnType<typeof window.electronSettings.getVoiceBargeIn>
>['sensitivity'];

/** Вызов инструмента для чипа в UI (выводим из контракта события — единый источник). */
export type ToolCallInfo = Omit<Extract<AgentEvent, { type: 'toolCall' }>, 'type'>;

/** Одна запись транскрипта хода (assistant|tool) — для персиста сессии. */
export type TurnRecord = Extract<AgentEvent, { type: 'assistantTurn' }>['records'][number];

/** Ошибка пайплайна STT/LLM/TTS для глобальной модалки (выводим из контракта события). */
export type PipelineError = Omit<Extract<AgentEvent, { type: 'error' }>, 'type'>;

export interface AgentClientCallbacks {
  onStatusChange?: (status: AssistantStatus, reacting: boolean) => void;
  /** Карта доступности модулей (тристейт) — статусы и перехватчики UI. */
  onModulesChange?: (modules: ModulesAvailability) => void;
  onMicStateChange?: (state: MicState) => void;
  onMicModeChange?: (mode: VoiceMode) => void;
  onTranscript?: (text: string) => void;
  /** Дельта текста ответа текущего хода — живой черновик стрима в ChatPage. */
  onTextDelta?: (piece: string) => void;
  /** Черновик стрима устарел (блокирующий фолбэк генерирует ответ заново) — очистить. */
  onTextReset?: () => void;
  /** Загружены/изменены настройки barge-in — отразить в UI (SettingsPage). */
  onBargeInChange?: (enabled: boolean, sensitivity: BargeInSensitivity) => void;
  /**
   * Mute озвучки изменился: восстановление из настроек на старте или
   * переключение из трея — отразить во всех UI-поверхностях (ChatPage/Home).
   */
  onMutedChange?: (muted: boolean) => void;
  /** Вызов инструмента агентом (чип tool-call в чате). */
  onToolCall?: (info: ToolCallInfo) => void;
  /** Ошибка пайплайна (STT/LLM/TTS) — показать глобальную модалку. */
  onPipelineError?: (error: PipelineError) => void;
}

/** Источник ввода реплики — пробрасывается в persist сессии. */
type UserMessage = Extract<AgentEvent, { type: 'userMessage' }>;
export type MessageVia = UserMessage['via'];

/** Приёмник событий диалога для слоя сессий (useSessionStore) — как прежде. */
export interface SessionSink {
  // source — метка внешнего канала (watcher): 'Telegram' и т.п.; бейдж в History.
  // persisted: реплика УЖЕ записана в файл main'ом (watcher-ход) — показать, но НЕ писать
  // (один писатель на ход, без двойной записи).
  onUserMessage?: (event: UserMessage) => void;
  /** Сброс сессии по команде /new из внешнего канала: обнулить currentSessionId. */
  onSessionReset?: () => void;
  /**
   * Усыновление сессии: main завёл сессию для watcher-хода (или отдал зеркало в снапшоте
   * attach) — принять её как currentSessionId, чтобы разговор не форкнулся.
   */
  onSessionAdopted?: (id: string) => void;
  /** Транскрипт хода ассистента (assistant + tool записи) — персистится по порядку. */
  onAssistantTurn?: (records: TurnRecord[], persisted?: boolean) => void;
  /**
   * Контекст сжат компакцией — дописать чекпойнт-резюме в .jsonl. main
   * не владеет currentSessionId, поэтому запись идёт отсюда (тем же путём, что и
   * реплики, в одной очереди — чтобы чекпойнт встал ПОСЛЕ сообщений хода).
   */
  onCompacted?: (summary: string, meta: { replaces: number; model: string }) => void;
}

export class AgentClient {
  micState: MicState = 'off';

  private readonly callbacks: AgentClientCallbacks;
  private sessionSink: SessionSink = {};
  private readonly voice: VoiceInput;
  private readonly offEvent: () => void;
  private offTrayCommand: (() => void) | null = null;
  private offTrayLabels: (() => void) | null = null;

  // Локальное состояние для составления статуса (фаза хода — из main, micState —
  // отсюда, доступность модулей — из события providers; тристейт).
  // TTS клиенту не нужен (его перехватчики читают карту из useAssistantStore).
  private phase: 'idle' | 'transcribing' | 'thinking' | 'speaking' = 'idle';
  private llmAvailability: ModuleAvailability = 'not-configured';
  private sttAvailability: ModuleAvailability = 'not-configured';
  private muted = false;
  private suspended = false;
  private resumeMicAfterSuspend = false;
  // Barge-in (ALWAYS): фича вкл/выкл + строгость. Применяются к VoiceInput-гейту.
  private bargeInEnabled = false;
  private bargeInSensitivity: BargeInSensitivity = 'medium';
  // Кэш тогла wake word из main — только для глушения реакции «слушаю»
  // в ALWAYS; сам гейт адресации по имени целиком в main.
  private wakeWordEnabled = false;

  // Воспроизведение: цепочка enqueue гарантирует порядок чанков. playEpoch растёт
  // при отмене — чанки, уже стоящие в enqueueChain, обесцениваются и не играют.
  private enqueueChain: Promise<void> = Promise.resolve();
  private turnId = 0;
  private cancelledTurn: number | null = null;
  private reacting = false;

  // Спекулятивный ранний STT: id активной спекуляции текущего
  // сегмента. Выставляется выстрелом, снимается отменой или финальной репликой
  // (та забирает id в meta.prefetchId — main отдаст готовый/летящий транскрипт).
  private specSeq = 0;
  private specId: string | null = null;

  constructor(callbacks: AgentClientCallbacks = {}) {
    this.callbacks = callbacks;

    // Вторичные окна (companion, approval, chat) грузят ТОТ ЖЕ бандл (main.tsx
    // статически импортирует App → этот стор → конструктор AgentClient выполняется и
    // в них). Мозг им не нужен. Инстанс делаем ИНЕРТНЫМ: без attach (КРИТИЧНО — иначе
    // attach из вторичного окна перехватит clientWebContents у Home, а при закрытии
    // того окна его webContents уничтожится и обнулит clientWebContents → события Home
    // оборвутся на полуходе: звук молчит, ход виснет, в историю не пишется), без
    // подписки на события, микрофона и PTT-клавиш. Только окно Home (без ?mode) ведёт
    // мозг; окно чата — зеркало, его команды исполняет Home.
    const mode = new URLSearchParams(window.location.search).get('mode');
    const isSecondaryWindow = mode === 'companion' || mode === 'approval' || mode === 'chat';
    if (isSecondaryWindow) {
      this.voice = new VoiceInput();
      this.offEvent = () => undefined;
      return;
    }

    // Приостанавливаем общий AudioContext после периода тишины.
    audioBus.setIdleSuspendDelay(CFG.audio.idleSuspendMs);
    // Запас перед первым фрагментом потока TTS и после разрыва очереди.
    audioBus.setStartupLead(CFG.audio.startupLeadMs);

    this.voice = new VoiceInput({
      onUtterance: (audio, source) => this.sendUtterance(audio, source),
      onStateChange: (s) => {
        this.micState = s;
        // Wake word может скрыть внимание от аватара. Для приоритета
        // пользователя используем непосредственно состояние записи.
        if (s === 'listening' && this.reacting) this.stopPlayback();
        window.electronAgent.reportInput('voice', s === 'listening');
        // Начало захвата речи (ALWAYS-онсет / PTT-нажатие / one-shot) — прогреваем
        // соединения к провайдерам заранее: к концу реплики
        // TLS уже тёплый. Троттлинг per-origin — в main.
        if (s === 'listening') window.electronAgent.warmup();
        this.refreshListenAttention();
        this.callbacks.onMicStateChange?.(s);
        this.reportTrayState();
        this.emitStatus();
      },
      onBargeIn: () => this.onBargeInDetected(),
      onSpeculativeUtterance: (audio) => this.sendSpeculativeUtterance(audio),
      onSpeculativeCancel: () => this.cancelSpeculation(),
    });

    window.addEventListener('keydown', this.handlePttKeyDown);
    window.addEventListener('keyup', this.handlePttKeyUp);

    // Подписка на события хода ДО attach, чтобы поймать снапшот состояния.
    this.offEvent = window.electronAgent.onEvent((e) => this.onEvent(e));
    void window.electronAgent.attach();
    void this.loadBargeInSettings();
    void this.loadWakeWordSetting();

    // Трей: команды меню (toggleMic/toggleMute/setMode) + начальный
    // репорт состояния для галочек. Только окно Home — вторичные окна вышли раньше.
    // Подписи меню едут тем же репортом (локализация трея): смена языка UI —
    // повод отрепортить заново (initUiLanguage на старте тоже её вызывает).
    this.offTrayCommand = window.electronTray.onCommand((command) => {
      if (command.type === 'toggleMic') void this.toggleMic();
      else if (command.type === 'setMic') {
        if (!command.enabled && this.voice.enabled) void this.toggleMic();
        else if (command.enabled && !this.voice.enabled) void this.toggleMic();
      } else if (command.type === 'pttTrigger') {
        void this.captureOnce();
      } else if (command.type === 'toggleMute') this.setMuted(!this.muted);
      else void this.setMicMode(command.mode);
    });
    this.offTrayLabels = onTrayLabelsChanged(() => this.reportTrayState());
    this.reportTrayState();
    void this.loadMicModeSetting();
    void this.loadMutedSetting();

    if (CFG.voice.autoStart) this.voice.enable().catch((e) => this.micError(e));
    console.log('[AgentClient] Online. I/O client for main brain.');
  }

  get micMode(): VoiceMode {
    return this.voice.mode;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.handlePttKeyDown);
    window.removeEventListener('keyup', this.handlePttKeyUp);
    this.offEvent();
    this.offTrayCommand?.();
    this.offTrayLabels?.();
    void this.voice.disable().catch(() => undefined);
  }

  // ----------------------------------------------------------- события из main
  private onEvent(event: AgentEvent): void {
    switch (event.type) {
      case 'status':
        this.turnId = event.turnId;
        this.phase = event.phase;
        this.reacting = !!event.reacting;
        this.updateBargeInArming(); // взвести/снять гейт по фазе (speaking ↔ прочее)
        this.emitStatus();
        break;
      case 'providers':
        this.llmAvailability = event.llm;
        this.sttAvailability = event.stt;
        this.callbacks.onModulesChange?.({ llm: event.llm, stt: event.stt, tts: event.tts });
        this.emitStatus();
        break;
      case 'muted':
        // Авто-снятие Mute в main (появился активный TTS):
        // main уже записал персист — обновляем только состояние и поверхности.
        this.muted = event.muted;
        this.callbacks.onMutedChange?.(event.muted);
        this.reportTrayState();
        break;
      case 'transcript':
        this.callbacks.onTranscript?.(event.text);
        break;
      case 'userMessage':
        this.sessionSink.onUserMessage?.(event);
        break;
      case 'sessionReset':
        this.sessionSink.onSessionReset?.();
        break;
      case 'sessionId':
        // null = у main сессии нет — currentSessionId renderer'а не трогаем.
        if (event.id) this.sessionSink.onSessionAdopted?.(event.id);
        break;
      case 'assistantTurn':
        this.sessionSink.onAssistantTurn?.(event.records, event.persisted);
        break;
      case 'compacted':
        this.sessionSink.onCompacted?.(event.summary, {
          replaces: event.replaces,
          model: event.model,
        });
        break;
      case 'textDelta':
        // Живой черновик ответа по мере стрима LLM (ChatPage).
        this.callbacks.onTextDelta?.(event.piece);
        break;
      case 'textReset':
        this.callbacks.onTextReset?.();
        break;
      case 'toolCall':
        this.callbacks.onToolCall?.({
          id: event.id,
          name: event.name,
          label: event.label,
          status: event.status,
        });
        break;
      case 'audioChunk':
        this.enqueueAudio(event.chunk);
        break;
      case 'speechCancel':
        if (event.turnId === this.turnId && event.turnId !== this.cancelledTurn)
          this.stopPlayback();
        break;
      case 'speechEnd':
        this.finishPlayback(event.turnId);
        break;
      case 'error':
        // Ошибка пайплайна — в глобальную модалку (useAssistantStore).
        console.error(`[AgentClient] pipeline error (${event.module}):`, event.message);
        this.callbacks.onPipelineError?.({
          module: event.module,
          kind: event.kind,
          message: event.message,
        });
        break;
    }
  }

  // Поставить синтезированный чанк в gapless-очередь строго по порядку прихода.
  private enqueueAudio(chunk: AgentAudioChunk): void {
    // В IPC мог оставаться фрагмент, отправленный до того, как Stop дошёл до main.
    if (chunk.turnId !== this.turnId || chunk.turnId === this.cancelledTurn) return;
    // Uint8Array → отдельный ArrayBuffer (audio-bus ждёт ArrayBuffer).
    const buffer = new ArrayBuffer(chunk.data.byteLength);
    new Uint8Array(buffer).set(chunk.data);
    const epoch = audioBus.playbackEpoch();
    this.enqueueChain = this.enqueueChain
      .then(() => {
        // Отмена между приходом чанка и его очередью — не проигрываем.
        if (epoch !== audioBus.playbackEpoch()) return;
        return audioBus.enqueue({
          interactionStartedAt: chunk.interactionStartedAt,
          turnId: chunk.turnId,
          index: chunk.index,
          analyze: chunk.analyze,
          data: buffer,
          format: chunk.format,
          sampleRate: chunk.sampleRate,
        });
      })
      .catch((e) => console.error('[AgentClient] enqueue error:', e));
  }

  /**
   * Отмена текущего хода (Stop / barge-in). Мгновенно глушим воспроизведение
   * локально (отзывчивость), затем просим main оборвать LLM/TTS и закрыть ход
   * (уже сгенерированный текст он сохранит как ответ). Безопасно звать вне хода.
   */
  cancel(): void {
    this.stopPlayback();
    window.electronAgent.cancel();
  }

  private stopPlayback(): void {
    this.cancelledTurn = this.turnId;
    audioBus.stop(); // глушит запланированные источники и сбрасывает флаг isSpeaking
    this.enqueueChain = Promise.resolve();
  }

  private isBusy(): boolean {
    return this.phase !== 'idle';
  }

  // Конец озвучки хода: дождаться, пока всё запланированное доиграет, затем
  // подтвердить main — он закроет ход.
  private finishPlayback(turnId: number): void {
    if (turnId !== this.turnId || turnId === this.cancelledTurn) return;
    const epoch = audioBus.playbackEpoch();
    void this.enqueueChain
      .then(() => {
        if (epoch !== audioBus.playbackEpoch()) return;
        audioBus.finishSpeech(turnId);
        return audioBus.whenDrained();
      })
      .then(() => window.electronAgent.playbackDone(turnId));
  }

  // ------------------------------------------------------------------- команды
  // attachmentIds — id вложений из agent:pickAttachments: реплика
  // может состоять из одних вложений (текст пустой), main соберёт ход сам.
  async sendText(text: string, attachmentIds?: string[]): Promise<void> {
    if (this.suspended) return;
    const trimmed = text.trim();
    const ids = attachmentIds?.length ? attachmentIds : undefined;
    if (!trimmed && !ids) return;
    if (this.reacting) this.stopPlayback();
    await window.electronAgent.sendText(trimmed, ids);
  }

  // VAD отдал реплику → WAV-кодируем (vad-web utils) и шлём байты в main с тегом
  // источника захвата (wake-word гейт по имени фильтрует только 'always'-захваты и
  // живёт целиком в main; клиент держит лишь кэш тогла enabled — для глушения
  // реакции «слушаю»).
  private sendUtterance(audio: Float32Array, source: CaptureSource): void {
    // Спекуляция текущего сегмента: передаём её id — main достанет
    // готовый/летящий транскрипт вместо нового STT-вызова. PTT приходит без спекуляций.
    const prefetchId = this.specId;
    this.specId = null;
    // encodeWAV(samples, format=1 PCM, sampleRate, numChannels, bitDepth=16).
    const wav = utils.encodeWAV(audio, 1, 16000, 1, 16);
    void window.electronAgent.utterance(
      new Uint8Array(wav),
      prefetchId ? { source, prefetchId } : { source },
    );
  }

  // Пауза внутри сегмента — отправить накопленный звук в STT заранее.
  // Гейты: агент занят (реплика всё равно отбросится isProcessing в main) или STT не
  // настроен (честную модалку покажет финальный путь) — спекулятивный вызов не жжём.
  private sendSpeculativeUtterance(audio: Float32Array): void {
    if (this.suspended || this.isBusy() || this.sttAvailability !== 'active') return;
    const id = `spec-${++this.specSeq}-${Date.now()}`;
    this.specId = id;
    const wav = utils.encodeWAV(audio, 1, 16000, 1, 16);
    window.electronAgent.sttPrefetch(id, new Uint8Array(wav));
  }

  // Речь после выстрела возобновилась / сегмент умер — спекуляция недействительна.
  private cancelSpeculation(): void {
    if (!this.specId) return;
    window.electronAgent.sttPrefetchCancel(this.specId);
    this.specId = null;
  }

  async toggleMic(): Promise<void> {
    if (this.suspended) return;
    try {
      await this.voice.toggle();
    } catch (e) {
      this.micError(e);
    }
  }

  async toggleMicMode(): Promise<void> {
    await this.setMicMode(this.voice.mode === 'ptt' ? 'always' : 'ptt');
  }

  /**
   * Установить режим прослушивания (тогл ControlBar и радио-пункты трея) с
   * персистом выбора между запусками. Повторная установка текущего
   * режима — no-op (клик по уже активному радио в меню трея).
   */
  async setMicMode(mode: VoiceMode): Promise<void> {
    if (this.suspended || this.voice.mode === mode) return;
    try {
      await this.voice.setMode(mode);
      this.callbacks.onMicModeChange?.(mode);
      this.updateBargeInArming(); // barge-in только в ALWAYS — пересчитать взвод
      this.reportTrayState();
      void window.electronSettings.setMicMode(mode); // персист (fire-and-forget)
    } catch (e) {
      this.micError(e);
    }
  }

  // Прочитать сохранённый режим прослушивания и применить (на старте клиента).
  // Мимо setMicMode — чтобы не переписывать в store только что прочитанное.
  private async loadMicModeSetting(): Promise<void> {
    try {
      const mode = await window.electronSettings.getMicMode();
      if (mode === this.voice.mode) return;
      await this.voice.setMode(mode);
      this.callbacks.onMicModeChange?.(mode);
      this.updateBargeInArming();
      this.reportTrayState();
    } catch (e) {
      console.error('[AgentClient] loadMicModeSetting failed:', e);
    }
  }

  // Состояние микрофона и озвучки для трея. Подписи передаём на языке
  // интерфейса полным набором, поскольку main заменяет их целиком.
  private reportTrayState(): void {
    window.electronTray.reportState({
      micOn: this.micState !== 'off',
      micMode: this.voice.mode,
      muted: this.muted,
      labels: getTrayLabels(),
    });
  }

  // Прочитать сохранённый Mute озвучки и применить (на старте клиента).
  // Мимо setMuted — чтобы не переписывать в store только что прочитанное. main свой
  // muted уже восстановил из store сам (оркестратор) — здесь только UI-состояние.
  private async loadMutedSetting(): Promise<void> {
    try {
      const muted = await window.electronSettings.getMuted();
      if (muted === this.muted) return;
      this.muted = muted;
      this.callbacks.onMutedChange?.(muted);
      this.reportTrayState();
    } catch (e) {
      console.error('[AgentClient] loadMutedSetting failed:', e);
    }
  }

  // --- Barge-in (ALWAYS): настройки + гейт ---
  /** Включить/выключить barge-in в ALWAYS (персист + применение к гейту). */
  setBargeInEnabled(enabled: boolean): void {
    this.bargeInEnabled = enabled;
    this.applyBargeInConfig();
    void window.electronSettings.setVoiceBargeIn({ enabled });
    this.callbacks.onBargeInChange?.(this.bargeInEnabled, this.bargeInSensitivity);
  }

  /** Сменить строгость barge-in (персист + применение к гейту). */
  setBargeInSensitivity(sensitivity: BargeInSensitivity): void {
    this.bargeInSensitivity = sensitivity;
    this.applyBargeInConfig();
    void window.electronSettings.setVoiceBargeIn({ sensitivity });
    this.callbacks.onBargeInChange?.(this.bargeInEnabled, this.bargeInSensitivity);
  }

  // Загрузить настройки barge-in из main и применить (на старте клиента).
  private async loadBargeInSettings(): Promise<void> {
    try {
      const s = await window.electronSettings.getVoiceBargeIn();
      this.bargeInEnabled = s.enabled;
      this.bargeInSensitivity = s.sensitivity;
      this.applyBargeInConfig();
      this.callbacks.onBargeInChange?.(s.enabled, s.sensitivity);
    } catch (e) {
      console.error('[AgentClient] loadBargeInSettings failed:', e);
    }
  }

  // Передать VoiceInput текущий пресет (или null, если фича выключена) и пересчитать взвод.
  private applyBargeInConfig(): void {
    this.voice.setBargeInConfig(
      this.bargeInEnabled ? CFG.voice.bargeIn[this.bargeInSensitivity] : null,
    );
    this.updateBargeInArming();
  }

  // Взвести гейт только когда фича вкл, режим ALWAYS и агент сейчас говорит.
  private updateBargeInArming(): void {
    if (this.bargeInEnabled && this.voice.mode === 'always' && this.phase === 'speaking') {
      this.voice.armBargeIn();
    } else {
      this.voice.disarmBargeIn();
    }
  }

  // Гейт сработал — перебиваем агента (как кнопка Stop/PTT-barge-in).
  private onBargeInDetected(): void {
    console.log('[AgentClient] barge-in detected → interrupting');
    this.cancel();
  }

  // --- Wake word × микрореакция «слушаю» ---
  // В ALWAYS с включённым wake word VAD детектит ЛЮБУЮ речь (в т.ч. фоновую, не
  // адресованную агенту), а адресность выясняется только после STT в main — если
  // наклонять голову на каждый детект, при фоновом разговоре она застрянет
  // наклонённой. Глушим ТОЛЬКО сигнал внимания для рендера; micState, индикаторы
  // ControlBar и логика захвата/отправки не меняются. PTT/one-shot не гейтятся.
  private suppressListenReaction(): boolean {
    return this.voice.mode === 'always' && this.wakeWordEnabled;
  }

  // Пересчитать сигнал «пользователь говорит» для рендера из текущего micState.
  private refreshListenAttention(): void {
    audioBus.setUserSpeaking(this.micState === 'listening' && !this.suppressListenReaction());
  }

  /**
   * Синхронизация тогла wake word (VoicePage): персист и валидация — на странице
   * через electronSettings, клиенту нужен только кэш флага для реакции «слушаю».
   */
  setWakeWordEnabled(enabled: boolean): void {
    this.wakeWordEnabled = enabled;
    this.refreshListenAttention(); // тогл могли щёлкнуть прямо во время речи
  }

  // Прочитать тогл wake word из main (на старте клиента).
  private async loadWakeWordSetting(): Promise<void> {
    try {
      const s = await window.electronSettings.getWakeWord();
      this.wakeWordEnabled = s.enabled;
      this.refreshListenAttention();
    } catch (e) {
      console.error('[AgentClient] loadWakeWordSetting failed:', e);
    }
  }

  async pttPress(): Promise<void> {
    if (this.suspended) return;
    if (!this.voice.enabled || this.voice.mode !== 'ptt') return;
    // PTT-barge-in: нажатие во время ответа агента перебивает его (Stop + захват).
    if (this.isBusy()) this.cancel();
    try {
      await this.voice.pttPress();
    } catch (e) {
      this.micError(e);
    }
  }

  async pttRelease(): Promise<void> {
    if (!this.voice.holding) return;
    try {
      await this.voice.pttRelease();
    } catch (e) {
      this.micError(e);
    }
  }

  async captureOnce(): Promise<void> {
    if (this.suspended) return;
    try {
      // One-shot хоткей во время ответа агента тоже перебивает (user-initiated).
      if (this.isBusy()) this.cancel();
      if (!this.voice.enabled) await this.voice.enable();
      await this.voice.captureOnce();
    } catch (e) {
      this.micError(e);
    }
  }

  setTyping(typing: boolean): void {
    audioBus.setUserTyping(typing);
    window.electronAgent.reportInput('home', typing);
  }

  // Пауза агента (редактирование положения модели): микрофоном рулим локально,
  // логику входов гейтит main (тоже сообщаем). Зеркалит прежний System2.setSuspended.
  async setSuspended(suspended: boolean): Promise<void> {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    void window.electronAgent.setSuspended(suspended);

    if (suspended) {
      this.resumeMicAfterSuspend = this.voice.enabled;
      if (this.voice.enabled) await this.voice.disable().catch(() => undefined);
      return;
    }

    const resumeMic = this.resumeMicAfterSuspend;
    this.resumeMicAfterSuspend = false;
    if (resumeMic) {
      try {
        await this.voice.enable();
      } catch (e) {
        this.micError(e);
      }
    }
  }

  /**
   * Включить/выключить озвучку ответов (глобальный Mute): применение к
   * мозгу + персист между запусками + синхронизация галочки трея и UI-поверхностей.
   */
  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    void window.electronAgent.setMuted(muted);
    void window.electronSettings.setMuted(muted); // персист (fire-and-forget)
    this.callbacks.onMutedChange?.(muted);
    this.reportTrayState();
  }

  setSessionSink(sink: SessionSink): void {
    this.sessionSink = sink;
  }

  /** Загрузить историю сессии в контекст main (main читает файл сам). */
  loadSession(id: string): void {
    void window.electronAgent.loadSession(id);
  }

  /** Сбросить диалог к чистому контексту (новая сессия). */
  resetConversation(): void {
    void window.electronAgent.reset();
  }

  /** Пересобрать системный промпт из AGENTS.md/USER.md (main читает напрямую). */
  async refreshContext(): Promise<void> {
    await window.electronAgent.refreshContext();
  }

  /** Перечитать готовность активных провайдеров всех модулей (статус no-provider). */
  async refreshProviders(): Promise<void> {
    await window.electronAgent.refreshProviders();
  }

  // --------------------------------------------------------------- статус/ошибки
  // Пока идёт ход, показываем фазу из main. В простое сначала проверяем LLM,
  // затем определяем standby или ready по состоянию микрофона. Доступность
  // STT и TTS проверяется отдельно при включении микрофона и озвучки.
  private composeStatus(): AssistantStatus {
    if (this.phase !== 'idle') return this.phase;
    if (this.llmAvailability === 'not-configured') return 'no-provider';
    if (this.llmAvailability === 'disabled') return 'llm-disabled';
    return this.micState === 'off' ? 'standby' : 'ready';
  }

  private emitStatus(status?: AssistantStatus): void {
    this.callbacks.onStatusChange?.(status ?? this.composeStatus(), this.reacting);
  }

  private micError(e: unknown): void {
    console.error('[AgentClient] Microphone/VAD error:', e);
    this.micState = 'off';
    window.electronAgent.reportInput('voice', false);
    this.callbacks.onMicStateChange?.('off');
    this.reportTrayState(); // галочка Microphone в трее — тоже снять
    this.emitStatus('mic-error');
  }

  // ------------------------------------------------------------- PTT-клавиша
  private readonly handlePttKeyDown = (e: KeyboardEvent): void => {
    if (e.code !== CFG.voice.pttKey || e.repeat || isTypingTarget(e.target)) return;
    if (this.voice.enabled && this.voice.mode === 'ptt') {
      e.preventDefault();
      void this.pttPress();
    }
  };

  private readonly handlePttKeyUp = (e: KeyboardEvent): void => {
    if (e.code !== CFG.voice.pttKey) return;
    if (this.voice.holding) {
      e.preventDefault();
      void this.pttRelease();
    }
  };
}

function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;
}

// ============================================
// INCOMING TURN ROUTER — вход внешних сообщений в оркестратор
// ============================================
// Вотчер мессенджеров и API-сервер передают сообщения через общий роутер.
// При старте ipc/agent.ts привязывает его к Orchestrator.handleIncomingMessage.
// Так источники сообщений могут вызывать оркестратор без циклических импортов.

/** Картинка входящего сообщения: уходит image-частью в user-сообщение LLM. */
export interface IncomingImage {
  /** base64 байтов картинки (без data:-префикса; после даунскейла обычно image/jpeg). */
  data: string;
  mediaType: string;
}

/** Входящее сообщение от вотчера мессенджеров или API-сервера. */
export interface IncomingTurnRequest {
  /** Что видит ЮВИ (контекст/LLM): сырой текст с метаданными источника (chat id/user id/…). */
  text: string;
  /** Что попадает в History (пузырь/персист): без обёртки; у watcher-ходов — с `[ник]`-префиксом
   *  автора (в сессии видно, от кого сообщение — важно в доверенных чатах). */
  display: string;
  /**
   * ЧИСТЫЙ текст для матча системных команд (/new): display несёт `[ник]`-префикс и для
   * команды не годится. Нет ⇒ матч по display.
   */
  commandText?: string;
  /** id коннектора-источника (логи/диагностика). */
  origin: string;
  /** Метка канала из профиля пресета ('Telegram', 'Discord') — бейдж source в History. */
  channel?: string;
  /**
   * Озвучивать ответ на этот ход. Вычисляет ВОТЧЕР из per-connector watchPolicy.voiceOnInbound
   * (политика не задана ⇒ true — дефолт ON); действует только вместе с живым окном
   * Home (пробник — в момент старта хода). Отсутствует ⇒ false.
   */
  voiceOnInbound?: boolean;
  /**
   * Разрешены ли системные команды (/new) для этого сообщения: вотчер ставит
   * true только отправителю-владельцу — друг из доверенного чата не может сбросить сессию.
   */
  allowCommands?: boolean;
  /**
   * Фото входящего сообщения: вотчер качает и даунскейлит их ТОЛЬКО при мультимодальной
   * LLM (гейт visionAvailable ниже); без зрения поле пусто — текст несёт фолбэк "[photo]"+caption.
   * Байты живут только в памяти контекста хода: в History/персист не попадают.
   */
  images?: IncomingImage[];
  /**
   * Isolate this external turn from private desktop conversation history and USER.md/MEMORY.md.
   */
  isolatedSession?: boolean;
  /**
   * Explicit restrictive tool allowlist for external/unattended turns (empty array = no tools).
   */
  allowedTools?: string[];
  /**
   * Optional AbortSignal (e.g. from sync HTTP API client disconnect) to cancel the active turn.
   */
  abortSignal?: AbortSignal;
}

export type IncomingTurnRouter = (
  req: IncomingTurnRequest,
) => Promise<{ text: string; model: string }>;

let router: IncomingTurnRouter | null = null;

/** Зарегистрировать маршрутизатор (ipc/agent.ts при старте — раньше initMcp, см. main/index.ts). */
export function setIncomingTurnRouter(fn: IncomingTurnRouter | null): void {
  router = fn;
}

/** Текущий маршрутизатор (null ⇒ оркестратор не привязан). */
export function getIncomingTurnRouter(): IncomingTurnRouter | null {
  return router;
}

// --- ожидание простоя агента ---
// Вотчер ждёт до извлечения очередного сообщения, чтобы при отключении
// коннектора stopWatch мог удалить его из очереди. Если за это время начнётся
// локальный ход, queuedIncomingTurn повторит ожидание в оркестраторе.

let readyWaiter: (() => Promise<void>) | null = null;

/** Зарегистрировать ожидание простоя (ipc/agent.ts → Orchestrator.waitUntilReady). */
export function setAgentReadyWaiter(fn: (() => Promise<void>) | null): void {
  readyWaiter = fn;
}

/** Дождаться простоя агента (нет хода и не на паузе). Роутер не привязан ⇒ сразу. */
export function waitAgentReady(): Promise<void> {
  return readyWaiter?.() ?? Promise.resolve();
}

// --- проба зрения ---
// Вотчер спрашивает ПЕРЕД скачиванием фото (в момент хода, не детекции): нет мультимодальной
// LLM — байты не качаем вовсе, текст несёт фолбэк-заглушку. Инжектится из ipc/agent.ts.

let visionProbe: (() => boolean) | null = null;

/** Зарегистрировать пробу зрения (ipc/agent.ts → Orchestrator.visionAvailable). */
export function setVisionProbe(fn: (() => boolean) | null): void {
  visionProbe = fn;
}

/** Умеет ли активная LLM принимать картинки. Проба не привязана ⇒ false (фото не качаем). */
export function visionAvailable(): boolean {
  return visionProbe?.() ?? false;
}

// --- проба доступности тула ---
// Вотчер и API-сервер упоминают send_file в своих директивах доставки — только если он
// доступен в ходе (function calling + Settings → Tools). Инжектится из ipc/agent.ts.

let toolProbe: ((name: string) => boolean) | null = null;

/** Зарегистрировать пробу доступности тула (ipc/agent.ts → Orchestrator.isToolAvailable). */
export function setToolProbe(fn: ((name: string) => boolean) | null): void {
  toolProbe = fn;
}

/** Доступен ли тул в ходе. Проба не привязана ⇒ false (не обещаем модели того, чего нет). */
export function toolAvailable(name: string): boolean {
  return toolProbe?.(name) ?? false;
}

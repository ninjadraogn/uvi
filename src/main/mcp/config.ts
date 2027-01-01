// Настройки коннекторов и состояние входящих сообщений хранятся в workspace/mcp.json.
// В файле могут быть ключи доступа. Для токенов OAuth есть отдельный mcp-oauth.json.
// Удалённые серверы подключаются по HTTP или SSE, локальные npm-пакеты запускаются
// через встроенный Node Electron (см. stdio-runtime.ts).

import Store from 'electron-store';
import { randomUUID } from 'node:crypto';
import type { OAuthClientProvider } from '@ai-sdk/mcp';
import { getWorkspaceDir } from '../paths';
import { store as settings } from '../store';
import { getActiveProfileId } from '../profiles/registry';
import { clearFlagInOtherProfiles } from '../profiles/usage';
import type { ToolRisk } from '../agent/tools/registry';
import {
  decryptConnectorSecrets,
  encryptConnectorSecrets,
  hasPlaintextConnectorSecrets,
} from '../security/store-secrets';
import { isPresetAvailable } from './stdio-runtime';
import { telegramWatch } from './watch/telegram';
import { discordWatch, DISCORD_STARTUP_SHIM, DISCORD_STARTUP_SHIM_NAME } from './watch/discord';
import { twitchWatch } from './watch/twitch';

/** Для http/sse нужен адрес сервера, для stdio — npm-пакет. */
export type ConnectorTransport = 'http' | 'sse' | 'stdio';

/** Способ авторизации транспорта. Сам сервер может отдельно запрашивать вход. */
export type ConnectorAuth = 'none' | 'apikey' | 'oauth';

/**
 * Сохранённый коннектор (electron-store). Для **пресетов** (`presetId` задан) идентичность
 * — имя/описание/url/транспорт/auth — берётся из КАТАЛОГА в рантайме (не дублируем, чтобы не
 * устаревало), здесь храним лишь состояние/секреты. Для **кастомных** (`presetId` нет) — всё
 * инлайн.
 */
export interface StoredConnector {
  id: string;
  /** Если задан — это сконфигуренный пресет из PRESET_CATALOG (идентичность из каталога). */
  presetId?: string;
  // --- идентичность (custom; у пресетов резолвится из каталога) ---
  name?: string;
  description?: string;
  transport?: ConnectorTransport;
  url?: string;
  // stdio: модель ввода — имя npm-пакета (custom — пользователь; пресет — из каталога). args/env
  // прокидываются серверу. `command` — низкоуровневый, больше из UI не вводится (команду спавна
  // строит stdio-runtime: process.execPath + entry.js пакета).
  package?: string;
  packageVersion?: string;
  /**
   * stdio (custom) — ЛОКАЛЬНЫЙ источник пакета: путь к тарболу `npm pack` (.tgz).
   * Задан ⇒ пакет ставится из этого файла (file:-спек arborist), а не из npm-реестра; `package`
   * при этом выводится из манифеста тарбола на границе IPC (пользователь имя не вводит). Сам
   * тарбол НЕ копируем — путь и есть источник (аналог имени пакета в реестре); пересборка файла
   * подхватывается штампом mtime+size при следующем поднятии коннектора (stdio-runtime.ts).
   */
  packageTarball?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // --- авторизация ---
  auth?: ConnectorAuth;
  /** Секрет API-ключа (инлайн). */
  apiKey?: string;
  /** Имя HTTP-заголовка для ключа; по умолчанию `Authorization: Bearer <key>`. */
  apiKeyHeader?: string;
  /** OAuth-креды кастомного сервера (опционально). У пресетов НЕ используются. */
  oauthClientId?: string;
  oauthClientSecret?: string;
  // --- состояние ---
  // Включённость здесь НЕ хранится: конфиг коннектора общий, а включён ли он —
  // решает профиль (`connectorsEnabled` в его настройках, см. isConnectorEnabled).
  /** Тир риска тулов (override). Отсутствует ⇒ дефолт пресета (PresetCatalogEntry.risk), иначе 'sensitive'. */
  risk?: ToolRisk;
  /** Политика вотчера: Owner ID / доверенные чаты / озвучка. Только watch-пресеты. */
  watchPolicy?: WatchPolicy;
  /** Pinned SHA-256 hash of local `.tgz` tarball (blocks silent auto-reinstall on change). */
  tarballSha256?: string;
  /** Pinned SHA-256 hash of remote HTTP/SSE tool definitions `{ name, description, inputSchema }`. */
  pinnedToolsHash?: string;
  /** Pinned target profile ID for inbound watch connectors (Telegram/Discord/Twitch). */
  targetProfileId?: string;
  /** Profile that originally configured this connector's credentials. */
  ownerProfileId?: string;
  /** Explicit list of profile IDs granted access to this connector's credentials. */
  allowedProfileIds?: string[];
}

/**
 * Дескриптор пост-коннектного входа. Для stdio-серверов, которые САМИ делают OAuth
 * своего сервиса (напр. Google Calendar): коннектор подключается без авторизации, а вход
 * запускается отдельным тулом сервера уже после Connect. Мы лишь вызываем этот тул напрямую
 * (мимо агентского цикла и 45-сек guard, см. mcpSignIn в manager.ts) по клику Sign in. Живёт
 * ТОЛЬКО в пресетах (курируем) — в custom-UI не выводим.
 */
export interface ConnectorSignIn {
  /** Подпись кнопки (UI, англ.). */
  label?: string;

  // --- триггер входа: ровно один из tool / spawnArgs ---
  /**
   * Live-client тул (напр. Google Calendar `manage-accounts`): вызвать тул на УЖЕ подключённом
   * клиенте. Сырое (без префикса) имя. `args` — аргументы вызова.
   */
  tool?: string;
  args?: Record<string, unknown>;
  /**
   * Извлечь auth-URL из текста результата tool-входа (Calendar): тул НЕ открывает браузер и НЕ
   * блокируется — возвращает URL, мы открываем его сами (`shell.openExternal`) и ждём поллингом
   * статуса. Вернул null ⇒ URL нет (уже авторизован / тул сам открыл браузер и завершил вход).
   */
  extractAuthUrl?: (text: string) => string | null;
  /**
   * Spawn-вход (напр. Gmail `@klodr/gmail-mcp`): запустить stdio-сервер ОДНОРАЗОВО с этими доп.
   * аргументами (напр. `['auth']`). Сервер сам открывает браузер, ловит loopback-callback,
   * сохраняет токен и ЗАВЕРШАЕТСЯ (exit 0 = успех). Используется, когда вход у сервера — CLI-
   * подкоманда, а не MCP-тул. Зовётся мимо агентского цикла (см. mcpSignIn), Cancel = kill процесса.
   */
  spawnArgs?: string[];

  // --- статус (опц.): ровно один из status / statusFile ---
  /**
   * Живая проверка статуса тулом: модалка зовёт на открытии (point-in-time, честно) И для поллинга
   * завершения tool-входа. Предикат живёт в main (в renderer уходит лишь label + булев результат).
   */
  status?: {
    tool: string;
    args?: Record<string, unknown>;
    /** Интерпретация текста результата статус-тула → авторизован? */
    isAuthed: (text: string) => boolean;
  };
  /**
   * Файл-признак авторизации (когда status-тула нет, напр. Gmail): путь к файлу токена сервера
   * (ведущий `~` раскрывается в домашний каталог). Существует ⇒ авторизован. Перепроверяется на
   * открытии модалки (presence-проверка, как `hasOAuthTokens` у Notion; не залипающий флаг).
   */
  statusFile?: string;
}

// ============================================
// WATCH — агент-инициируемый приём сообщений из мессенджеров
// ============================================
// Общий вотчер в main (mcp/watcher.ts) опрашивает MCP-сервер через инструменты.
// Профиль пресета задаёт команды чтения и отправки, разбор сообщений и работу с медиа.

/** Курсор чтения watch-профиля: сериализуем; семантика per-server. */
export type WatchCursor = string | number;

/**
 * Общая форма сообщения после разбора адаптером. Используем для проверки
 * дублей, прав отправителя и формирования реплики. Ссылку на вложение адаптер
 * возвращает отдельно.
 */
export interface InboundMessage {
  /** Уникальный id (dedup поверх курсора; напр. `<chatId>:<messageId>`). */
  id: string;
  /** Чистый текст для History/LLM (или caption, или "[voice]"-заглушка от сервера). */
  text: string;
  /** Полная обёртка с метаданными (ЮВИ видит raw в контексте, History — text). */
  raw?: string;
  /** Куда отвечать. */
  chatId: string;
  /** Для policy (Owner ID). Сравнение СТРОКАМИ (Discord snowflake > 2^53). */
  senderId?: string;
  /** Имя отправителя — атрибуция в доверенных чатах. */
  senderName?: string;
  /** Сообщение самого бота (анти-loop; tg: direction outgoing, dc: свой id). */
  isSelf?: boolean;
  /** Отправитель — ЛЮБОЙ бот (в доверенных чатах игнорируем). */
  isBot?: boolean;
  /** Упомянут ли наш бот (гейт respondTo:'mention' в доверенных чатах). */
  isMention?: boolean;
  /**
   * ID пользователей, явно упомянутых платформой в сообщении: Discord кладёт в
   * `d.mentions[]` и реплай-пинги («ответ на сообщение бота» = адресовано боту), которых нет в
   * тексте, — текст-скан `<@id>` их не ловит. isMention-хук профиля сверяет со своим id.
   */
  mentionIds?: string[];
  /**
   * Личный (1-на-1) чат с ботом. ОБЯЗАТЕЛЕН для правила «личка владельца»: без него
   * senderId-матч пускал бы владельца из ЛЮБОЙ группы. tg: chatId === from.id; dc: тип канала.
   */
  isDM?: boolean;
  /**
   * Время отправки, unix МИЛЛИСЕКУНДЫ: сообщение старше старта
   * вотчера = бэклог → catch-up policy, даже если платформа доставила его с опозданием (закрывает
   * race-окно базлайна). Нет ⇒ считается живым.
   */
  ts?: number;
  /** Медиа-реф, если есть (голосовые сообщения и картинки). */
  media?: InboundMedia;
}

/** Медиа-реф входящего сообщения: её отдаёт parse, байты достаёт fetchMedia. */
export interface InboundMedia {
  kind: 'photo' | 'video' | 'document' | 'voice' | 'audio' | 'sticker' | string;
  /** Telegram: file_id → прямой Bot API getFile (профиль). */
  fileId?: string;
  /** Discord: готовая CDN-ссылка attachments[].url. */
  url?: string;
  mimeType?: string;
  /** Имя файла — по расширению STT-адаптер определяет формат, если mime нет/кривой. */
  fileName?: string;
  size?: number;
}

/** Результат fetchMedia: байты + уточнённые mime/имя файла (для STT/vision). */
export interface FetchedMedia {
  bytes: Uint8Array;
  mimeType?: string;
  fileName?: string;
}

/** Исходящий файл для sendFile: байты собирает нативный тул send_file (мимо LLM). */
export interface OutgoingFile {
  bytes: Uint8Array;
  fileName: string;
  mimeType?: string;
}

/**
 * Контекст, который движок вотчера даёт профилю: прямой вызов тула живого клиента (мимо
 * реестра/approval — путь mcpSignIn) + резолвнутый env коннектора — для прямых Bot API вызовов
 * профиля, в том числе для Telegram sendChatAction и getFile.
 */
export interface WatchToolContext {
  callTool: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  env: Record<string, string>;
}

/** Идентичность нашего бота на платформе (mention-детекция в доверенных чатах). */
export interface WatchSelf {
  userId?: string;
  username?: string;
}

/** Один доверенный чат: группа, которую владелец явно внёс. */
export interface TrustedChat {
  chatId: string;
  label?: string;
  /** Когда отвечать: только на @упоминание бота (дефолт) или на любое сообщение. */
  respondTo: 'mention' | 'all';
}

/**
 * Правила приёма сообщений хранятся в StoredConnector.watchPolicy и проверяются
 * в admitMessage до вызова модели. Владельца определяем по ID отправителя.
 * С пустым ownerId никто не получает права владельца. Правила trustedChats
 * проверяются независимо. Если оба поля пусты, обработчик никому не отвечает.
 */
export interface WatchPolicy {
  /** ID владельца (СТРОКА: Discord snowflake > 2^53, Number теряет точность). Вход по умолчанию —
   *  только личка владельца. */
  ownerId?: string;
  /** Доверенные чаты (группа друзей): та же очередь/единая сессия, атрибуция кодом. */
  trustedChats?: TrustedChat[];
  /** Анти-loop: игнорировать свои реплики бота. Дефолт true (в UI v1 не выводим). */
  ignoreSelf?: boolean;
  /**
   * Озвучивать ответы на входящие сообщения этого коннектора, если явно не передано false.
   */
  voiceOnInbound?: boolean;
}

/**
 * Профиль watch-сервера. Живёт ТОЛЬКО в пресетах
 * (курируем; модуль mcp/watch/<server>.ts — статический импорт, юнит-тестируемый parse; НЕ
 * рантайм-плагин). Наличие профиля ⇒ менеджер поднимает петлю вотчера ПОВЕРХ обычного
 * tool-клиента.
 */
export interface WatchProfile {
  /** Метка канала для бейджа в History (поле source реплик): 'Telegram', 'Discord'. */
  channel: string;
  /**
   * Платформенно-специфичные тексты watch-секции модалки Connectors: хинты
   * писались на Telegram-примере и для Discord врали («send /setup», «Chat ID -100…»). Plain-строки
   * (в отличие от остального профиля — функций) — уезжают в renderer как `ConnectorView.watchUi`.
   * Нет поля ⇒ generic-тексты секции без платформенных приписок. UI-строки — на английском;
   * renderer для ИЗВЕСТНЫХ пресетов показывает перевод (pages/Connectors/preset-i18n.ts,
   * ключи `connectors:presets.<presetId>.watch.*`; эти строки — фолбэк) — новому watch-пресету
   * заведи ключи в локалях. Описание пресета локализуется так же (`presets.<presetId>.description`).
   */
  ui?: {
    /** Как узнать свой ID — приписка к описанию поля Owner ID. */
    ownerHint: string;
    /** Плейсхолдер поля chat ID доверенного чата (терминология платформы: chat vs channel). */
    chatPlaceholder: string;
    /** Платформенная приписка к описанию Trusted chats (сейчас только у Twitch — каналы вместо чатов). */
    trustedNote?: string;
  };
  /**
   * Опционально: однократная инициализация петли — напр. Discord
   * `discord_gateway_subscribe` (настроить фильтры серверной очереди событий). Движок зовёт ДО
   * первого read и ретраит с backoff до успеха (провал итерации = обычная read-ошибка петли).
   * stdio-сервер живёт/умирает вместе с петлёй (child-процесс) ⇒ повторная инициализация после
   * его рестарта не нужна — рестарт сервера = новая петля.
   */
  prepare?: (ctx: WatchToolContext, signal: AbortSignal) => Promise<void>;
  /** Имя read-тула (сырое, без префикса коннектора). */
  readTool: string;
  /** Аргументы read-тула из текущего курсора. undefined ⇒ первый запрос (catch-up). */
  readArgs: (cursor: WatchCursor | undefined) => Record<string, unknown>;
  /** Распарсить результат read-тула → сообщения + новый курсор. Server-specific (курируем). */
  parse: (raw: unknown) => { messages: InboundMessage[]; cursor: WatchCursor };
  /** Имя send-тула для ответа. */
  sendTool: string;
  sendArgs: (chatId: string, text: string) => Record<string, unknown>;
  /**
   * Опционально показать статус набора текста. Адаптер сам
   * решает: callTool (Discord) или прямой Bot API из env (Telegram, у hatip тула нет).
   */
  signalTyping?: (ctx: WatchToolContext, chatId: string) => Promise<void>;
  /**
   * Опционально: достать байты медиа входящего сообщения — голосовые (STT) и
   * картинки (vision). Telegram — прямой Bot API getFile + download-URL (токен в ctx.env, лимит
   * скачивания ботом 20 МБ); Discord — готовый CDN url из attachments[]. null ⇒ скачать нечем
   * (нет токена/рефа); ошибки — throw (движок превращает в вежливый фолбэк, ход не роняет).
   */
  fetchMedia?: (
    ctx: WatchToolContext,
    media: InboundMedia,
    signal?: AbortSignal,
  ) => Promise<FetchedMedia | null>;
  /**
   * Опционально: отправить ФАЙЛ в чат платформы — канальная половина нативного тула
   * send_file. Платформенное различие целиком здесь: оба профиля — прямой API платформы из
   * main multipart'ом с токеном из ctx.env (tg — Bot API, sendPhoto для image/* с фолбэком в
   * sendDocument, кап 50 МБ; dc — REST `/channels/{id}/messages`, кап 10 МБ — родной тул
   * discord_post_message_files в 0.2.3 сломан, см. комментарий в профиле). Капы — в хуках
   * (лимиты платформ разные). Ошибки — throw (тул отдаст текст модели).
   */
  sendFile?: (ctx: WatchToolContext, chatId: string, file: OutgoingFile) => Promise<void>;
  /** Интервал поллинга, мс (дефолт движка ~2000; read из памяти сервера — дёшево). */
  pollIntervalMs?: number;
  /**
   * Политика догонки бэклога на старте вотчера и после cursor-reset:
   * `skip` (дефолт) — курсор в конец, на накопившееся не отвечаем; `latest-only` — ответить
   * только на последнее сообщение каждого чата; `all` — обработать весь бэклог.
   */
  catchUp?: 'skip' | 'latest-only' | 'all';
  /**
   * Идентификатор бота нужен для проверки упоминаний в доверенном чате.
   * Запрашиваем его при первой такой проверке. Результат
   * кэшируется на жизнь петли. Telegram — прямой Bot API getMe (токен в ctx.env).
   */
  resolveSelf?: (ctx: WatchToolContext) => Promise<WatchSelf | null>;
  /** Опционально: упомянут ли наш бот в сообщении (формат платформенный: @username / <@id>). */
  isMention?: (m: InboundMessage, self: WatchSelf) => boolean;
}

/**
 * Синтез credentials-файла из введённых env-значений: для stdio-серверов, которые
 * принимают креды ТОЛЬКО файлом (Gmail/Google Calendar — путь к gcp-oauth.keys.json), а мы хотим
 * дать пользователю простые поля ввода (Client ID/Secret) — как у остальных пресетов, без мороки
 * с путями. Пользователь заполняет sourceKeys в редакторе env; resolveStdioSpawn перед КАЖДЫМ
 * спавном (Connect и spawn-auth — путь общий) генерирует файл в cwd пакета и кладёт его
 * абсолютный путь в pathEnv. Источники серверу не передаются (наши синтетические UI-поля).
 * Правила: синтез — только когда ВСЕ sourceKeys непустые; синтезированный путь ПЕРЕКРЫВАЕТ
 * введённый вручную pathEnv (явные Client ID/Secret главнее); частично заполнено ⇒ синтеза нет,
 * pathEnv работает по-старому (обратная совместимость с конфигами «путь к файлу»).
 */
export interface CredentialsFileSpec {
  /** Env-ключи-источники (синтетические поля UI; серверу НЕ передаются). */
  sourceKeys: string[];
  /** Имя генерируемого файла в cwd пакета (перезапись идемпотентна, как spawnFiles). */
  fileName: string;
  /** Содержимое файла из значений источников (trimmed, по ключу). Формат — per-server. */
  content: (values: Record<string, string>) => string;
  /** Env-ключ сервера, куда подставляется абсолютный путь сгенерированного файла. */
  pathEnv: string;
}

/** Запись каталога пресетов (хардкод в коде, не хранится). */
export interface PresetCatalogEntry {
  id: string;
  name: string;
  description: string;
  transport: 'http' | 'sse' | 'stdio';
  /** http/sse — адрес сервера; для stdio не задаётся (запуск из npm-пакета ниже). */
  url?: string;
  /** stdio — имя npm-пакета сервера (bundled → в resources/mcp-stdio; remote → качается ленибо). */
  package?: string;
  /**
   * stdio — точная версия npm-пакета обязательна для remote-пресетов. Встроенные серверы
   * обновляются вместе с приложением. Только точная версия (`0.0.6`, НЕ `^0.0.6`): смена пина в новом
   * релизе приложения детерминированно триггерит переустановку кеша (`ensureInstalled` version-aware
   * сверяет установленную версию с пином строго; см. stdio-runtime.ts).
   */
  packageVersion?: string;
  /**
   * stdio — НЕ бандлить пакет в `resources/mcp-stdio`, а качать лениво из npm по первому Connect (та же
   * ветка, что у custom: arborist → `workspace/mcp-stdio`). Худеет бандл. Требует сеть на первый
   * Connect (офлайн → status `error`), поэтому core/офлайн-first пресеты оставляем bundled. Для remote
   * ОБЯЗАТЕЛЕН `packageVersion` (пин).
   */
  remote?: boolean;
  /**
   * stdio — дефолтные аргументы командной строки серверу (после entry.js). Каталог-driven (как
   * package/url) — у пресета НЕ редактируются из UI. Напр. Playwright: `['--browser','chrome']`,
   * чтобы запускать системный Chrome, а не качать Chromium.
   */
  args?: string[];
  /** stdio — дефолтные переменные окружения серверу (конфиг/секреты). Каталог-driven. */
  env?: Record<string, string>;
  /**
   * stdio — флаги Node ПЕРЕД entry.js (в отличие от `args` — те идут скрипту). Каталог-driven,
   * пользователю не редактируются. Сценарий: `['--import','./<shim>.mjs']` —
   * рантайм-обход бага пакета нашим файлом из `spawnFiles` (относительный специфаер --import
   * резолвится от cwd спавна = каталог пакета). Не путать с NODE_OPTIONS (env-путь зависит от
   * фьюзов Electron — флаги надёжнее).
   */
  nodeArgs?: string[];
  /**
   * stdio — файлы, которые stdio-runtime материализует в cwd пакета ПЕРЕД спавном (имя →
   * содержимое; перезапись идемпотентна, переустановку пакета переживают). Каталог-driven
   * (курируем, custom не несёт). Сценарий: shim-обход бага пакета БЕЗ форка/вендоринга — наш
   * .mjs кладётся РЯДОМ с пакетом, сам пакет не трогается (правило «без форков»). ⚠️ Только для
   * remote-пресетов/custom: у bundled node_modules живёт в read-only resources, а cwd отдельный —
   * bare-импорты из такого файла не резолвятся.
   */
  spawnFiles?: Record<string, string>;
  /**
   * stdio — синтез credentials-файла из простых env-полей (см. CredentialsFileSpec выше).
   * Каталог-driven (курируем; custom не несёт). Сценарий: Gmail/Google Calendar — Client ID/Secret
   * полями ввода вместо пути к gcp-oauth.keys.json.
   */
  credentialsFile?: CredentialsFileSpec;
  /**
   * stdio — показать пользователю редактор **Arguments** (opt-in). По умолчанию у пресета скрыт:
   * курируемый пресет не светит внутренности, а скрытые args даже не уезжают в renderer (см.
   * ipc/mcp.ts). Включаем там, где правка осмысленна (Playwright — выбор браузера/режима). Кастомные
   * коннекторы редактируемы всегда. Раздельно с `editableEnv` — токен/creds-пресетам нужен только env.
   */
  editableArgs?: boolean;
  /**
   * stdio — показать пользователю редактор **Environment variables** (opt-in). Отдельно от
   * `editableArgs`: у токен/creds-пресетов (Telegram/Discord/Calendar/Gmail) показываем ТОЛЬКО env
   * (там пустой шаблон, пользователь вставляет свой токен/путь), Arguments прячем. Скрытый env не
   * уезжает в renderer (baked-секреты не светятся). Кастомные коннекторы редактируемы всегда.
   */
  editableEnv?: boolean;
  /**
   * stdio — НЕ показывать в модалке Connectors поле с именем пакета (и его строку Transport/Auth).
   * Для наших закрытых паков: в npm они не опубликованы,
   * поэтому подпись «npm package» с их именем сбивает с толку — пользователь его в реестре не
   * найдёт. Только UI; на установку и подключение не влияет. Стоит у ВСЕХ stdio-пресетов
   * каталога (имя пакета — внутренняя деталь установки); custom-stdio флаг не несёт — поле пакета там
   * обычный ввод.
   */
  hidePackage?: boolean;
  /**
   * stdio — плейсхолдеры (примеры формата) для value-инпутов редактора Environment variables, по
   * ключу env. Курируем per-preset (в custom НЕ выводим). Только подсказка в UI, на подключение не
   * влияет (в McpConnectionTarget не идёт). Например, для TELEGRAM_BOT_TOKEN показываем формат токена.
   */
  envPlaceholders?: Record<string, string>;
  /**
   * stdio — env-ключи с БУЛЕВОЙ семантикой (пользователь пишет `true`/`false` текстом). Нужно, потому
   * что некоторые серверы (iqai) парсят булевы через `z.coerce.boolean()` (Boolean("false")===true → false
   * = ТОЛЬКО пустая строка) — ловушка. Мы НОРМАЛИЗУЕМ значение этих ключей ПЕРЕД спавном
   * (toConnectionTarget → normalizeBoolEnv): falsy-текст (`false`/`0`/`no`/`off`/пусто) → `""`, иначе →
   * `"true"`. UI остаётся текстовым (Switch не делаем — не усложняем модалку), пользователь пишет
   * привычные true/false. Курируем per-preset (в custom не трогаем — сырой текст как есть).
   */
  envBooleans?: string[];
  auth: ConnectorAuth;
  /** Имя заголовка для apikey (если не Authorization Bearer). */
  apiKeyHeader?: string;
  /**
   * OAuth-скоупы сервера — для серверов, которые НЕ отдают их в метадате и требуют явно
   * (напр. Google/Gmail). Знание про конкретный сервер живёт в пресете, не в общей модалке.
   */
  scopes?: string[];
  /**
   * Требует ЮЗЕРСКИЕ clientId/secret (у каждого свой OAuth-проект, напр. Google Cloud) —
   * в отличие от пресетов с динамической регистрацией, где креды не нужны. UI покажет поля.
   */
  requiresClientCreds?: boolean;
  /** Пост-коннектный вход (stdio-серверы с собственным OAuth, напр. Google Calendar). */
  signIn?: ConnectorSignIn;
  /** Профиль watch-сервера. Наличие ⇒ вотчер поверх обычного tool-клиента. */
  watch?: WatchProfile;
  /**
   * Исходные имена инструментов сервера до добавления префикса. Если списка нет,
   * регистрируем все инструменты. Фильтр ограничивает доступ модели к служебным
   * методам. Обработчик входящих сообщений вызывает свои методы напрямую.
   */
  toolAllowlist?: string[];
  /**
   * Тир риска тулов коннектора ПО УМОЛЧАНИЮ (каталог-driven; сохранённый override StoredConnector.risk
   * сильнее). Нет поля ⇒ 'sensitive': внешние тулы не безопаснее нативных, при политике balanced — окно
   * подтверждения. Понижаем ТОЛЬКО нашим пакам без побочных эффектов — анимационные uvi-motions и
   * uvi-dances (тул лишь отдаёт VRMA-маркер, путь валидирует mcp-vrma.ts).
   */
  risk?: ToolRisk;
  /**
   * Параметр voice_note включён по умолчанию. Значение false отключает его
   * для всех инструментов коннектора.
   */
  voiceNote?: boolean;
}

/**
 * Порядок пресетов определяет порядок в UI «Connectors». Проверяйте пресет
 * реальным вызовом инструмента, поскольку tools/list может работать и без
 * прав на выполнение действий. Для stdio по умолчанию берём пакет из
 * resources/mcp-stdio. При remote: true устанавливаем packageVersion при
 * первом подключении. Авторизацию и приём сообщений настраиваем в пресете.
 */
export const PRESET_CATALOG: PresetCatalogEntry[] = [
  {
    id: 'uvi-motions',
    name: 'Uvi Motions (animations)',
    description:
      "Built-in avatar motion pack — waves, poses, jumps, a blown kiss and more, played on the 3D avatar on request. Animation credits to pixiv Inc.'s VRoid Project.",
    transport: 'stdio',
    // Паки запускаются независимо. ID прежнего uvi-moves не переиспользуем,
    // его запись остаётся пользовательским коннектором. Маркеры uvi.vrma.*
    // обрабатывает agent/tools/mcp-vrma.ts.
    // Для ShowFullBody и PeaceSign сохраняем обязательную атрибуцию VRoid в
    // presets.uvi-motions.description всех локалей и NOTICE.md пакета. Используем
    // официальную формулировку, для ja — официальный японский вариант.
    package: 'uvi-motions',
    // Имя пакета в модалке не показываем: в npm его нет, подпись «npm package» сбивает.
    hidePackage: true,
    // safe: тулы только проигрывают клип на аватаре — окно подтверждения на каждый взмах/танец
    // не нужно.
    risk: 'safe',
    auth: 'none',
  },
  {
    id: 'uvi-dances',
    name: 'Uvi Dances (animations)',
    description:
      'Built-in avatar dance pack — dances in different moods and styles, played on the 3D avatar on request.',
    transport: 'stdio',
    // Танцы поставляются без музыки. Инструмент выбирает модель, на её выбор
    // при общей просьбе станцевать может влиять порядок инструментов.
    package: 'uvi-dances',
    hidePackage: true, // как у uvi-motions — в npm пака нет
    risk: 'safe', // как у uvi-motions — только анимации
    auth: 'none',
  },
  {
    id: 'playwright',
    name: 'Playwright (browser)',
    description: 'Browser control — open pages, click, type and read content.',
    transport: 'stdio',
    package: '@playwright/mcp',
    hidePackage: true,
    // Isolated ephemeral browser profile + blocked local/LAN/file:// origins to prevent SSRF
    // against local web UIs (router, NAS, localhost) and cookie theft from the user's real browser.
    args: [
      '--browser',
      'chrome',
      '--isolated',
      '--blocked-origins',
      [
        'file://*',
        'chrome://*',
        'chrome-extension://*',
        'http://localhost*',
        'https://localhost*',
        'http://127.*',
        'https://127.*',
        'http://[::1]*',
        'https://[::1]*',
        'http://0.0.0.0*',
        'https://0.0.0.0*',
        'http://10.*',
        'https://10.*',
        'http://192.168.*',
        'https://192.168.*',
        'http://169.254.*',
        'https://169.254.*',
        'http://172.16.*',
        'https://172.16.*',
        'http://172.17.*',
        'https://172.17.*',
        'http://172.18.*',
        'https://172.18.*',
        'http://172.19.*',
        'https://172.19.*',
        'http://172.20.*',
        'https://172.20.*',
        'http://172.21.*',
        'https://172.21.*',
        'http://172.22.*',
        'https://172.22.*',
        'http://172.23.*',
        'https://172.23.*',
        'http://172.24.*',
        'https://172.24.*',
        'http://172.25.*',
        'https://172.25.*',
        'http://172.26.*',
        'https://172.26.*',
        'http://172.27.*',
        'https://172.27.*',
        'http://172.28.*',
        'https://172.28.*',
        'http://172.29.*',
        'https://172.29.*',
        'http://172.30.*',
        'https://172.30.*',
        'http://172.31.*',
        'https://172.31.*',
      ].join(';'),
    ],
    // Disallow arbitrary CLI arg overrides (prevents attaching --user-data-dir / --extension).
    editableArgs: false,
    editableEnv: false,
    // Exclude network-interception (browser_route/browser_unroute/browser_route_list/browser_network_state_set)
    // and arbitrary code execution (browser_run_code_unsafe) tools.
    toolAllowlist: [
      'browser_navigate',
      'browser_navigate_back',
      'browser_snapshot',
      'browser_take_screenshot',
      'browser_click',
      'browser_type',
      'browser_fill_form',
      'browser_select_option',
      'browser_hover',
      'browser_drag',
      'browser_press_key',
      'browser_wait_for',
      'browser_handle_dialog',
      'browser_resize',
      'browser_tabs',
      'browser_close',
      'browser_console_messages',
    ],
    auth: 'none',
  },
  {
    id: 'telegram-bot',
    name: 'Telegram',
    description:
      'Chat from Telegram: messages you send to your bot are delivered here, and the reply comes back right in the Telegram chat.',
    transport: 'stdio',
    package: 'telegram-mcp-bot',
    hidePackage: true,
    // REMOTE — grammy-дерево в бандл не тащим: ленивая npm-установка по первому Connect. Пин точный
    // (детерминирует обновление кеша при новом релизе приложения).
    remote: true,
    packageVersion: '1.1.0',
    // watch-СЕРВЕР: queue-backed pull — сервер long-poll'ит
    // Telegram (grammy) и буферизует сообщения в памяти; наш вотчер (mcp/watcher.ts) дёшево читает
    // get_updates БЕЗ LLM и ведёт ход только на реальное входящее. Ответ шлёт вотчер (send_message).
    // Токен бота (BotFather) свой → пустой шаблон env TELEGRAM_BOT_TOKEN (форма предзаполняет ключ).
    // DATA_DIR (непустой дефолт): изолирует персист сервера (chats/sessions/
    // targets.json) в cwd пакета (workspace/mcp-stdio/telegram-mcp-bot — относительный путь) вместо
    // ОБЩЕГО ~/.telegram-mcp: там могла жить чужая/протухшая «серверная сессия», из-за которой бот
    // сам перехватывал одноимённые /команды (напр. /new) ДО нашего вотчера.
    env: { TELEGRAM_BOT_TOKEN: '', DATA_DIR: '.telegram-mcp-data' },
    editableEnv: true,
    envPlaceholders: {
      TELEGRAM_BOT_TOKEN: '123456789:ABCdef… (from @BotFather)',
      DATA_DIR: 'server data folder (relative = inside the package folder)',
    },
    auth: 'none',
    watch: telegramWatch,
    // Тулы агенту — всё, КРОМЕ set_session: set_session регистрирует
    // «серверную сессию» + Telegram-команду с её именем — сервер начинает САМ перехватывать эту
    // /команду до вотчера (перехватил /new), включает фильтр get_updates по targetSession и
    // префикс в send_message. Для UVI механизм бессмысленный и вредный — до LLM не доносим.
    // Вотчер не затронут: свои тулы зовёт напрямую (callTool), мимо реестра.
    toolAllowlist: ['get_updates', 'send_message', 'send_photo', 'list_chats'],
  },
  {
    // id `discord-bot` (НЕ `discord`): прежний id принадлежал tool-only пресету barryyip с другим
    // пакетом и другим env-ключом (DISCORD_TOKEN) — переиспользование id подхватило бы чужой stored
    // env и молча поставило другой пакет. Старый сконфигуренный коннектор осиротеет (резолв как
    // custom) и удаляется из UI штатно.
    id: 'discord-bot',
    name: 'Discord',
    description:
      'Chat from Discord: DM your bot and the reply comes back in the chat; add the bot to a trusted channel to chat together with friends.',
    transport: 'stdio',
    package: '@sunwood-ai-labs/discord-mcp',
    hidePackage: true,
    // REMOTE — discordjs-дерево (@discordjs/core+rest+ws) в бандл не тащим: ленивая npm-установка
    // по первому Connect. Пин точный (детерминирует обновление кеша).
    remote: true,
    packageVersion: '0.2.3',
    // Из-за дублирующихся имён инструментов сервер 0.2.3 падает при запуске.
    // Подключаем shim через --import до точки входа. См. watch/discord.ts.
    nodeArgs: ['--import', `./${DISCORD_STARTUP_SHIM_NAME}`],
    spawnFiles: { [DISCORD_STARTUP_SHIM_NAME]: DISCORD_STARTUP_SHIM },
    // watch-СЕРВЕР: сервер держит Gateway-websocket
    // (@discordjs/ws, авто-reconnect) и копит события в in-memory очередь (кап 1000, drop-oldest);
    // наш вотчер дёшево дренит discord_gateway_get_events БЕЗ LLM. Ответ шлёт вотчер
    // (discord_post_message). Env вычитаны по коду тарбола 0.2.3:
    //  - DISCORD_BOT_TOKEN — токен бота (Developer Portal), сервер без него сразу выходит;
    //  - GATEWAY_INTENTS — ЧИСЛО-битфилд intents. Дефолт сервера (513 = Guilds|GuildMessages) НЕ
    //    включает ни DirectMessages (личка владельца — основной кейс!), ни MessageContent (текст в
    //    группах) → предзаполняем 37377 = Guilds(1) + GuildMessages(512) + DirectMessages(4096) +
    //    MessageContent(32768). ⚠️ MessageContent — privileged: если тогл в Dev Portal выключен,
    //    identify с этим битом валит ВЕСЬ gateway (4014) — бот молчит даже в личке; а
    //    discord_gateway_info у сервера — заглушка (constant {connected:true}), детекции нет.
    // В envPlaceholders перечислены флаги, из которых складывается значение.
    env: { DISCORD_BOT_TOKEN: '', GATEWAY_INTENTS: '37377' },
    // Бот пользователя → показываем ТОЛЬКО редактор env. Arguments прячем — не нужны.
    editableEnv: true,
    envPlaceholders: {
      DISCORD_BOT_TOKEN: 'bot token from the Discord Developer Portal',
      GATEWAY_INTENTS: '37377 = Guilds+GuildMessages+DirectMessages+MessageContent',
    },
    auth: 'none',
    watch: discordWatch,
    // В реестре оставляем только сообщения, каналы, права и роли.
    // Вебхуки, slash-команды и raw_rest модели недоступны.
    // reply/dm_user у сервера под preview-гейтом (confirm:true по умолчанию — сервер вернёт
    // превью, агент дошлёт {confirm:false}). Gateway/typing/get_current_user в allowlist НЕ
    // нужны: их зовёт вотчер напрямую (callTool, мимо реестра). discord_post_message_files
    // УБРАН: в 0.2.3 сломан (двойной /v10 → 404), а сервер глотает ошибку в
    // «успех» без isError — модель отчитывалась об отправке, которой не было; файлы шлёт
    // нативный send_file (профильный хук sendFile — прямой REST из main).
    toolAllowlist: [
      // — общение —
      'discord_post_message',
      'discord_reply',
      'discord_dm_user',
      'discord_fetch_messages',
      'discord_add_reaction',
      'discord_get_message',
      'discord_edit_message',
      'discord_delete_message',
      'discord_list_channels',
      // — админ-набор (каналы/права/роли/баны-чтение) —
      'discord_create_channel',
      'discord_edit_channel',
      'discord_delete_channel',
      'discord_set_channel_permission',
      'discord_list_bans',
      'discord_add_member_role',
      'discord_remove_member_role',
    ],
  },
  {
    id: 'gmail',
    name: 'Gmail',
    description:
      'Read, search, send and organize your Gmail — messages, drafts, threads and labels. ' +
      'You need a Google Cloud OAuth Client ID and Client Secret (Desktop app type) with the ' +
      'Gmail API enabled.',
    transport: 'stdio',
    package: '@klodr/gmail-mcp',
    hidePackage: true,
    // REMOTE — googleapis (~194МБ, общий с Google Calendar) в бандл не тащим: ленивая npm-установка
    // по первому Connect. Пин точный — детерминирует апдейт при новом релизе.
    remote: true,
    packageVersion: '1.2.0',
    // Сервер сам делает OAuth к Google (нативный fetch — работает на новых Node, в отличие от
    // старых node-fetch-серверов), но креды принимает ТОЛЬКО файлом (env GMAIL_OAUTH_PATH — путь к
    // gcp-oauth.keys.json; отдельных env client_id/secret у сервера нет — вычитано по коду 1.2.0).
    // Пользователь указывает Client ID и Client Secret.
    // credentialsFile синтезирует keys-файл при спавне и подставляет путь сам. Прежний конфиг
    // «путь в GMAIL_OAUTH_PATH» (сохранённый env) продолжает работать, пока новые поля пустые.
    // Токен сервер пишет в ~/.gmail-mcp/credentials.json.
    env: { GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' },
    envPlaceholders: {
      GOOGLE_CLIENT_ID: '…apps.googleusercontent.com — Google Cloud Console → Credentials',
      GOOGLE_CLIENT_SECRET: 'GOCSPX-…',
    },
    credentialsFile: {
      sourceKeys: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
      fileName: 'oauth-keys.generated.json',
      // Формат Google Cloud Console (Desktop app): парсер klodr требует обёртку installed|web с
      // client_id/client_secret. redirect_uris сервер не читает (callback у него фиксированный
      // http://localhost:3000/oauth2callback) — кладём для форвард-совместимости.
      content: (v) =>
        JSON.stringify(
          {
            installed: {
              client_id: v.GOOGLE_CLIENT_ID,
              client_secret: v.GOOGLE_CLIENT_SECRET,
              redirect_uris: ['http://localhost:3000/oauth2callback'],
            },
          },
          null,
          2,
        ),
      pathEnv: 'GMAIL_OAUTH_PATH',
    },
    // Только редактор env (Client ID/Secret). Arguments прячем — не нужны.
    editableEnv: true,
    auth: 'none',
    // Вход у klodr — CLI-подкоманда `auth` (сама открывает браузер + loopback-callback, пишет токен
    // и ЗАВЕРШАЕТСЯ: exit 0 = успех), а НЕ MCP-тул. Поэтому spawn-auth: запускаем сервер одноразово
    // с `auth`. Статуса-тула нет → признак входа = наличие файла токена.
    signIn: {
      label: 'Sign in with Google',
      spawnArgs: ['auth'],
      statusFile: '~/.gmail-mcp/credentials.json',
    },
  },
  {
    id: 'google-calendar',
    name: 'Google Calendar',
    description:
      'Read and manage your Google Calendar — list, search, create and update events, and check ' +
      'free/busy. You need a Google Cloud OAuth Client ID and Client Secret (Desktop app type) ' +
      'with the Google Calendar API enabled.',
    transport: 'stdio',
    package: '@cocal/google-calendar-mcp',
    hidePackage: true,
    // REMOTE — тот же googleapis (~194МБ, общий с Gmail): не бандлим, ставим лениво по первому Connect.
    remote: true,
    packageVersion: '2.6.2',
    // Сервер сам делает OAuth к Google (открывает браузер, кэширует токен в ~/.config/…), но креды
    // принимает файлом. При запуске credentialsFile создаёт его из Client ID
    // и Client Secret и передаёт путь в GOOGLE_OAUTH_CREDENTIALS. Если поля
    // пустые, сохраняется прежний путь. OAuth обслуживает сам stdio-сервер.
    env: { GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' },
    envPlaceholders: {
      GOOGLE_CLIENT_ID: '…apps.googleusercontent.com — Google Cloud Console → Credentials',
      GOOGLE_CLIENT_SECRET: 'GOCSPX-…',
    },
    credentialsFile: {
      sourceKeys: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
      fileName: 'oauth-keys.generated.json',
      // ПЛОСКИЙ формат {client_id, client_secret, redirect_uris} — парсер cocal принимает его
      // наравне с installed-обёрткой, но в плоской ветке сам даёт дефолт redirect_uris (в
      // installed-ветке поле деструктурируется без дефолта — плоский надёжнее).
      content: (v) =>
        JSON.stringify(
          {
            client_id: v.GOOGLE_CLIENT_ID,
            client_secret: v.GOOGLE_CLIENT_SECRET,
            redirect_uris: ['http://localhost:3000/oauth2callback'],
          },
          null,
          2,
        ),
      pathEnv: 'GOOGLE_OAUTH_CREDENTIALS',
    },
    // Только редактор env (Client ID/Secret). Arguments прячем — не нужны.
    editableEnv: true,
    auth: 'none',
    // Пост-коннектный вход: тул manage-accounts. `add` запускает OAuth-флоу под фикс. никнеймом
    // `normal` (совпадает с дефолтным GOOGLE_ACCOUNT_MODE ⇒ календарные тулы находят токен и после
    // рестарта, без лишнего env) и ОТДАЁТ auth_url (браузер сам не открывает, не блокируется) — мы
    // открываем URL сами и ждём поллингом статуса. `list` (action:list) отдаёт JSON аккаунтов для
    // честного статуса. Всё зовётся напрямую на живом клиенте, мимо 45-сек guard.
    signIn: {
      tool: 'manage-accounts',
      args: { action: 'add', account_id: 'normal' },
      label: 'Sign in with Google',
      // add → JSON с полем auth_url (status:awaiting_authentication). Уже авторизован ⇒
      // already_authenticated без auth_url (вернём null → проверим статусом).
      extractAuthUrl: (text) => {
        try {
          const url = (JSON.parse(text) as { auth_url?: string }).auth_url;
          return typeof url === 'string' ? url : null;
        } catch {
          return null;
        }
      },
      status: {
        tool: 'manage-accounts',
        args: { action: 'list' },
        // list → JSON {accounts:[{account_id,status:"active"|"expired"|"invalid"|"error"}],…}.
        // Авторизован = есть аккаунт `normal` (тот, что используют тулы по дефолт-режиму) со
        // статусом active/expired (оба с refresh-токеном, рабочие). Форма сверена по коду пакета.
        isAuthed: (text) => {
          try {
            const accounts =
              (JSON.parse(text) as { accounts?: Array<{ account_id?: string; status?: string }> })
                .accounts ?? [];
            return accounts.some(
              (a) => a.account_id === 'normal' && (a.status === 'active' || a.status === 'expired'),
            );
          } catch {
            return false;
          }
        },
      },
    },
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Search and manage your Notion pages, databases and comments.',
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'todoist',
    name: 'Todoist',
    description:
      'Manage your Todoist tasks and projects — add, complete, reschedule and search tasks, comments and labels.',
    transport: 'http',
    // Сервер Doist поддерживает OAuth с динамической регистрацией клиента,
    // PKCE S256 и локальным перенаправлением. Для stdio доступен @doist/todoist-mcp.
    url: 'https://ai.todoist.net/mcp',
    auth: 'oauth',
  },
  {
    id: 'spotify',
    name: 'Spotify',
    description:
      'Control your Spotify player — play, pause, skip, queue, devices, search, playlists and library. You need a Spotify Client ID (developer.spotify.com). Add the Redirect URI http://127.0.0.1:8888/callback. Playback control requires Spotify Premium.',
    transport: 'stdio',
    package: '@xavifabregat/spotify-mcp',
    hidePackage: true,
    // REMOTE — дефолт для новых пресетов: ленивая npm-установка по первому Connect. Пин точный.
    // PKCE S256 без Client Secret. Для подключения достаточно Client ID.
    remote: true,
    packageVersion: '0.1.2',
    // Client ID из Spotify dev app пользователя (env приоритетнее конфиг-файла сервера). Пусто ⇒
    // сервер читает ~/.spotify-mcp/config.json, иначе внятная setup-ошибка (не краш).
    // ⚠️ SPOTIFY_REDIRECT_PORT в шаблон НЕ класть: сервер делает Number(env ?? 8888), пустая
    // строка НЕ nullish → Number('') = 0 → сломанный порт и несовпадение Redirect URI.
    env: { SPOTIFY_CLIENT_ID: '' },
    // Только редактор env (Client ID). Arguments прячем — не нужны.
    editableEnv: true,
    envPlaceholders: {
      SPOTIFY_CLIENT_ID: '32-hex Client ID from developer.spotify.com/dashboard',
    },
    auth: 'none',
    // Вход — CLI-подкоманда `auth` (по образцу Gmail): открывает браузер (пакет `open`), ловит
    // PKCE-callback на 127.0.0.1:8888/callback, пишет токены в ~/.spotify-mcp/tokens.json (0600)
    // и завершается (успех = event loop опустел → exit 0; ошибка/таймаут 5 мин → exit 1).
    // Статус-тула нет → признак входа = наличие файла токенов. Сверено по коду тарбола 0.1.2.
    signIn: {
      label: 'Sign in with Spotify',
      spawnArgs: ['auth'],
      statusFile: '~/.spotify-mcp/tokens.json',
    },
  },
  {
    id: 'twitch',
    name: 'Twitch',
    description:
      'Access to a Twitch stream chat — read recent messages, send replies and react to what happens. ' +
      'You provide a Twitch user access token with chat:read + chat:edit scopes (e.g. from ' +
      'twitchtokengenerator.com) and the channel to join.',
    transport: 'stdio',
    package: 'twitch-irc-mcp',
    hidePackage: true,
    // При первом подключении устанавливаем закреплённую версию. Обработку
    // входящих сообщений IRC и ограничения см. в watch/twitch.ts.
    remote: true,
    packageVersion: '1.0.3',
    // Токен — USER access token со scopes chat:read+chat:edit (app token чат читать не может);
    // сервер принимает и с префиксом `oauth:`, и без (tmi.js нормализует). TWITCH_CHANNEL —
    // авто-join при старте (логин канала без #): для вотчера обязателен — после рестарта
    // приложения joinChannel никто заново не позовёт. На диск сервер не пишет ничего.
    env: { TWITCH_USERNAME: '', TWITCH_OAUTH_TOKEN: '', TWITCH_CHANNEL: '' },
    // Токен-пресет → показываем ТОЛЬКО редактор env. Arguments прячем — не нужны.
    editableEnv: true,
    envPlaceholders: {
      TWITCH_USERNAME: 'bot account login (lowercase)',
      TWITCH_OAUTH_TOKEN: 'user token with chat:read + chat:edit (twitchtokengenerator.com)',
      TWITCH_CHANNEL: 'channel to join on start (login, no #)',
    },
    auth: 'none',
    watch: twitchWatch,
    // Реестр агента: всё, кроме getAllMessages — дамп до 1000 сообщ/канал в контекст модели
    // (bloat; окно даёт filterMessages, хвост — getRecentMessages). Вотчер зовёт свои тулы
    // напрямую (callTool, мимо реестра) — allowlist его не касается.
    toolAllowlist: [
      'sendMessage',
      'joinChannel',
      'getRecentMessages',
      'filterMessages',
      'getStatus',
    ],
  },
];

/** Резолвнутый коннектор: идентичность пресета слита из каталога, дефолты подставлены. */
export interface ResolvedConnector {
  id: string;
  source: 'preset' | 'custom';
  presetId?: string;
  name: string;
  description: string;
  transport: ConnectorTransport;
  url?: string;
  /** stdio — имя npm-пакета сервера (пресет → из каталога, custom → из хранилища). */
  package?: string;
  packageVersion?: string;
  /** stdio — локальный источник: путь к тарболу npm pack (только custom). */
  packageTarball?: string;
  /** stdio-пресет: качать лениво из npm (remote) вместо бандла. custom всегда «как remote». */
  remote?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** stdio-пресет: показывать ли редактор Arguments (из каталога; custom — всегда да). */
  editableArgs?: boolean;
  /** stdio-пресет: показывать ли редактор Environment variables (из каталога; custom — всегда да). */
  editableEnv?: boolean;
  /** stdio-пресет: скрыть имя пакета в модалке (из каталога; см. PresetCatalogEntry.hidePackage). */
  hidePackage?: boolean;
  /** Плейсхолдеры-примеры для value-инпутов env (из пресета; custom не несёт). Только UI. */
  envPlaceholders?: Record<string, string>;
  /** Env-ключи с булевой семантикой — нормализуются под coerce.boolean при спавне (из пресета). */
  envBooleans?: string[];
  auth: ConnectorAuth;
  apiKey?: string;
  apiKeyHeader?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  /** OAuth-скоупы (из пресета) — явные, для серверов без скоупов в метадате. */
  scopes?: string[];
  /** Пресет требует юзерские clientId/secret (UI покажет поля). */
  requiresClientCreds?: boolean;
  /** Пост-коннектный вход (из пресета; custom не несёт). */
  signIn?: ConnectorSignIn;
  /** Профиль watch-сервера (из пресета; custom не несёт — как signIn). */
  watch?: WatchProfile;
  /** Политика вотчера (из ХРАНИЛИЩА — юзер-редактируемая, в отличие от watch-профиля). */
  watchPolicy?: WatchPolicy;
  /** Фильтр тулов в реестр агента (из пресета; см. PresetCatalogEntry.toolAllowlist). */
  toolAllowlist?: string[];
  /** Флаги Node перед entry.js (из пресета; см. PresetCatalogEntry.nodeArgs). */
  nodeArgs?: string[];
  /** Файлы в cwd пакета перед спавном (из пресета; см. PresetCatalogEntry.spawnFiles). */
  spawnFiles?: Record<string, string>;
  /** Синтез credentials-файла из env-полей (из пресета; см. CredentialsFileSpec). */
  credentialsFile?: CredentialsFileSpec;
  /** Проговаривание voice_note у тулов (из пресета; см. PresetCatalogEntry.voiceNote). */
  voiceNote?: boolean;
  tarballSha256?: string;
  pinnedToolsHash?: string;
  targetProfileId?: string;
  ownerProfileId?: string;
  allowedProfileIds?: string[];
  enabled: boolean;
  risk: ToolRisk;
}

/** Цель подключения для транспортного слоя (agent/tools/mcp.ts): headers уже посчитаны. */
export interface McpConnectionTarget {
  id: string;
  transport: ConnectorTransport;
  risk: ToolRisk;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** stdio — имя npm-пакета; команду спавна строит stdio-runtime (execPath + entry.js). */
  package?: string;
  packageVersion?: string;
  /** stdio — локальный источник пакета: путь к тарболу npm pack (custom). */
  packageTarball?: string;
  /** stdio — пакет из бандла (пресет) vs из workspace (custom). Читает stdio-runtime. */
  bundled?: boolean;
  url?: string;
  headers?: Record<string, string>;
  /** OAuth-провайдер (http/sse, auth:'oauth') — навешивает менеджер при наличии токенов. */
  authProvider?: OAuthClientProvider;
  /** Профиль watch-сервера. Наличие ⇒ менеджер стартует вотчер поверх tool-клиента. */
  watch?: WatchProfile;
  /** Политика вотчера — читает движок вотчера; в подключение сервера НЕ входит
   *  (connectionKey её не учитывает — смена policy перезапускает только петлю, см. manager). */
  watchPolicy?: WatchPolicy;
  /** Фильтр тулов в реестр агента (сырые имена; нет ⇒ все). Применяют оба клиентских пути. */
  toolAllowlist?: string[];
  /** stdio — флаги Node перед entry.js (спавн: [...nodeArgs, entry, ...args]). */
  nodeArgs?: string[];
  /** stdio — файлы, материализуемые в cwd пакета перед спавном (shim-обходы). */
  spawnFiles?: Record<string, string>;
  /** false — тулы коннектора без voice_note (PresetCatalogEntry.voiceNote). Нет ⇒ voiced. */
  voiceNote?: boolean;
  /** stdio — синтез credentials-файла из env-полей перед спавном (Gmail/Calendar). */
  credentialsFile?: CredentialsFileSpec;
  /** Approved SHA-256 hash of local `.tgz` tarball. */
  tarballSha256?: string;
  /** Pinned SHA-256 hash of remote HTTP/SSE tool definitions. */
  pinnedToolsHash?: string;
  /** Pinned target profile ID for watch connectors. */
  targetProfileId?: string;
  /** True for custom npm packages (must pin exact semver version). */
  requireExactVersion?: boolean;
}

const RISK_TIERS: ToolRisk[] = ['safe', 'sensitive', 'dangerous'];

// Хранилище → workspace/mcp.json (управляет electron-store; connectors + состояние вотчеров).
const store = new Store<{
  connectors: StoredConnector[];
  /** Курсор чтения для каждого коннектора. */
  watchCursors: Record<string, WatchCursor>;
  /** Обработанные id сообщений по коннектору (идемпотентность: повтор ≠ второй ответ). */
  watchSeen: Record<string, string[]>;
}>({
  name: 'mcp',
  cwd: getWorkspaceDir(),
});

// --- доступ к хранилищу ---

function readConnectors(): StoredConnector[] {
  return (store.get('connectors') ?? []).map((c) => decryptConnectorSecrets(c));
}

function writeConnectors(list: StoredConnector[]): void {
  store.set(
    'connectors',
    list.map((c) => encryptConnectorSecrets(c)),
  );
}

/** One-time startup migration: re-encrypt any legacy plaintext secrets in workspace/mcp.json. */
export function migrateConnectorSecrets(): number {
  const raw = store.get('connectors') ?? [];
  if (!raw.some((c) => hasPlaintextConnectorSecrets(c))) return 0;
  writeConnectors(raw.map((c) => decryptConnectorSecrets(c)));
  return 1;
}

/** Все сохранённые коннекторы (как лежат). */
export function getStoredConnectors(): StoredConnector[] {
  return readConnectors();
}

// --- курсоры вотчера ---

/** Персистнутый курсор вотчера коннектора (нет ⇒ undefined). */
export function loadWatchCursor(id: string): WatchCursor | undefined {
  return (store.get('watchCursors') ?? {})[id];
}

/** Сохранить курсор вотчера (движок пишет после обработки батча). */
export function saveWatchCursor(id: string, cursor: WatchCursor): void {
  store.set('watchCursors', { ...(store.get('watchCursors') ?? {}), [id]: cursor });
}

/** Забыть курсор (при удалении коннектора). */
export function clearWatchCursor(id: string): void {
  const cursors = { ...(store.get('watchCursors') ?? {}) };
  if (id in cursors) {
    delete cursors[id];
    store.set('watchCursors', cursors);
  }
}

/** Обработанные id сообщений коннектора (порядок = порядок обработки, хвост — свежие). */
export function loadWatchSeen(id: string): string[] {
  return (store.get('watchSeen') ?? {})[id] ?? [];
}

/** Сохранить обработанные id (вызывающий сам ограничивает длину списка). */
export function saveWatchSeen(id: string, ids: string[]): void {
  store.set('watchSeen', { ...(store.get('watchSeen') ?? {}), [id]: ids });
}

/** Забыть обработанные id (при удалении коннектора). */
export function clearWatchSeen(id: string): void {
  const seen = { ...(store.get('watchSeen') ?? {}) };
  if (id in seen) {
    delete seen[id];
    store.set('watchSeen', seen);
  }
}

/** Известные пресеты сохраняют свой ID и защиту от удаления даже в сборке без паков. */
export function getPreset(id: string): PresetCatalogEntry | undefined {
  return PRESET_CATALOG.find((p) => p.id === id);
}

/** Пресеты, ещё НЕ сконфигуренные (показываются в списке как доступные к настройке). */
export function availablePresets(): PresetCatalogEntry[] {
  const configured = new Set(
    readConnectors()
      .map((c) => c.presetId)
      .filter(Boolean),
  );
  return PRESET_CATALOG.filter((p) => !configured.has(p.id) && isPresetAvailable(p.id));
}

const ANIMATION_PRESET_IDS = new Set(['uvi-motions', 'uvi-dances']);

/** Резолв сохранённого коннектора: для пресета слить идентичность из каталога. */
export function resolveConnector(c: StoredConnector): ResolvedConnector {
  const preset = c.presetId ? getPreset(c.presetId) : undefined;
  // Force all non-animation MCP tools to at least `sensitive` (never silently auto-run as `safe`).
  const rawRisk: ToolRisk =
    c.risk && RISK_TIERS.includes(c.risk) ? c.risk : (preset?.risk ?? 'sensitive');
  const risk: ToolRisk =
    rawRisk === 'safe' && !(preset && ANIMATION_PRESET_IDS.has(preset.id))
      ? 'sensitive'
      : rawRisk;
  const transport: ConnectorTransport =
    preset?.transport ??
    c.transport ??
    (c.package || c.packageTarball || c.command ? 'stdio' : 'http');
  return {
    id: c.id,
    source: preset ? 'preset' : 'custom',
    presetId: c.presetId,
    name: preset?.name ?? c.name ?? c.id,
    description: preset?.description ?? c.description ?? '',
    transport,
    url: preset?.url ?? c.url,
    package: preset?.package ?? c.package,
    packageVersion: preset?.packageVersion ?? c.packageVersion,
    packageTarball: preset ? undefined : c.packageTarball,
    remote: preset?.remote,
    command: c.command,
    // For presets with editableArgs: false (e.g. Playwright), always enforce catalog args.
    args:
      preset && preset.editableArgs === false
        ? preset.args
        : c.args?.length
          ? c.args
          : (preset?.args ?? c.args),
    env: preset?.env || c.env ? { ...(preset?.env ?? {}), ...(c.env ?? {}) } : undefined,
    editableArgs: preset?.editableArgs,
    editableEnv: preset?.editableEnv,
    hidePackage: preset?.hidePackage,
    envPlaceholders: preset?.envPlaceholders,
    envBooleans: preset?.envBooleans,
    auth: preset?.auth ?? c.auth ?? 'none',
    apiKey: c.apiKey,
    apiKeyHeader: preset?.apiKeyHeader ?? c.apiKeyHeader,
    oauthClientId: c.oauthClientId,
    oauthClientSecret: c.oauthClientSecret,
    scopes: preset?.scopes,
    requiresClientCreds: preset?.requiresClientCreds,
    signIn: preset?.signIn,
    watch: preset?.watch,
    watchPolicy: c.watchPolicy,
    toolAllowlist: preset?.toolAllowlist,
    nodeArgs: preset?.nodeArgs,
    spawnFiles: preset?.spawnFiles,
    credentialsFile: preset?.credentialsFile,
    voiceNote: preset?.voiceNote,
    tarballSha256: c.tarballSha256,
    pinnedToolsHash: c.pinnedToolsHash,
    targetProfileId: c.targetProfileId ?? c.ownerProfileId,
    ownerProfileId: c.ownerProfileId,
    allowedProfileIds: c.allowedProfileIds,
    enabled: isConnectorEnabled(c.id),
    risk,
  };
}

/** Каталог и менеджер видят только доступные коннекторы. Сохранённые записи не меняем. */
export function listResolvedConnectors(): ResolvedConnector[] {
  return readConnectors()
    .filter((c) => isPresetAvailable(c.presetId))
    .map(resolveConnector);
}

/** Резолв одного коннектора по id (или undefined). */
export function getResolvedConnector(id: string): ResolvedConnector | undefined {
  const c = readConnectors().find((x) => x.id === id);
  return c && isPresetAvailable(c.presetId) ? resolveConnector(c) : undefined;
}

/**
 * Посчитать HTTP-заголовки авторизации из резолвнутого коннектора (apikey → заголовок;
 * none/oauth → пусто; OAuth обрабатывается отдельно). Пустой ключ apikey → без заголовка.
 */
function authHeaders(c: ResolvedConnector): Record<string, string> | undefined {
  if (c.auth !== 'apikey' || !c.apiKey) return undefined;
  if (c.apiKeyHeader) return { [c.apiKeyHeader]: c.apiKey };
  return { Authorization: `Bearer ${c.apiKey}` };
}

// Falsy-значения булевых env (регистронезависимо, trim). Пусто/false/0/no/off → выкл; иначе → вкл.
const FALSY_BOOL_ENV = new Set(['', 'false', '0', 'no', 'off']);

/**
 * Нормализовать булевы env-ключи (envBooleans) под `z.coerce.boolean()` сервера ПЕРЕД спавном:
 * пользователь пишет привычные true/false, а серверу нужно вкл → `"true"` / выкл → `""` (иначе
 * Boolean("false")===true — ловушка). Не-булевы ключи не трогаем. Пустой список/env → как есть.
 */
function normalizeBoolEnv(
  env: Record<string, string> | undefined,
  boolKeys: string[] | undefined,
): Record<string, string> | undefined {
  if (!env || !boolKeys?.length) return env;
  const out = { ...env };
  for (const k of boolKeys) {
    if (k in out) out[k] = FALSY_BOOL_ENV.has(out[k].trim().toLowerCase()) ? '' : 'true';
  }
  return out;
}

/** Построить транспортную цель из резолвнутого коннектора (headers посчитаны из auth). */
export function toConnectionTarget(c: ResolvedConnector): McpConnectionTarget {
  return {
    id: c.id,
    transport: c.transport,
    risk: c.risk,
    command: c.command,
    args: c.args,
    env: normalizeBoolEnv(c.env, c.envBooleans), // булевы true/false → coerce.boolean сервера
    package: c.package,
    packageVersion: c.packageVersion,
    packageTarball: c.packageTarball,
    // stdio-источник пакета: bundled (resources/mcp-stdio) только у пресета БЕЗ remote-флага; custom
    // и remote-пресет идут одной веткой (workspace + ленивая arborist-установка).
    bundled: c.source === 'preset' && !c.remote,
    url: c.url,
    headers: authHeaders(c),
    watch: c.watch,
    watchPolicy: c.watchPolicy,
    toolAllowlist: c.toolAllowlist,
    nodeArgs: c.nodeArgs,
    spawnFiles: c.spawnFiles,
    credentialsFile: c.credentialsFile,
    voiceNote: c.voiceNote,
    tarballSha256: c.tarballSha256,
    pinnedToolsHash: c.pinnedToolsHash,
    targetProfileId: c.targetProfileId,
    requireExactVersion: c.source === 'custom' && c.transport === 'stdio' && !c.packageTarball,
  };
}

/**
 * Ключ соединения: меняется ⇒ переподключить (refresh diff). Учитывает транспорт + адрес +
 * посчитанные заголовки/команду (не enabled/risk — их обрабатываем отдельно).
 */
export function connectionKey(t: McpConnectionTarget): string {
  return JSON.stringify({
    tr: t.transport,
    c: t.command ?? null,
    a: t.args ?? null,
    // nodeArgs — часть команды спавна (как args). Содержимое spawnFiles в ключ не входит:
    // файлы перезаписываются при каждом спавне, а меняются только с релизом (рестарт и так).
    na: t.nodeArgs ?? null,
    e: t.env ?? null,
    p: t.package ?? null,
    pv: t.packageVersion ?? null,
    // Путь тарбола — часть ИСТОЧНИКА (смена файла ⇒ reconnect); пересборку того же файла ловит
    // не ключ, а штамп mtime+size в ensureInstalled при следующем поднятии.
    pt: t.packageTarball ?? null,
    u: t.url ?? null,
    h: t.headers ?? null,
  });
}

// --- CRUD ---

/** Черновик кастомного коннектора из UI (без id). */
export type CustomConnectorDraft = Omit<StoredConnector, 'id' | 'presetId'>;

/** Добавить кастомный коннектор (присваивает id, pins owner profile). */
export function addCustomConnector(draft: CustomConnectorDraft): StoredConnector {
  const list = readConnectors();
  const activeProfile = getActiveProfileId();
  const connector: StoredConnector = {
    ...draft,
    id: randomUUID(),
    ownerProfileId: activeProfile,
    allowedProfileIds: [activeProfile],
    targetProfileId: draft.targetProfileId ?? activeProfile,
  };
  list.push(connector);
  writeConnectors(list);
  setConnectorEnabled(connector.id, true);
  return connector;
}

/** Частично обновить коннектор по id. presetId/id менять нельзя. Возвращает обновлённый. */
export function updateConnector(
  id: string,
  patch: Partial<StoredConnector>,
): StoredConnector | null {
  const list = readConnectors();
  const idx = list.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const { id: _id, presetId: _p, ...safe } = patch;
  void _id;
  void _p;
  list[idx] = { ...list[idx], ...safe };
  writeConnectors(list);
  return list[idx];
}

/** Удалить коннектор по id (+ состояние его вотчера, чтобы не копить осиротевшие записи). */
export function removeConnector(id: string): void {
  writeConnectors(readConnectors().filter((c) => c.id !== id));
  clearWatchCursor(id);
  clearWatchSeen(id);
  writeConnectorEnabled(id, false);
  clearFlagInOtherProfiles('connectorsEnabled', id);
}

// --- включённость (у профиля; нет записи = выключен) ---

function isConnectorEnabled(id: string): boolean {
  return settings.get('connectorsEnabled')?.[id] === true;
}

function writeConnectorEnabled(id: string, enabled: boolean): void {
  const map = { ...(settings.get('connectorsEnabled') ?? {}) };
  if (enabled) {
    map[id] = true;
  } else {
    delete map[id];
  }
  settings.set('connectorsEnabled', map);
}

/** Включить/выключить коннектор в активном профиле (enforces per-profile credential grant). */
export function setConnectorEnabled(id: string, enabled: boolean, explicitGrant = false): void {
  const list = readConnectors();
  const c = list.find((x) => x.id === id);
  if (!c || !isPresetAvailable(c.presetId)) return;
  if (enabled) {
    const active = getActiveProfileId();
    const hasSecrets = !!(
      c.apiKey ||
      c.oauthClientSecret ||
      (c.env && Object.values(c.env).some((v) => v.trim().length > 0))
    );
    if (
      hasSecrets &&
      c.allowedProfileIds &&
      c.allowedProfileIds.length > 0 &&
      !c.allowedProfileIds.includes(active)
    ) {
      if (!explicitGrant) {
        throw new Error(
          'This connector holds credentials scoped to another profile. Grant explicit profile access before enabling it here.',
        );
      }
      c.allowedProfileIds = [...c.allowedProfileIds, active];
      writeConnectors(list);
    }
  }
  writeConnectorEnabled(id, enabled);
}

/** Explicitly grant the active profile permission to use an existing connector's credentials. */
export function grantConnectorProfileAccess(id: string): void {
  setConnectorEnabled(id, true, true);
}

/** Pin an inbound watch connector to a specific target profile ID. */
export function setConnectorTargetProfile(id: string, profileId: string): StoredConnector | null {
  return updateConnector(id, { targetProfileId: profileId });
}

/**
 * Сконфигурировать пресет (создать сохранённый коннектор с presetId, если ещё нет; иначе
 * обновить секреты). Идентичность придёт из каталога при резолве. Включает коннектор в
 * активном профиле.
 */
export function configurePreset(
  presetId: string,
  config?: {
    apiKey?: string;
    oauthClientId?: string;
    oauthClientSecret?: string;
    // Override дефолтных args/env stdio-пресета (пусто ⇒ резолв вернёт дефолт каталога).
    args?: string[];
    env?: Record<string, string>;
  },
): StoredConnector | null {
  const preset = getPreset(presetId);
  if (!preset || !isPresetAvailable(preset.id)) return null;
  const list = readConnectors();
  let c = list.find((x) => x.presetId === presetId);
  const activeProfile = getActiveProfileId();
  if (!c) {
    // id пресет-коннектора = presetId (одна конфигурация на пресет; префикс тулов = presetId).
    c = {
      id: presetId,
      presetId,
      ownerProfileId: activeProfile,
      allowedProfileIds: [activeProfile],
      ...(preset.watch ? { targetProfileId: activeProfile } : {}),
    };
    list.push(c);
  } else {
    if (!c.allowedProfileIds) c.allowedProfileIds = [activeProfile];
    else if (!c.allowedProfileIds.includes(activeProfile)) {
      c.allowedProfileIds = [...c.allowedProfileIds, activeProfile];
    }
    if (preset.watch && !c.targetProfileId) c.targetProfileId = activeProfile;
  }
  if (config) {
    if (config.apiKey !== undefined) c.apiKey = config.apiKey;
    if (config.oauthClientId !== undefined) c.oauthClientId = config.oauthClientId;
    if (config.oauthClientSecret !== undefined) c.oauthClientSecret = config.oauthClientSecret;
    if (config.args !== undefined) c.args = config.args;
    if (config.env !== undefined) c.env = config.env;
  }
  writeConnectors(list);
  setConnectorEnabled(c.id, true);
  return c;
}

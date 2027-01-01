import Store from 'electron-store';
import { getWorkspaceDir } from './paths';
import { getProfileDir, listProfiles } from './profiles/registry';
import type { ModulesSettings } from './modules/types';
import type { SearchSettings } from './search/types';
import { decryptOptionalSecret, encryptOptionalSecret } from './security/secrets';
import {
  decryptModulesSettings,
  decryptSearchSettings,
  encryptModulesSettings,
  encryptSearchSettings,
  hasPlaintextModulesSecrets,
  hasPlaintextSearchSecrets,
} from './security/store-secrets';
import { isEncryptedSecret } from './security/secrets';

export type ThemePreference = 'light' | 'dark' | 'auto';

/**
 * Режим прослушивания микрофона (зеркало VoiceMode renderer'а):
 * `ptt` — push-to-talk (удерживание кнопки/клавиши), `always` — непрерывный VAD.
 */
export type VoiceMode = 'ptt' | 'always';

/**
 * Строгость голосового перебивания (barge-in) в режиме ALWAYS: пресет «насколько
 * легко перебить агента, пока он говорит». Чем строже (`low`), тем труднее
 * перебить — устойчивее к эху собственного TTS и фоновому шуму; `high` —
 * перебивается легче, но выше риск ложных срабатываний. Числа пресетов живут в
 * renderer (COGNITIVE_CONFIG.voice.bargeIn), здесь — только выбор уровня.
 */
export type BargeInSensitivity = 'low' | 'medium' | 'high';

/** Сохранённое положение модели на Home (зеркало AvatarTransform движка). */
export interface AvatarTransform {
  rotationX: number;
  rotationY: number;
  scale: number;
  offsetY: number;
}

// ============================================
// Настройки: общие и профильные
// ============================================
// Ключи разделены на два файла: ОБЩИЕ (`workspace/config.json` — приложение целиком)
// и ПРОФИЛЬНЫЕ (`workspace/profiles/<id>/config.json` — у каждого персонажа свои).
// Вызывающим это разделение не видно: `store.get/set/delete` по имени ключа сами
// идут в нужный файл (фасад внизу модуля). Новый ключ кладётся в один из двух
// интерфейсов; профильный ещё и в PROFILE_KEYS — без этого не соберётся.

/** Общие настройки приложения (`workspace/config.json`). */
export interface AppSettings {
  themePreference: ThemePreference;
  /**
   * Язык интерфейса (i18n): код BCP 47 ('en', 'ru', 'pt-BR', 'zh-Hans'…).
   * Не задан = первый запуск — renderer берёт системный язык (navigator.language),
   * если тот поддерживается, иначе 'en'. Список доступных локалей знает только
   * renderer (src/renderer/src/i18n/); main хранит значение и валидирует форму
   * строки на границе IPC (`settings:setUiLanguage`).
   */
  uiLanguage?: string;
  /**
   * Режим прослушивания микрофона PTT/ALWAYS — персист выбора между
   * запусками: фоновый сценарий трея живёт в ALWAYS, откат в PTT после рестарта
   * молча «глушил» бы агента. Включённость самого МИКРОФОНА не персистится
   * (осознанно: автозахват микрофона при старте — неожиданное поведение).
   */
  micMode?: VoiceMode;
  /** Глобальная комбинация для one-shot разговора с компаньоном (Electron accelerator). */
  companionHotkey?: string;
  /**
   * API-сервер: opt-in HTTP-вход к агенту
   * (POST /v1/message). По умолчанию ВЫКЛ — сервер не создаётся вовсе.
   */
  apiServerEnabled?: boolean;
  /** Порт API-сервера (дефолт — DEFAULT_API_SERVER_PORT в api-server/index.ts). */
  apiServerPort?: number;
  /**
   * Bind 0.0.0.0 (доступ из локальной сети) вместо 127.0.0.1. По умолчанию ВЫКЛ;
   * токен и содержимое запросов передаются по HTTP без TLS.
   */
  apiServerLan?: boolean;
  /**
   * Bearer-токен API (обязателен на каждый запрос): генерится при первом включении
   * сервера, перевыпускается кнопкой Regenerate. Encrypted at rest via safeStorage.
   */
  apiServerToken?: string;
  /** Target profile ID pinned for Local HTTP API turns (never dynamically follows active profile). */
  apiServerProfileId?: string;
  /** Pre-approved webhook domains or URL prefixes (empty = webhooks disabled). */
  apiServerWebhookAllowlist?: string[];
  /** Optional HMAC-SHA256 signing secret for outbound webhooks (encrypted at rest). */
  apiServerWebhookSecret?: string;
  /** Per-token capability scopes for Local HTTP API turns. */
  apiServerScopes?: {
    allowTools?: boolean;
    allowSendFile?: boolean;
    allowSaveAttachment?: boolean;
    allowResetSession?: boolean;
    allowVoice?: boolean;
    allowAttachments?: boolean;
  };
  /** Quit the app completely on main window close instead of hiding to tray. */
  quitOnWindowClose?: boolean;
  /** Auto-mute microphone when main window hides to system tray (default true). */
  muteMicOnTrayHide?: boolean;
  /** Global Push-to-Talk accelerator hotkey (Electron accelerator). */
  globalPttHotkey?: string;
  /** Optional explicit allowlist of app names permitted for open_app. */
  openAppAllowlist?: string[];
  /** Статистика установки и запусков. Действует в сборках с настроенной GA4. */
  analyticsEnabled?: boolean;
  /**
   * Случайный UUID установки сохраняем перед первой отправкой статистики.
   * При удалении данных приложения следующая отправка создаст новый ID.
   */
  analyticsInstallId?: string;
  /**
   * Id дефолтных аватаров, уже засиженных в workspace/avatars (замена
   * булева флага `avatarsSeeded`): сид идёт ПО ID — новый дефолт в обновлении
   * доезжает и до старых установок, а удалённый пользователем дефолт не
   * «воскресает» (его id остаётся в списке). Прежний ключ `avatarsSeeded` в
   * config.json старых установок просто осиротел — не читается, безвреден.
   */
  seededAvatarIds?: string[];
  /** Стартовые клипы, обработанные один раз для всего workspace. */
  seededIdleAnimationIds?: string[];
  /**
   * Стартовые навыки копируем один раз. После удаления пользователем
   * при следующем запуске они не должны появиться снова.
   */
  skillsSeeded?: boolean;
}

/** Профильные настройки — свои у каждого профиля (`workspace/profiles/<id>/config.json`). */
export interface ProfileSettings {
  /** Id выбранного аватара (файл в workspace/avatars/). Источник истины «какая модель грузится». */
  selectedAvatarId?: string;
  avatarTransform?: AvatarTransform;
  /** Отсутствие ключа в новом или существующем профиле означает «включено». */
  openAniGesturesEnabled?: boolean;
  idleAnimationsEnabled?: boolean;
  /**
   * Ручной пропуск кликов действует на всё окно компаньона, включая аватар
   * и область изменения размера. Вернуть управление можно из трея или через
   * UI «Companion Settings» в Home.
   */
  companionClickThrough?: boolean;
  /**
   * Ресайз окна-компаньона мышью: пропорции окна как на Home,
   * размер запоминается множителем `companionScale`. Применяется реактивно
   * (`setResizable`); переключатели — контекстное меню компаньона и модалка
   * Companion Settings. Дефолт выключен: связка «прозрачное окно + ресайз» в
   * Electron оговорена как ненадёжная на части платформ.
   */
  companionResizable?: boolean;
  /** Уголки-метки по углам окна-компаньона — видно, где края прозрачного окна. Реактивно. */
  companionShowCorners?: boolean;
  /** Ответы на взаимодействия включены, пока пользователь их не отключил. */
  companionInteractionReplies?: boolean;
  /**
   * Масштаб окна-компаньона относительно полного кадра Home (1 = исходный размер).
   * Значение в пределах COMPANION_SCALE_MIN/MAX сохраняется по окончании ресайза.
   */
  companionScale?: number;
  /**
   * Для каждого модуля храним список провайдеров и ID выбранной записи.
   * Ключи API сохраняются в config.json активного профиля в открытом виде.
   * До первой настройки модули пусты.
   */
  modules?: ModulesSettings;
  /**
   * Настройки UI «Modules → Web Search» и ключи поиска хранятся отдельно
   * от modules. Без выбранного провайдера web_search возвращает подсказку
   * по настройке. Ключи также записываются в открытом виде.
   */
  search?: SearchSettings;
  /**
   * В пределах профиля озвучка общая для Home, чата и трея. Если ключа нет,
   * считаем голос выключенным при отсутствии активного TTS. Формула должна
   * совпадать в конструкторе оркестратора и в settings:getMuted. Появление
   * активного TTS включает голос через autoUnmuteOnTtsActivated.
   */
  muted?: boolean;
  /**
   * Голосовое перебивание (barge-in) в режиме ALWAYS: разрешить прерывать речь
   * агента, начав говорить. По умолчанию ВЫКЛ (см. DEFAULT_BARGE_IN_*). Кнопка
   * Stop и PTT-barge-in от этого флага НЕ зависят — они всегда работают.
   */
  bargeInAlways?: boolean;
  /** Строгость barge-in в ALWAYS (см. BargeInSensitivity). */
  bargeInSensitivity?: BargeInSensitivity;
  /**
   * В режиме ALWAYS ищем обращение в распознанном тексте в начале сегмента
   * или после знаков препинания (agent/wake-word.ts). PTT и разовый захват
   * обходят эту проверку. По умолчанию она выключена. При включении
   * settings:setWakeWord требует непустое имя.
   */
  wakeWordEnabled?: boolean;
  /** Одно обращение или несколько вариантов через запятую. */
  wakeWordName?: string;
  /**
   * Распознавание говорящих по голосу:
   * per-utterance эмбеддинг + галерея друзей → метка `[Имя]:` на голосовых репликах.
   * По умолчанию ВЫКЛ (opt-in в Settings; дефолт — DEFAULT_SPEAKER_ID_ENABLED в
   * src/main/speakers/). Галерея голосов живёт отдельно (workspace/speakers.json).
   */
  speakerIdEnabled?: boolean;
  /**
   * Субтитры поверх аватара: включённость оверлея на Home и в
   * окне-компаньоне. Текст — живой стрим ответа (как в ChatPage) либо последняя
   * завершённая реплика агента. Показываются независимо от Mute (в голосовом
   * режиме текст обгоняет озвучку — то же поведение, что в ChatPage). Дефолты и
   * пределы — DEFAULT_SUBTITLES / SUBTITLES_* ниже; чтение с фолбэками — в
   * ipc/settings.ts (readSubtitles).
   */
  subtitlesEnabled?: boolean;
  /** Размер шрифта субтитров, px (SUBTITLES_FONT_SIZE_MIN..MAX). */
  subtitlesFontSize?: number;
  /** Цвет шрифта субтитров, hex `#rrggbb`. */
  subtitlesColor?: string;
  /** Прятать субтитры после конца ответа (через subtitlesHideDelaySec). */
  subtitlesAutoHide?: boolean;
  /** Задержка автоскрытия субтитров, сек (SUBTITLES_HIDE_DELAY_*). */
  subtitlesHideDelaySec?: number;
  /**
   * Политика подтверждений при отсутствии постоянного разрешения.
   * По умолчанию balanced автоматически разрешает только safe (agent/approval.ts).
   */
  agentApprovalPolicy?: 'ask' | 'balanced' | 'autonomous';
  /** Точечный allowlist инструментов «всегда разрешать» (выбор «Allow always»). */
  agentToolAllowlist?: string[];
  /**
   * Общий выключатель встроенных инструментов (Settings → Tools). Нет ключа ⇒
   * включено. Выключено ⇒ тулов страницы нет, ручные состояния (builtinToolsDisabled)
   * сохраняются. MCP-тулы и speaker-тулы не затрагивает. См. agent/builtin-tools.ts.
   */
  builtinToolsEnabled?: boolean;
  /**
   * Встроенные тулы, выключенные вручную на странице Settings → Tools. Храним
   * ВЫКЛЮЧЕННЫЕ, чтобы новые тулы из будущих задач появлялись включёнными; неизвестные
   * имена (тул снят/переименован) игнорируются.
   */
  builtinToolsDisabled?: string[];
  /**
   * Разрешённые корни для чтения, поиска и изменения файлов встроенными
   * инструментами. При отсутствии ключа getAgentFsRoots в agent/fs-access.ts
   * сохраняет доступные Desktop, Documents и Downloads. Явный [] закрывает доступ.
   */
  agentFsRoots?: string[];
  /**
   * Каталог навыков общий, включение хранится по имени папки для каждого
   * профиля. Отсутствие записи означает, что навык выключен. Запись
   * вычищается при удалении скилла. Мапа всегда пишется целиком
   * (store.set('skillsEnabled', map)) — electron-store трактует точки в путях ключей,
   * а id тут — слаги без точек, но дисциплина единая.
   */
  skillsEnabled?: Record<string, boolean>;
  /**
   * Одноразовое автоотключение скилла first-meeting: при первом
   * появлении ЗАПОЛНЕННОГО профиля (USER.md ≠ сид-шаблон) refreshContext выключает
   * скилл видимым способом (skillsEnabled — свитч на Skills-странице) и ставит этот
   * флаг. Больше свитч НЕ трогаем никогда: включил обратно пользователь — его
   * решение (автовключения/повторного автовыключения нет по дизайну).
   */
  firstMeetingAutoDisabled?: boolean;
  /**
   * Включённость MCP-коннекторов по id: конфиги и авторизация коннекторов
   * общие (workspace/mcp.json), а включён ли коннектор — решает профиль. Нет записи =
   * ВЫКЛЮЧЕН (как у skillsEnabled). Пишется целиком, по образцу skillsEnabled.
   */
  connectorsEnabled?: Record<string, boolean>;
  /** Per-tool disabled map for MCP connectors (`connectorId__toolName` -> true). */
  mcpDisabledTools?: Record<string, boolean>;
  /** Explicit tool allowlist for external/unattended sessions (API, group chats). */
  externalSessionTools?: string[];
}

/**
 * Дефолтный глобальный хоткей компаньона — осознанная комбинация (не bare-клавиша).
 * Без Space: семейство ⌃Space на macOS часто занято переключателем раскладки/
 * лаунчерами, и такую комбинацию перехватывает чужой глобальный хоткей.
 */
export const DEFAULT_COMPANION_HOTKEY = 'Control+Shift+J';

/** «Клик насквозь» окна-компаньона по умолчанию выключен (окно перетаскивается мышью). */
export const DEFAULT_COMPANION_CLICK_THROUGH = false;

/** Ресайз окна-компаньона мышью по умолчанию выключен (включение — явное). */
export const DEFAULT_COMPANION_RESIZABLE = false;

/** Уголки по углам окна-компаньона по умолчанию скрыты. */
export const DEFAULT_COMPANION_SHOW_CORNERS = false;

/**
 * Пределы масштаба окна-компаньона относительно кадра с Home. Нижний — чтобы
 * прозрачное окно нельзя было сжать до неуловимой точки; верхний — рендер идёт
 * постоянно, а 2× по стороне — это уже 4× пикселей на кадр. Сверху окно
 * дополнительно ограничено рабочей областью экрана (ipc/companion.ts).
 */
export const COMPANION_SCALE_MIN = 0.5;
export const COMPANION_SCALE_MAX = 2;

/** Barge-in в ALWAYS по умолчанию выключен (opt-in: эхо/ложные срабатывания). */
export const DEFAULT_BARGE_IN_ALWAYS = false;
/** Дефолтная строгость barge-in — сбалансированная. */
export const DEFAULT_BARGE_IN_SENSITIVITY: BargeInSensitivity = 'medium';

/** Wake word по умолчанию выключен (opt-in: гейт адресации по имени в ALWAYS). */
export const DEFAULT_WAKE_WORD_ENABLED = false;

/** Дефолтный режим прослушивания — ALWAYS (совпадает с COGNITIVE_CONFIG.voice.mode renderer'а). */
export const DEFAULT_MIC_MODE: VoiceMode = 'always';

/**
 * Плейсхолдер Mute для трея до первого репорта renderer'а. Настоящий
 * дефолт настройки — производный («нет активного TTS»), см. AppSettings.muted.
 */
export const DEFAULT_MUTED = false;

/**
 * Субтитры включаются в UI «Settings → Appearance» или на последнем
 * шаге текстовой настройки, где переключатель изначально включён.
 * До выбора пользователя они скрыты.
 */
export const DEFAULT_SUBTITLES = {
  enabled: false,
  fontSize: 18,
  color: '#ffffff',
  autoHide: true,
  hideDelaySec: 10,
} as const;

/**
 * Пределы настроек субтитров — валидация на границе IPC (settings:setSubtitles).
 * ⚠️ Зеркалятся в UI (Slider/NumberInput в pages/Settings/AppearancePage.tsx) —
 * при изменении править оба места.
 */
export const SUBTITLES_FONT_SIZE_MIN = 12;
export const SUBTITLES_FONT_SIZE_MAX = 32;
export const SUBTITLES_HIDE_DELAY_MIN_SEC = 1;
export const SUBTITLES_HIDE_DELAY_MAX_SEC = 300;

/**
 * Отправку статистики можно отключить в UI «Settings → Privacy».
 * Состав событий определён в analytics/index.ts.
 */
export const DEFAULT_ANALYTICS_ENABLED = false;

// ============================================
// Фасад хранилища
// ============================================

type Settings = AppSettings & ProfileSettings;
type SettingsKey = keyof Settings;

// Профильные ключи. Record по keyof — компилятор не даст добавить ключ в
// ProfileSettings и забыть его здесь (а иначе он молча писался бы в общий файл).
const PROFILE_KEYS: Record<keyof ProfileSettings, true> = {
  selectedAvatarId: true,
  avatarTransform: true,
  openAniGesturesEnabled: true,
  idleAnimationsEnabled: true,
  companionClickThrough: true,
  companionResizable: true,
  companionShowCorners: true,
  companionInteractionReplies: true,
  companionScale: true,
  modules: true,
  search: true,
  muted: true,
  bargeInAlways: true,
  bargeInSensitivity: true,
  wakeWordEnabled: true,
  wakeWordName: true,
  speakerIdEnabled: true,
  subtitlesEnabled: true,
  subtitlesFontSize: true,
  subtitlesColor: true,
  subtitlesAutoHide: true,
  subtitlesHideDelaySec: true,
  agentApprovalPolicy: true,
  agentToolAllowlist: true,
  builtinToolsEnabled: true,
  builtinToolsDisabled: true,
  agentFsRoots: true,
  skillsEnabled: true,
  firstMeetingAutoDisabled: true,
  connectorsEnabled: true,
  mcpDisabledTools: true,
  externalSessionTools: true,
};

/** Список профильных ключей (перенос старой установки разбирает по нему config.json). */
export const PROFILE_SETTING_KEYS = Object.keys(PROFILE_KEYS) as (keyof ProfileSettings)[];

function isProfileKey(key: SettingsKey): boolean {
  return key in PROFILE_KEYS;
}

// Оба файла типизированы общим Settings: какой ключ в какой файл идёт, решает
// isProfileKey, а не тип инстанса — так фасаду не нужны приведения типов.
// Общий config.json лежит в userData/workspace/, имя файла дефолтное (`config`).
const appStore = new Store<Settings>({ cwd: getWorkspaceDir() });

// Инстанс профильного файла привязан к папке: при смене активного профиля
// getProfileDir() вернёт другую папку, и следующий доступ откроет её файл.
let profileStore: { dir: string; store: Store<Settings> } | null = null;

function activeProfileStore(): Store<Settings> {
  const dir = getProfileDir();
  if (profileStore?.dir !== dir) profileStore = { dir, store: new Store<Settings>({ cwd: dir }) };
  return profileStore.store;
}

function storeFor(key: SettingsKey): Store<Settings> {
  return isProfileKey(key) ? activeProfileStore() : appStore;
}

function decryptSettingValue<K extends SettingsKey>(key: K, value: Settings[K]): Settings[K] {
  if (value === undefined) return value;
  if (key === 'apiServerToken' || key === 'apiServerWebhookSecret') {
    return decryptOptionalSecret(value as string | undefined) as Settings[K];
  }
  if (key === 'modules') {
    return decryptModulesSettings(value as ModulesSettings | undefined) as Settings[K];
  }
  if (key === 'search') {
    return decryptSearchSettings(value as SearchSettings | undefined) as Settings[K];
  }
  return value;
}

function encryptSettingValue<K extends SettingsKey>(key: K, value: Settings[K]): Settings[K] {
  if (value === undefined) return value;
  if (key === 'apiServerToken' || key === 'apiServerWebhookSecret') {
    return encryptOptionalSecret(value as string | undefined) as Settings[K];
  }
  if (key === 'modules') {
    return encryptModulesSettings(value as ModulesSettings | undefined) as Settings[K];
  }
  if (key === 'search') {
    return encryptSearchSettings(value as SearchSettings | undefined) as Settings[K];
  }
  return value;
}

/**
 * Настройки приложения: общие ключи — в общем файле, профильные — в файле активного
 * профиля. Sensitive keys are transparently encrypted/decrypted via Electron safeStorage.
 */
export const store = {
  get<K extends SettingsKey>(key: K): Settings[K] {
    return decryptSettingValue(key, storeFor(key).get(key));
  },
  set<K extends SettingsKey>(key: K, value: Settings[K]): void {
    storeFor(key).set(key, encryptSettingValue(key, value));
  },
  delete(key: SettingsKey): void {
    storeFor(key).delete(key);
  },
};

/**
 * Настройки профиля по его папке — для операций, которым нужен НЕ активный профиль:
 * создание профиля, перенос установки, проверки «используется в другом профиле».
 */
export function profileSettingsAt(dir: string): Store<ProfileSettings> {
  return new Store<ProfileSettings>({ cwd: dir });
}

/**
 * One-time startup migration: re-encrypt any legacy plaintext secrets in workspace/config.json
 * and ALL profile config.json files (active and inactive) via safeStorage.
 */
export function migrateStoreSecrets(): number {
  let count = 0;
  const rawToken = appStore.get('apiServerToken');
  if (typeof rawToken === 'string' && rawToken.length > 0 && !isEncryptedSecret(rawToken)) {
    appStore.set('apiServerToken', encryptOptionalSecret(rawToken));
    count++;
  }
  const rawWh = appStore.get('apiServerWebhookSecret');
  if (typeof rawWh === 'string' && rawWh.length > 0 && !isEncryptedSecret(rawWh)) {
    appStore.set('apiServerWebhookSecret', encryptOptionalSecret(rawWh));
    count++;
  }
  const profiles = listProfiles();
  const profileDirs =
    profiles.length > 0 ? profiles.map((p) => getProfileDir(p.id)) : [getProfileDir()];
  for (const dir of profileDirs) {
    const ps = profileSettingsAt(dir);
    const rawModules = ps.get('modules');
    if (rawModules && hasPlaintextModulesSecrets(rawModules)) {
      ps.set('modules', encryptModulesSettings(rawModules));
      count++;
    }
    const rawSearch = ps.get('search');
    if (rawSearch && hasPlaintextSearchSecrets(rawSearch)) {
      ps.set('search', encryptSearchSettings(rawSearch));
      count++;
    }
  }
  return count;
}

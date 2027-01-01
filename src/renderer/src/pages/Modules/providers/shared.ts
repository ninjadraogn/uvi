import i18n from '@renderer/i18n';
import type { ModuleId, ProviderConfig, ProviderDraft, TTSFormat } from '../types';

// Общие части форм провайдеров. Сами формы — отдельный компонент на каждый kind
// (см. соседние *Form.tsx): осознанно дублируем базовые поля (name/model),
// чтобы не плодить мега-форму с условиями (требование задачи — десятки будущих
// провайдеров с разными способами авторизации). Здесь — только то, что
// действительно общее: контракт пропсов и сборка доп-полей модуля.
// Подписи групп Autocomplete берутся напрямую из инстанса i18n (это
// не React-модуль): функции зовутся из рендера форм, которые сами подписаны на
// смену языка через useTranslation — пересчёт происходит вместе с ней.

export interface ProviderFormProps {
  module: ModuleId;
  /** Идёт сохранение (дизейбл submit). */
  saving: boolean;
  /**
   * Редактируемый провайдер: задан → форма префиллит поля из него
   * (включая сохранённый API-ключ — он маскирован в PasswordInput). Страница передаёт
   * initial только форме его kind; формы дополнительно сужают по kind (страховка типов).
   */
  initial?: ProviderConfig;
  /**
   * Варианты для поля Model. Даже при пустом каталоге форму можно
   * заполнить вручную.
   */
  modelSuggestions?: ModelSuggestionsData;
  /** Идёт загрузка живого каталога моделей (лоадер в поле Model). */
  modelsLoading?: boolean;
  /**
   * Ввод ключа в формах с закрытыми каталогами. Страница ждёт паузы
   * во вводе, затем запрашивает модели или голоса.
   */
  onApiKeyInput?: (apiKey: string) => void;
  /**
   * Kind-зависимая подсказка каталогу моделей: OpenCode сообщает
   * выбранный план ('go' | 'zen'), Ollama / LM Studio Local — baseURL локального
   * сервера. Страница интерпретирует по editorKind и перезапрашивает подсказки
   * (для baseURL — с debounce, как у ключа).
   */
  onCatalogHint?: (hint: string) => void;
  /**
   * Подсказки для поля Voice в ModuleExtraFields. Поставщиков с каталогом
   * голосов определяет VOICE_KINDS в ModuleDetail.
   */
  voiceSuggestions?: VoiceSuggestionsData;
  /** Идёт загрузка живого списка голосов (лоадер в поле Voice). */
  voicesLoading?: boolean;
  /** Отдать собранный черновик наверх (валидация — на стороне main). */
  onSubmit: (draft: ProviderDraft) => void;
  onCancel: () => void;
}

/** Подсказки моделей (зеркало ModelSuggestions из preload — формы не тянут стор). */
export interface ModelSuggestionsData {
  suggested: string[];
  all: string[];
}

/** Вариант голоса (зеркало VoiceOption из preload): value = voice_id, label = имя. */
export interface VoiceOptionData {
  value: string;
  label?: string;
}

/** Подсказки голосов TTS (зеркало VoiceSuggestions из preload). */
export interface VoiceSuggestionsData {
  suggested: VoiceOptionData[];
  all: VoiceOptionData[];
}

/**
 * data для Autocomplete поля Voice: группы «Suggested» и «All voices» из value
 * (в инпуте и провайдере живёт voice_id). Имена голосов рисует renderOption по
 * карте voiceLabels (у ElevenLabs id — непрозрачный хэш, без имён список слеп).
 */
export function voiceAutocompleteData(
  s: VoiceSuggestionsData | undefined,
): { group: string; items: string[] }[] {
  if (!s) return [];
  const groups: { group: string; items: string[] }[] = [];
  if (s.suggested.length > 0) {
    groups.push({
      group: i18n.t('modules:form.suggested'),
      items: s.suggested.map((v) => v.value),
    });
  }
  if (s.all.length > 0) {
    groups.push({ group: i18n.t('modules:form.allVoices'), items: s.all.map((v) => v.value) });
  }
  return groups;
}

/** Карта value → label для renderOption поля Voice (только голоса с именем). */
export function voiceLabels(s: VoiceSuggestionsData | undefined): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const v of [...(s?.suggested ?? []), ...(s?.all ?? [])]) {
    if (v.label) labels[v.value] = v.label;
  }
  return labels;
}

/**
 * data для Autocomplete поля Model: группы «Suggested» (пресеты) и «All models»
 * (живой каталог). Пустые группы не рендерим; совсем без данных — пустой массив
 * (Autocomplete без дропдауна = обычный инпут).
 */
export function modelAutocompleteData(
  s: ModelSuggestionsData | undefined,
): { group: string; items: string[] }[] {
  if (!s) return [];
  const groups: { group: string; items: string[] }[] = [];
  if (s.suggested.length > 0) {
    groups.push({ group: i18n.t('modules:form.suggested'), items: s.suggested });
  }
  if (s.all.length > 0) groups.push({ group: i18n.t('modules:form.allModels'), items: s.all });
  return groups;
}

/** Значения доп-полей модуля (language для stt, voice/format для tts, capability для llm). */
export interface ExtraValues {
  language: string;
  voice: string;
  format: TTSFormat;
  /** LLM: поддержка инструментов (function-calling). Default-on. */
  supportsTools: boolean;
  /** LLM: мультимодальность (зрение). Default-on в форме нового провайдера. */
  supportsVision: boolean;
}

export const DEFAULT_EXTRAS: ExtraValues = {
  language: '',
  voice: '',
  format: 'pcm',
  // Современные модели обычно умеют function-calling — включено по умолчанию;
  // снимается, если провайдер инструментов не поддерживает (деградация в ответ).
  supportsTools: true,
  // Vision defaults to OFF so screenshots/images are never auto-sent to external LLM
  // providers unless the user explicitly opts in.
  supportsVision: false,
};

/**
 * Значения доп-полей из сохранённого провайдера — префилл формы в режиме
 * редактирования. Семантика дефолтов совпадает с ProviderCard/гейтами тулсета:
 * supportsTools default-on (false только при явном false), supportsVision — только
 * при явном true.
 */
export function extrasFromProvider(provider: ProviderConfig): ExtraValues {
  return {
    language: provider.language ?? '',
    voice: provider.voice ?? '',
    format: provider.format ?? 'pcm',
    supportsTools: provider.supportsTools !== false,
    supportsVision: provider.supportsVision === true,
  };
}

/** Доп-поля модуля в черновике (только эти ключи — чтобы не размывать kind при спреде). */
export interface ModuleExtrasDraft {
  language?: string;
  voice?: string;
  format?: TTSFormat;
  supportsTools?: boolean;
  supportsVision?: boolean;
}

/**
 * Собрать доп-поля модуля для черновика. Для stt — language (только если задан,
 * иначе автоопределение). Для tts — voice + format. Для llm — capability-флаги.
 */
export function buildModuleExtras(module: ModuleId, extras: ExtraValues): ModuleExtrasDraft {
  if (module === 'stt') {
    const language = extras.language.trim();
    return language ? { language } : {};
  }
  if (module === 'tts') {
    return { voice: extras.voice.trim(), format: extras.format };
  }
  if (module === 'llm') {
    return { supportsTools: extras.supportsTools, supportsVision: extras.supportsVision };
  }
  return {};
}

/** Базовая валидация доп-полей перед сабмитом (voice обязателен для tts). */
export function extrasValid(module: ModuleId, extras: ExtraValues): boolean {
  if (module === 'tts') return extras.voice.trim() !== '';
  return true;
}

import { create } from 'zustand';
import type { ProviderKind } from '@renderer/pages/Modules/types';
import type {
  RecommendedLlmKind,
  RecommendedVariant,
} from '@renderer/components/onboarding/recommended';

// Стор онбординга: мастер настройки провайдеров + инвайт-пузырь на
// Home. Всё состояние СЕССИОННОЕ (Zustand, не electron-store) — осознанно:
// условие показа инвайта полностью выводимое (ни у одного модуля нет активного
// провайдера), персист-флагов не нужно. Закрытие пузыря крестиком живёт НЕ
// здесь, а локальным состоянием OnboardingInvite: «✕» прячет его только до
// следующего открытия Home.
//
// Храним прогресс мастера в сторе. При случайном закрытии можно продолжить
// с того же шага. Сброс происходит после применения настроек.

/** Экран мастера: выбор пути / Recommended-степпер / Text Only / Manual-чек-лист. */
export type WizardStage = 'welcome' | 'recommended' | 'textonly' | 'manual';

// Типы подсказок голосов — из window-контракта (composite-проекты разведены).
export type VoiceSuggestions = Awaited<ReturnType<typeof window.electronModules.listVoices>>;
export type VoiceOption = VoiceSuggestions['all'][number];

interface OnboardingState {
  /** Открыт мастер настройки (модалка живёт в AppLayout — доступна с любой страницы). */
  wizardOpen: boolean;

  // --- Прогресс мастера (переживает закрытие модалки в рамках сессии) ---
  stage: WizardStage;
  /**
   * Ветка Recommended-пути (переключатель первого шага): `separate` — ключ ElevenLabs + LLM
   * на выбор (дефолт, прежний флоу), `openrouter` — всё одним ключом OpenRouter. Ключ
   * OpenRouter ветки живёт в llmKeys.openrouter — общий с вариантом OpenRouter шага LLM.
   */
  recVariant: RecommendedVariant;
  /** Активный шаг Recommended-степпера (0..3; в ветке одного ключа — 0..2). */
  recStep: number;
  elevenLabsKey: string;
  /**
   * Выбранный на шаге LLM вариант. null — ещё не выбран: предвыбора
   * нет намеренно — пользователь сам открывает
   * селект и видит варианты с бесплатным доступом.
   */
  llmKind: RecommendedLlmKind | null;
  /**
   * Ключи шага LLM ПО ВАРИАНТАМ: переключение провайдера в селекте не теряет уже
   * введённый ключ другого (и не подставляет его чужому провайдеру).
   */
  llmKeys: Partial<Record<RecommendedLlmKind, string>>;
  /** Выбранный voice_id для TTS. */
  voice: string;
  /**
   * Подсказки голосов: null — ещё не загружены (шаг Voice дозагрузит). Группы
   * как в форме Modules: suggested — кураторские Recommended, all — живая
   * библиотека аккаунта без дублей (схлопывание на стороне main).
   */
  voiceOptions: VoiceSuggestions | null;
  // --- Text Only-путь ---
  /** Активный шаг Text Only-степпера (0 — провайдер+ключ, 1 — модель, 2 — финиш). */
  textStep: number;
  /**
   * Рабочий прогресс Text Only-пути (значения полей шагов): переживает закрытие
   * модалки, как ключи Recommended-пути. Черновик провайдера собирается из него
   * на применении (TextOnlyFlow.buildDraft).
   */
  textOnly: TextOnlyProgress;

  /** Сетап успешно применён: показывается экран успеха, закрытие сбросит прогресс. */
  completed: boolean;
  /** После закрытия модалки перейти на Home (кнопка «Say hi on Home» экрана успеха). */
  goHomeOnClose: boolean;

  openWizard: () => void;
  closeWizard: () => void;
  /**
   * Пост-обработка ПОСЛЕ exit-анимации модалки (onExitTransitionEnd):
   * сброс прогресса завершённого прохода. Не в closeWizard намеренно: сброс в
   * момент клика переключал контент под ещё видимой полупрозрачной модалкой.
   */
  finalizeClose: () => void;
  requestGoHome: () => void;
  setStage: (stage: WizardStage) => void;
  setRecVariant: (variant: RecommendedVariant) => void;
  setRecStep: (step: number) => void;
  setElevenLabsKey: (key: string) => void;
  setLlmKind: (kind: RecommendedLlmKind) => void;
  setLlmKey: (kind: RecommendedLlmKind, key: string) => void;
  setVoice: (voice: string) => void;
  setVoiceOptions: (options: VoiceSuggestions | null) => void;
  setTextStep: (step: number) => void;
  patchTextOnly: (patch: Partial<TextOnlyProgress>) => void;
  markCompleted: () => void;
}

/** Поля Text Only-пути (заполняются по шагам; лишние для kind'а поля просто не используются). */
export interface TextOnlyProgress {
  /** Способ подключения; null — ещё не выбран (предвыбора нет, как в Recommended). */
  kind: ProviderKind | null;
  apiKey: string;
  baseURL: string;
  plan: 'go' | 'zen';
  model: string;
  supportsTools: boolean;
  supportsVision: boolean;
  /** Свитч субтитров на финише (применяется по Apply вместе с сетапом провайдера). */
  subtitles: boolean;
}

/**
 * В текстовой настройке пользователь выбирает провайдера. Работа с картинками
 * и субтитры изначально отмечены. Глобально субтитры выключены до применения.
 */
const FRESH_TEXT_ONLY: TextOnlyProgress = {
  kind: null,
  apiKey: '',
  baseURL: '',
  plan: 'go',
  model: '',
  supportsTools: true,
  supportsVision: false,
  subtitles: true,
};

/** Чистый прогресс мастера (welcome, пустые поля) — состояние нового прохода. */
const FRESH_PROGRESS = {
  stage: 'welcome' as WizardStage,
  recVariant: 'separate' as RecommendedVariant,
  recStep: 0,
  elevenLabsKey: '',
  llmKind: null,
  llmKeys: {},
  voice: '',
  voiceOptions: null,
  textStep: 0,
  textOnly: FRESH_TEXT_ONLY,
  completed: false,
};

export const useOnboardingStore = create<OnboardingState>((set) => ({
  wizardOpen: false,
  goHomeOnClose: false,
  ...FRESH_PROGRESS,

  openWizard: () => set({ wizardOpen: true }),
  closeWizard: () => set({ wizardOpen: false }),
  // Сброс завершённого прохода (следующее открытие — новый проход с welcome);
  // незавершённый прогресс сохраняется. Зовётся из onExited модалки.
  finalizeClose: () =>
    set((s) => ({ ...(s.completed ? FRESH_PROGRESS : {}), goHomeOnClose: false })),
  requestGoHome: () => set({ goHomeOnClose: true }),
  setStage: (stage) => set({ stage }),
  // Подсказки голосов у веток разные (библиотека аккаунта / только пресеты) — сброс,
  // эффект шага Voice перечитает их под текущую ветку. Выбранный голос тоже сбрасываем:
  // голос из библиотеки аккаунта ElevenLabs через OpenRouter не обязан работать.
  setRecVariant: (recVariant) =>
    set((s) => (s.recVariant === recVariant ? {} : { recVariant, voiceOptions: null, voice: '' })),
  setRecStep: (recStep) => set({ recStep }),
  setElevenLabsKey: (elevenLabsKey) => set({ elevenLabsKey }),
  setLlmKind: (llmKind) => set({ llmKind }),
  setLlmKey: (kind, key) => set((s) => ({ llmKeys: { ...s.llmKeys, [kind]: key } })),
  setVoice: (voice) => set({ voice }),
  setVoiceOptions: (voiceOptions) => set({ voiceOptions }),
  setTextStep: (textStep) => set({ textStep }),
  patchTextOnly: (patch) => set((s) => ({ textOnly: { ...s.textOnly, ...patch } })),
  markCompleted: () => set({ completed: true }),
}));

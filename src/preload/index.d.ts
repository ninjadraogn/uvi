import type { ThemeApi } from './api/theme';
import type { AvatarApi } from './api/avatar';
import type { AvatarsApi } from './api/avatars';
import type { CharacterApi } from './api/character';
import type { CompanionApi } from './api/companion';
import type { SessionApi } from './api/session';
import type { ModulesApi } from './api/modules';
import type { SearchApi } from './api/search';
import type { AgentApi } from './api/agent';
import type { ApprovalApi } from './api/approval';
import type { SettingsApi } from './api/settings';
import type { SchedulerApi } from './api/scheduler';
import type { McpApi } from './api/mcp';
import type { SpeakersApi } from './api/speakers';
import type { AnimationsApi } from './api/animations';
import type { LipSyncApi } from './api/lipsync';
import type { OpenAniApi } from './api/openani';
import type { IdleAnimationsApi } from './api/idle-animations';
import type { SkillsApi } from './api/skills';
import type { TrayApi } from './api/tray';
import type { ChatWindowApi } from './api/chat-window';
import type { AppFocusApi } from './api/app-focus';
import type { UpdatesApi } from './api/updates';
import type { MigrationApi } from './api/migration';
import type { AppMenuApi } from './api/app-menu';
import type { ProfilesApi } from './api/profiles';

// Контракт window для renderer'а. Типы доменов выводятся из реализации в
// ./api/* (typeof <feature>Api), поэтому сигнатуры не дублируются и не
// расходятся — правка модуля сразу меняет тип на window.
declare global {
  interface Window {
    electron: Readonly<{ process: Readonly<{ platform: NodeJS.Platform }> }>;
    api: unknown;
    electronTheme: ThemeApi;
    electronAvatar: AvatarApi;
    electronAvatars: AvatarsApi;
    electronCharacter: CharacterApi;
    electronCompanion: CompanionApi;
    electronSession: SessionApi;
    electronModules: ModulesApi;
    electronSearch: SearchApi;
    electronAgent: AgentApi;
    electronApproval: ApprovalApi;
    electronSettings: SettingsApi;
    electronScheduler: SchedulerApi;
    electronMcp: McpApi;
    electronSpeakers: SpeakersApi;
    electronAnimations: AnimationsApi;
    electronLipSync: LipSyncApi;
    electronOpenAni?: OpenAniApi;
    electronIdleAnimations: IdleAnimationsApi;
    electronSkills: SkillsApi;
    electronTray: TrayApi;
    electronChatWindow: ChatWindowApi;
    electronAppFocus: AppFocusApi;
    electronUpdates: UpdatesApi;
    electronMigration: MigrationApi;
    electronAppMenu: AppMenuApi;
    electronProfiles: ProfilesApi;
  }
}

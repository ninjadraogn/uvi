// ============================================
// APPROVAL — политика подтверждений вызова инструментов
// ============================================
// Постоянное разрешение по имени инструмента имеет приоритет над политикой
// профиля. Окно открывается при вердикте 'ask', в том числе в режиме 'balanced'.
// До показа окна записываем в журнал имя инструмента, аргументы и вердикт политики.

import { store } from '../store';
import type { AgentTool } from './tools/registry';

/**
 * Политика для инструментов без постоянного разрешения в текущем профиле.
 * - `ask` — спрашивать всё (включая safe);
 * - `balanced` — safe авто, sensitive/dangerous спрашивать (дефолт);
 * - `autonomous` — выполнять всё без подтверждений (явный opt-in доверенного режима).
 */
export type AgentApprovalPolicy = 'ask' | 'balanced' | 'autonomous';

/** Default approval policy: ask every time (safe-by-default for new profiles). */
export const DEFAULT_APPROVAL_POLICY: AgentApprovalPolicy = 'ask';

/** Вердикт гейта для одного вызова инструмента. */
export type ApprovalVerdict = 'allow' | 'ask' | 'deny';

function isPolicy(v: unknown): v is AgentApprovalPolicy {
  return v === 'ask' || v === 'balanced' || v === 'autonomous';
}

/** Текущая политика автономии (из electron-store, с дефолтом). */
export function getApprovalPolicy(): AgentApprovalPolicy {
  const v = store.get('agentApprovalPolicy');
  return isPolicy(v) ? v : DEFAULT_APPROVAL_POLICY;
}

/** Сменить политику автономии (персист). */
export function setApprovalPolicy(policy: AgentApprovalPolicy): void {
  store.set('agentApprovalPolicy', policy);
}

/** Список инструментов «всегда разрешать» (точечный allowlist). */
export function getToolAllowlist(): string[] {
  const v = store.get('agentToolAllowlist');
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** Добавить инструмент в allowlist (по выбору «Allow always»). Идемпотентно. */
export function addToAllowlist(name: string): void {
  const list = getToolAllowlist();
  if (!list.includes(name)) store.set('agentToolAllowlist', [...list, name]);
}

/** Убрать один инструмент из allowlist (крестик в таблице настроек). */
export function removeFromAllowlist(name: string): void {
  store.set(
    'agentToolAllowlist',
    getToolAllowlist().filter((n) => n !== name),
  );
}

/** Очистить allowlist целиком (кнопка «Clear» в настройках). */
export function clearAllowlist(): void {
  store.set('agentToolAllowlist', []);
}

/**
 * Вычислить вердикт для вызова инструмента. Allowlist всегда побеждает (точечное
 * «всегда разрешать»), далее — по уровню автономии и тиру риска инструмента.
 * args зарезервирован под будущую гранулярность по аргументам.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function evaluateApproval(tool: AgentTool, _args: unknown): ApprovalVerdict {
  if (getToolAllowlist().includes(tool.name)) return 'allow';
  const policy = getApprovalPolicy();
  if (policy === 'autonomous') return 'allow';
  if (policy === 'ask') return 'ask';
  // balanced: безопасное — авто, остальное — спросить.
  return tool.risk === 'safe' ? 'allow' : 'ask';
}

/** Аргументы попадают в журнал без маскирования. Ошибка сериализации не прерывает ход. */
export function logToolAction(name: string, args: unknown, verdict: ApprovalVerdict): void {
  let argsStr = '';
  try {
    argsStr = JSON.stringify(args);
  } catch {
    argsStr = '<unserializable>';
  }
  console.log(`[Agent][tool] ${name} verdict=${verdict} args=${argsStr}`);
}

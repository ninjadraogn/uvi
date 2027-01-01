// ============================================
// BUILTIN TOOLS — ручное включение встроенных инструментов
// ============================================
// Настройки страницы Settings → Tools: общий выключатель встроенных тулов + список
// выключенных вручную (electron-store, домен `settings:`). Какие тулы управляются страницей
// и в каких группах — каталог в tools/native/index.ts; тулы каталога с group: null и MCP-тулы
// страницей не управляются.
//
// Здесь только НАСТРОЙКА пользователя. Итоговую доступность тула в ходе считает
// resolveAvailableTools (tools/registry.ts) — пересечение со способностями модели и фич:
// настройка может только сузить набор.

import { store } from '../store';
import { builtinToolCatalog, isControlledBuiltinTool, type BuiltinToolGroup } from './tools/native';
import type { ToolRisk } from './tools/registry';

/** Снимок настроек для страницы Settings → Tools (геттер и ответ мутаторов IPC). */
export interface BuiltinToolsState {
  /** Общий выключатель встроенных тулов. */
  enabled: boolean;
  /** Тулы страницы по группам, с ручным состоянием (не с итоговой доступностью). */
  groups: {
    id: BuiltinToolGroup;
    tools: { name: string; risk: ToolRisk; enabled: boolean }[];
  }[];
}

function readEnabled(): boolean {
  return store.get('builtinToolsEnabled') !== false;
}

/**
 * High-impact built-in tools disabled by default on new profiles (opt-in via Settings → Tools).
 */
export const DEFAULT_DISABLED_BUILTIN_TOOLS: readonly string[] = [
  'take_screenshot',
  'clipboard_read',
  'clipboard_write',
  'open_app',
  'open_path',
  'open_url',
  'download_file',
  'send_file',
  'save_attachment',
  'schedule_task',
  'write_file',
  'edit_file',
  'delete_file',
  'move_file',
  'copy_file',
  'create_folder',
];

// Только известные тулы страницы: мусор и снятые тулы в выборку не попадают.
// When `builtinToolsDisabled` is unset (new profile), seed high-impact tools as disabled.
function readDisabled(): Set<string> {
  const v = store.get('builtinToolsDisabled');
  if (Array.isArray(v)) {
    return new Set(
      v.filter((x): x is string => typeof x === 'string' && isControlledBuiltinTool(x)),
    );
  }
  const seeded = DEFAULT_DISABLED_BUILTIN_TOOLS.filter(isControlledBuiltinTool);
  store.set('builtinToolsDisabled', seeded);
  return new Set(seeded);
}

/** Снимок настроек страницы. */
export function getBuiltinToolsState(): BuiltinToolsState {
  const disabled = readDisabled();
  return {
    enabled: readEnabled(),
    groups: builtinToolCatalog().map((g) => ({
      id: g.id,
      tools: g.tools.map((t) => ({ ...t, enabled: !disabled.has(t.name) })),
    })),
  };
}

/** Общий выключатель (ручные состояния тулов не трогает). */
export function setBuiltinToolsEnabled(enabled: boolean): void {
  store.set('builtinToolsEnabled', enabled);
}

/** Ручное состояние одного тула. Имя — тул страницы (проверка на границе IPC). */
export function setBuiltinToolEnabled(name: string, enabled: boolean): void {
  const disabled = readDisabled();
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  store.set('builtinToolsDisabled', [...disabled]);
}

/** Read per-tool disabled map for MCP tools (`connectorId__toolName` -> true). */
export function getMcpDisabledTools(): Record<string, boolean> {
  const raw = store.get('mcpDisabledTools');
  return raw && typeof raw === 'object' ? { ...raw } : {};
}

/** Enable or disable an individual MCP tool (`connectorId__toolName`). */
export function setMcpToolEnabled(toolName: string, enabled: boolean): Record<string, boolean> {
  const map = getMcpDisabledTools();
  if (enabled) delete map[toolName];
  else map[toolName] = true;
  store.set('mcpDisabledTools', map);
  return map;
}

/**
 * User allow filter for resolveAvailableTools: enforces both Settings → Tools toggles
 * for built-in tools AND per-tool MCP enable/disable toggles (`mcpDisabledTools`).
 */
export function builtinToolsUserFilter(): (name: string) => boolean {
  const enabled = readEnabled();
  const disabled = readDisabled();
  const mcpDisabled = getMcpDisabledTools();
  return (name) => {
    if (isControlledBuiltinTool(name)) return enabled && !disabled.has(name);
    if (mcpDisabled[name] === true) return false;
    return true;
  };
}

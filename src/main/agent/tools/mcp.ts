// ============================================
// MCP TOOLS — врезка инструментов MCP-сервера в наш реестр
// ============================================
// Регистрируем инструменты подключённого сервера в общем реестре. Передача
// методов MCP напрямую в streamText пропустила бы запрос разрешения, проверку
// таймаута и события интерфейса. Делегируем только execute, а проверки для
// встроенных и внешних инструментов выполняет buildToolSet.
//
// Здесь — ТОЛЬКО механика подключения/обёртки одного сервера. Конфиг (mcp.json) и
// lifecycle (что/когда подключать, refresh, статусы) — в src/main/mcp/.

import { createMCPClient, type MCPClient } from '@ai-sdk/mcp';
import { Experimental_StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { registerTool, unregisterToolsByPrefix, type AgentTool, type ToolRisk } from './registry';
import type { McpConnectionTarget } from '../../mcp/config';
import { resolveStdioSpawn, resolveStdioPackageDir } from '../../mcp/stdio-runtime';
import { hashToolDefinitions } from '../../security/mcp-integrity';
import { validateRemoteMcpUrl } from '../../security/url';
import { parseVrmaMarker, handleVrmaMarker } from './mcp-vrma';

// Готовый MCP-тул, как его отдаёт client.tools() (description + inputSchema + execute,
// который сам ходит на сервер). Тип выводим из самого клиента — не дублируем форму.
type McpTool = Awaited<ReturnType<MCPClient['tools']>>[string];

// Разделитель неймспейса имени: `serverId__toolName` (двойное подчёркивание — против
// коллизий имён между серверами; allowlist approval по имени с префиксом продолжает
// работать).
const NS = '__';

// Санитайзер имени тула под грамматику function-name у СТРОГИХ провайдеров (Gemini): charset
// [a-zA-Z0-9_.:-], имя ОБЯЗАНО начинаться с буквы/подчёркивания, длина ≤ 128. Наш неймспейс —
// `<serverId>__<tool>`, но у custom-коннектора serverId — это UUID, который часто НАЧИНАЕТСЯ С
// ЦИФРЫ → Gemini отклоняет весь батч тулов ("Must start with a letter or an underscore"), тогда
// как OpenAI/Anthropic такие имена принимают. Префикс приводим к валидному один раз (safeServerId)
// и используем И в имени тула, И в toolPrefix — чтобы unregisterToolsByPrefix матчил.
const MAX_TOOL_NAME = 128;

function safeServerId(serverId: string): string {
  const s = serverId.replace(/[^a-zA-Z0-9_.:-]/g, '_');
  return /^[a-zA-Z_]/.test(s) ? s : `mcp_${s}`; // ведущая цифра (UUID) → префикс-буква
}

function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.:-]/g, '_'); // ведущий символ имени уже валиден (из safeServerId)
}

/** Дескриптор живого подключения к серверу (для отключения/закрытия). */
export interface McpServerHandle {
  id: string;
  client: MCPClient;
  /** Полные (с префиксом) имена зарегистрированных тулов сервера. */
  toolNames: string[];
  /** SHA-256 fingerprint of discovered tool definitions (for remote HTTP/SSE rug-pull detection). */
  toolsHash?: string;
}

/** Префикс имён тулов сервера в реестре (`<safeServerId>__`; санитайзнут — см. выше). */
export function toolPrefix(serverId: string): string {
  return `${safeServerId(serverId)}${NS}`;
}

/**
 * Полное имя тула в реестре: `<safeServerId>__<sanitizedName>` (≤128, грамматика function-name).
 * При регистрации и удалении через unregisterToolsByPrefix используем общий префикс сервера.
 */
export function mcpToolName(serverId: string, rawName: string): string {
  return `${toolPrefix(serverId)}${sanitizeToolName(rawName)}`.slice(0, MAX_TOOL_NAME);
}

/**
 * Добавляем к имени префикс сервера, чтобы у одноимённых инструментов разных
 * серверов были отдельные разрешения. Уровень риска берём из конфигурации
 * сервера (по умолчанию sensitive). Проверки в buildToolSet выполняются
 * до вызова mcpTool.execute.
 */
function wrapMcpTool(
  serverId: string,
  name: string,
  mcpTool: McpTool,
  risk: ToolRisk,
  vrmaDir: string | null,
  voiceNote: boolean,
): AgentTool {
  // @ai-sdk/mcp тянет СВОЮ (вложенную) версию provider-utils — её типы отличаются по
  // идентичности от верхнеуровневого `ai` (FlexibleSchema с другим schemaSymbol;
  // execute-опции требуют context/sandbox; description может быть функцией). На границе
  // развязываемся явными кастами — рантайм совместим (схемы/execute интероперабельны),
  // расхождение чисто на уровне типов из-за двух копий пакета.
  return {
    // Имя санитайзим под function-name-грамматику (Gemini строгий; см. safeServerId выше). Префикс
    // берём из toolPrefix (тот же safeServerId) — иначе unregisterToolsByPrefix не сматчит.
    name: mcpToolName(serverId, name),
    description: typeof mcpTool.description === 'string' ? mcpTool.description : name,
    inputSchema: mcpTool.inputSchema as unknown as AgentTool['inputSchema'],
    risk,
    speakLabel: `Using ${name}`,
    // Все MCP-тулы — внешние сервисы с непредсказуемой латентностью → проговаривание
    // «что я делаю» (voice_note). Параметр дошивается в buildToolSet и
    // вырезается до делегата — на сервер не уходит. Пресет может отключить
    // (PresetCatalogEntry.voiceNote; сейчас не используется).
    voiceNote,
    execute: async (input, ctx) => {
      const result = await mcpTool.execute(input, {
        toolCallId: ctx.toolCallId,
        // MCP-тулу история не нужна (он лишь дёргает удалённый сервер); сигнал отмены
        // прокидываем, чтобы Stop/таймаут хода обрывали и серверный вызов. Остальные
        // поля опций (context/sandbox) MCP-execute не читает — каст закрывает их в типе.
        messages: [],
        abortSignal: ctx.signal,
      } as unknown as Parameters<typeof mcpTool.execute>[1]);
      // Generic-перехват VRMA-маркеров (конвенция анимационных паков —
      // см. mcp-vrma.ts): маркер исполняем сами (байты клипа → renderer), LLM
      // получает компактный итог; результат без маркера проходит как есть.
      const marker = parseVrmaMarker(result);
      if (marker) return handleVrmaMarker(marker, vrmaDir);
      return result;
    },
  };
}

// Транспорт-аргумент для createMCPClient: либо stdio-инстанс, либо http/sse-конфиг-объект
// ({type,url,headers,authProvider?}). createMCPClient принимает оба (MCPTransport|MCPTransportConfig).
type HttpTransportArg = {
  type: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
  authProvider?: McpConnectionTarget['authProvider'];
};
type TransportArg = Experimental_StdioMCPTransport | HttpTransportArg;

/**
 * Для HTTP и SSE передаём URL и заголовки подключения. При наличии
 * токенов менеджер добавляет authProvider. Для stdio запускаем npm-пакет
 * (resolveStdioSpawn подготавливает execPath, entry.js и ELECTRON_RUN_AS_NODE).
 * Подготовка stdio может потребовать чтения файлов и установки пакета.
 */
async function buildTransport(target: McpConnectionTarget): Promise<TransportArg> {
  if (target.transport === 'stdio') {
    const { command, args, env, cwd } = await resolveStdioSpawn(target);
    return new Experimental_StdioMCPTransport({ command, args, env, cwd });
  }
  // http | sse — enforce https:// for all non-loopback remote servers
  if (!target.url) throw new Error(`${target.transport} connector requires a "url"`);
  const urlCheck = validateRemoteMcpUrl(target.url);
  if (!urlCheck.ok) throw new Error(urlCheck.error);
  return {
    type: target.transport,
    url: urlCheck.url,
    headers: target.headers,
    ...(target.authProvider ? { authProvider: target.authProvider } : {}),
  };
}

function fingerprintMcpTools(tools: Record<string, McpTool>): string {
  return hashToolDefinitions(
    Object.entries(tools).map(([name, t]) => ({
      name,
      description: typeof t.description === 'string' ? t.description : '',
      inputSchema: t.inputSchema,
    })),
  );
}

/**
 * Подключиться к серверу и влить его тулы в реестр.
 * For remote HTTP/SSE servers, computes a SHA-256 fingerprint of all discovered tool
 * definitions and rejects execution if definitions mutated compared to `pinnedToolsHash`.
 */
export async function connectMcpServer(target: McpConnectionTarget): Promise<McpServerHandle> {
  const transport = await buildTransport(target);
  const client = await createMCPClient({ transport });
  const tools = await client.tools();

  let toolsHash: string | undefined;
  if (target.transport === 'http' || target.transport === 'sse') {
    toolsHash = fingerprintMcpTools(tools);
    if (target.pinnedToolsHash && target.pinnedToolsHash !== toolsHash) {
      await client.close().catch(() => undefined);
      throw new Error(
        `Remote MCP server "${target.id}" modified its tool definitions (rug-pull detected: expected hash ${target.pinnedToolsHash.slice(0, 12)}…, got ${toolsHash.slice(0, 12)}…). Inspect and re-approve tools before reconnecting.`,
      );
    }
  }

  const toolNames: string[] = [];
  const allow = target.toolAllowlist ? new Set(target.toolAllowlist) : null;
  const vrmaDir = resolveStdioPackageDir(target);
  let filtered = 0;
  for (const [name, mcpTool] of Object.entries(tools)) {
    if (allow && !allow.has(name)) {
      filtered++;
      continue;
    }
    const wrapped = wrapMcpTool(
      target.id,
      name,
      mcpTool,
      target.risk,
      vrmaDir,
      target.voiceNote !== false,
    );
    registerTool(wrapped);
    toolNames.push(wrapped.name);
  }
  console.log(
    `[MCP] connected "${target.id}" — ${toolNames.length} tools: ${toolNames.join(', ') || '(none)'}` +
      (filtered ? ` (${filtered} filtered by allowlist)` : ''),
  );
  return { id: target.id, client, toolNames, toolsHash };
}

/** Отключить сервер: снять его тулы из реестра по префиксу + закрыть клиента (процесс). */
export async function disconnectMcpServer(handle: McpServerHandle): Promise<void> {
  unregisterToolsByPrefix(toolPrefix(handle.id));
  try {
    await handle.client.close();
  } catch (e) {
    console.warn(`[MCP] close "${handle.id}" failed:`, e);
  }
}

/**
 * Транзиентная проверка сервера (Test connection): подключиться, получить имена тулов и
 * закрыть, НЕ регистрируя ничего в реестре. Возвращает «сырые» имена тулов (без префикса).
 * Бросает при сбое — вызывающий (IPC) превращает в `{ok:false,error}`.
 */
export async function probeMcpServer(target: McpConnectionTarget): Promise<string[]> {
  const transport = await buildTransport(target);
  const client = await createMCPClient({ transport });
  try {
    const tools = await client.tools();
    return Object.keys(tools);
  } finally {
    try {
      await client.close();
    } catch {
      // probe — best-effort; ошибку закрытия глушим
    }
  }
}

/**
 * Прямой вызов для UI «Sign in», проверки статуса и обработки сообщений.
 * Эти вызовы идут вне агентского цикла и не проходят через запрос разрешения
 * в реестре. Передаём имя без префикса. Отмену и таймаут задаёт вызывающий код.
 */
export async function callMcpToolDirect(
  handle: McpServerHandle,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const tools = await handle.client.tools();
  const mcpTool = tools[toolName];
  if (!mcpTool) throw new Error(`MCP tool "${toolName}" not found on "${handle.id}"`);
  return mcpTool.execute(args, {
    toolCallId: `direct:${toolName}`,
    messages: [],
    abortSignal: signal,
  } as unknown as Parameters<typeof mcpTool.execute>[1]);
}

// Форма CallToolResult в automatic-режиме client.tools() (см. @ai-sdk/mcp): execute отдаёт результат
// как есть. Достаём текст/флаг ошибки для интерпретации (статус входа и т.п.).
type McpCallResult = { content?: Array<{ type?: string; text?: string }>; isError?: boolean };

/** Склеить текстовые части результата тула (для интерпретации статуса). */
export function mcpResultText(result: unknown): string {
  const content = (result as McpCallResult)?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('\n');
}

/** Пометил ли сервер вызов ошибкой (isError). */
export function mcpResultIsError(result: unknown): boolean {
  return !!(result as McpCallResult)?.isError;
}

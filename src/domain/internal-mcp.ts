export const ORC_MCP_SERVER_NAME_MAIN = 'orc';
export const ORC_MCP_SERVER_NAME_SESSION = 'orc-session';
export const ORC_MCP_SERVER_NAME_WORKER = 'orc-worker';

export const INTERNAL_ORC_MCP_SERVER_NAMES = [
  ORC_MCP_SERVER_NAME_MAIN,
  ORC_MCP_SERVER_NAME_SESSION,
  ORC_MCP_SERVER_NAME_WORKER,
] as const;

export function resolveInternalOrcMcpServerName(scope?: {
  taskKey?: string;
  workSessionId?: string;
  sessionCode?: string;
}) {
  if (scope?.taskKey?.trim()) return ORC_MCP_SERVER_NAME_WORKER;
  if (scope?.workSessionId?.trim() || scope?.sessionCode?.trim()) return ORC_MCP_SERVER_NAME_SESSION;
  return ORC_MCP_SERVER_NAME_MAIN;
}

export function isInternalOrcMcpServerName(name?: string | null): boolean {
  const normalized = name?.trim().toLowerCase();
  return INTERNAL_ORC_MCP_SERVER_NAMES.some((candidate) => candidate === normalized);
}

export function extractInternalOrcMcpToolName(rawName: string): string | undefined {
  const name = rawName.trim();
  const match = /^mcp__(.+?)__(.+)$/i.exec(name) ?? /^([^:/]+)[:/](.+)$/.exec(name);
  if (match && isInternalOrcMcpServerName(match[1])) return match[2];
  return /^orc__(.+)$/i.exec(name)?.[1];
}

export const GENERIC_MCP_WRAPPER_TOOLS = new Set(['call_mcp_tool', 'mcp_call', 'use_mcp_tool']);

export function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asPlainObjectOrJson(value: unknown): Record<string, unknown> | undefined {
  const direct = asPlainObject(value);
  if (direct) return direct;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return asPlainObject(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function firstNonEmptyStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export interface EffectivePluginToolRequest {
  readonly toolName: string;
  readonly inputArgs?: Record<string, unknown>;
}

/**
 * Resolves the effective `orc` plugin tool name and argument object from a tool request.
 * Unwraps generic ACP MCP wrapper calls (e.g. Antigravity `call_mcp_tool`) ONLY when structured
 * input explicitly names an internal Orc server (fail-closed for external MCP servers), and
 * refuses direct `mcp__<server>__<tool>` spoofing from non-`orc` servers.
 */
export function resolveEffectivePluginToolRequest(request: {
  readonly toolName: string;
  readonly input?: unknown;
}): EffectivePluginToolRequest | undefined {
  const rawName = request.toolName.trim();
  if (!rawName) return undefined;
  const lower = rawName.toLowerCase();
  const inputObj = asPlainObject(request.input);

  if (GENERIC_MCP_WRAPPER_TOOLS.has(lower)) {
    if (!inputObj) return undefined;
    const serverName = firstNonEmptyStringField(inputObj, [
      'ServerName',
      'serverName',
      'server_name',
      'server',
    ]);
    if (!isInternalOrcMcpServerName(serverName)) {
      return undefined;
    }
    const innerToolName = firstNonEmptyStringField(inputObj, [
      'ToolName',
      'toolName',
      'tool_name',
    ]);
    if (!innerToolName) return undefined;
    const nestedArgs =
      asPlainObjectOrJson(inputObj['Arguments']) ??
      asPlainObjectOrJson(inputObj['arguments']) ??
      asPlainObjectOrJson(inputObj['args']);
    return {
      toolName: innerToolName,
      ...(nestedArgs ? { inputArgs: nestedArgs } : {}),
    };
  }

  const toolName = extractInternalOrcMcpToolName(rawName);
  if (!toolName && (lower.startsWith('mcp__') || /[:/]/.test(rawName))) {
    return undefined;
  }

  return {
    toolName: toolName ?? rawName,
    ...(inputObj ? { inputArgs: inputObj } : {}),
  };
}

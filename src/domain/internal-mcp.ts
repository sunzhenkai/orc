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

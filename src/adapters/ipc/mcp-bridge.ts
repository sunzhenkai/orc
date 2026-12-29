import { isInternalOrcMcpServerName, resolveInternalOrcMcpServerName } from '../../domain/internal-mcp.js';
import fs from 'node:fs/promises';
import readline from 'node:readline';

async function resolveIpcCredentials(options?: {
  readonly ipcUrl?: string;
  readonly ipcToken?: string;
  readonly ipcConfigPath?: string;
}): Promise<{ readonly ipcUrl: string; readonly ipcToken: string }> {
  const explicitUrl = options?.ipcUrl ?? process.env['ORC_IPC_URL'];
  const explicitToken = options?.ipcToken ?? process.env['ORC_IPC_TOKEN'];
  if (explicitUrl && explicitToken) {
    return { ipcUrl: explicitUrl, ipcToken: explicitToken };
  }
  const cfgPath = options?.ipcConfigPath ?? process.env['ORC_IPC_CONFIG'];
  if (cfgPath) {
    const raw = await fs.readFile(cfgPath, 'utf8');
    const parsed = JSON.parse(raw) as { url?: string; token?: string };
    if (parsed.url && parsed.token) {
      return { ipcUrl: parsed.url, ipcToken: parsed.token };
    }
  }
  throw new Error(
    'No active orc IPC session detected (ORC_IPC_CONFIG or ORC_IPC_URL/ORC_IPC_TOKEN missing).',
  );
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface IpcToolsResponse {
  readonly ok: boolean;
  readonly tools?: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  }>;
  readonly error?: string;
}

interface IpcCallResponse {
  readonly ok: boolean;
  readonly result?: {
    readonly content: string;
    readonly isError?: boolean;
  };
  readonly error?: string;
}

import type { IpcContextScope } from './orc-ipc-server.js';

function resolveIpcScopeFromEnv(override?: IpcContextScope): IpcContextScope | undefined {
  const sessionId = override?.sessionId ?? process.env['ORC_IPC_SESSION_ID']?.trim();
  const workSessionId = override?.workSessionId ?? process.env['ORC_IPC_WORK_SESSION_ID']?.trim();
  const sessionCode = override?.sessionCode ?? process.env['ORC_IPC_SESSION_CODE']?.trim();
  const taskKey = override?.taskKey ?? process.env['ORC_IPC_TASK_KEY']?.trim();
  if (!sessionId && !workSessionId && !sessionCode && !taskKey) return undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(workSessionId ? { workSessionId } : {}),
    ...(sessionCode ? { sessionCode } : {}),
    ...(taskKey ? { taskKey } : {}),
  };
}

export interface McpBridgeOptions {
  readonly ipcUrl: string;
  readonly ipcToken: string;
  readonly scope?: IpcContextScope;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}

export const MAX_INFLIGHT_MCP_REQUESTS = 16;

async function fetchIpcJson<T>(
  baseUrl: string,
  token: string,
  pathname: string,
  init?: {
    readonly method?: 'GET' | 'POST';
    readonly body?: unknown;
    readonly scope?: IpcContextScope;
    readonly signal?: AbortSignal;
  },
): Promise<T> {
  const res = await fetch(`${baseUrl.replace(/\/+$/u, '')}${pathname}`, {
    method: init?.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.scope?.sessionId ? { 'X-Orc-Session-Id': init.scope.sessionId } : {}),
      ...(init?.scope?.workSessionId ? { 'X-Orc-Work-Session-Id': init.scope.workSessionId } : {}),
      ...(init?.scope?.sessionCode ? { 'X-Orc-Session-Code': init.scope.sessionCode } : {}),
      ...(init?.scope?.taskKey ? { 'X-Orc-Task-Key': init.scope.taskKey } : {}),
    },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    ...(init?.signal ? { signal: init.signal } : {}),
  });
  return (await res.json()) as T;
}

export async function handleMcpJsonRpcMessage(
  msg: JsonRpcRequest,
  ipcUrl: string,
  ipcToken: string,
  scope?: IpcContextScope,
  signal?: AbortSignal,
  serverName: string = resolveInternalOrcMcpServerName(scope),
): Promise<Record<string, unknown> | null> {
  const method = msg.method ?? '';
  const hasId = msg.id !== undefined;

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const clientVer =
      typeof msg.params?.['protocolVersion'] === 'string'
        ? msg.params['protocolVersion']
        : '2024-11-05';
    return {
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: {
        protocolVersion: clientVer,
        capabilities: { tools: {} },
        serverInfo: { name: serverName, version: '0.2.0' },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: msg.id ?? null, result: {} };
  }

  if (method === 'tools/list') {
    const data = await fetchIpcJson<IpcToolsResponse>(ipcUrl, ipcToken, '/tools', {
      ...(scope ? { scope } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!data.ok) {
      return {
        jsonrpc: '2.0',
        id: msg.id ?? null,
        error: { code: -32000, message: data.error ?? 'Failed to list orc tools' },
      };
    }
    return {
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: {
        tools: (data.tools ?? []).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      },
    };
  }

  if (method === 'tools/call') {
    const name = typeof msg.params?.['name'] === 'string' ? msg.params['name'] : '';
    const args =
      msg.params?.['arguments'] &&
      typeof msg.params['arguments'] === 'object' &&
      !Array.isArray(msg.params['arguments'])
        ? (msg.params['arguments'] as Record<string, unknown>)
        : {};
    const data = await fetchIpcJson<IpcCallResponse>(ipcUrl, ipcToken, '/tools/call', {
      method: 'POST',
      body: { name, arguments: args },
      ...(scope ? { scope } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!data.result) {
      return {
        jsonrpc: '2.0',
        id: msg.id ?? null,
        result: {
          content: [{ type: 'text', text: data.error ?? `Failed to call tool '${name}'` }],
          isError: true,
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: {
        content: [{ type: 'text', text: data.result.content }],
        isError: Boolean(data.result.isError),
      },
    };
  }

  if (!hasId) return null;
  return {
    jsonrpc: '2.0',
    id: msg.id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

/**
 * Runs a lightweight newline-delimited JSON-RPC 2.0 stdio MCP server forwarding
 * `tools/list` and `tools/call` concurrently to the live parent `orc` process over loopback IPC,
 * with `notifications/cancelled` abort forwarding and serialized stdout writes.
 */
export async function runOrcMcpBridge(options?: Partial<McpBridgeOptions>): Promise<void> {
  const { ipcUrl, ipcToken } = await resolveIpcCredentials(options);
  const scope = resolveIpcScopeFromEnv(options?.scope);

  const configured = process.env['ORC_MCP_SERVER_NAME']?.trim().toLowerCase();
  const serverName = configured && isInternalOrcMcpServerName(configured)
    ? configured
    : resolveInternalOrcMcpServerName(scope);

  const input = options?.input ?? process.stdin;
  const output = options?.output ?? process.stdout;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  const inFlightControllers = new Map<string, AbortController>();
  const pendingPromises = new Set<Promise<void>>();
  const writeJson = (obj: Record<string, unknown>): void => {
    output.write(`${JSON.stringify(obj)}\n`);
  };
  const keyForId = (id: string | number | null | undefined): string | undefined =>
    id === undefined || id === null ? undefined : `${typeof id}:${String(id)}`;

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeJson({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      continue;
    }

    if (parsed.method === 'notifications/cancelled') {
      const targetId = parsed.params?.['requestId'] as string | number | null | undefined;
      const key = keyForId(targetId);
      if (key) {
        inFlightControllers.get(key)?.abort();
      }
      continue;
    }

    if (pendingPromises.size >= MAX_INFLIGHT_MCP_REQUESTS) {
      if (parsed.id !== undefined) {
        writeJson({
          jsonrpc: '2.0',
          id: parsed.id,
          error: {
            code: -32000,
            message: `MCP bridge busy (max ${MAX_INFLIGHT_MCP_REQUESTS} concurrent requests exceeded)`,
          },
        });
      }
      continue;
    }

    const reqKey = keyForId(parsed.id);
    const ac = new AbortController();
    if (reqKey) {
      inFlightControllers.set(reqKey, ac);
    }

    const task = (async () => {
      try {
        const response = await handleMcpJsonRpcMessage(parsed, ipcUrl, ipcToken, scope, ac.signal, serverName);
        if (response && !ac.signal.aborted) {
          writeJson(response);
        }
      } catch (err) {
        if (!ac.signal.aborted && parsed.id !== undefined) {
          writeJson({
            jsonrpc: '2.0',
            id: parsed.id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      } finally {
        if (reqKey && inFlightControllers.get(reqKey) === ac) {
          inFlightControllers.delete(reqKey);
        }
      }
    })();

    pendingPromises.add(task);
    void task.finally(() => {
      pendingPromises.delete(task);
    });
  }

  if (pendingPromises.size > 0) {
    await Promise.allSettled([...pendingPromises]);
  }
}

/**
 * Fallback CLI client (`orc ctl <command>`) talking to the live `orc` IPC endpoint.
 */
export async function callLiveOrcCommand(
  command: string,
  options?: {
    readonly ipcUrl?: string;
    readonly ipcToken?: string;
    readonly ipcConfigPath?: string;
    readonly scope?: IpcContextScope;
  },
): Promise<{ readonly ok: boolean; readonly content: string }> {
  const { ipcUrl, ipcToken } = await resolveIpcCredentials(options);
  const scope = resolveIpcScopeFromEnv(options?.scope);
  const data = await fetchIpcJson<IpcCallResponse>(ipcUrl, ipcToken, '/command', {
    method: 'POST',
    body: { command },
    ...(scope ? { scope } : {}),
  });
  if (!data.result) {
    return { ok: false, content: data.error ?? 'IPC command failed' };
  }
  return {
    ok: data.ok && !data.result.isError,
    content: data.result.content,
  };
}

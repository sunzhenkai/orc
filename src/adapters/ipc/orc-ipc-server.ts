import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { HarnessToolResult, PermissionRequest } from 'harnix';
import type { InteractivePermissionPrompt } from '../harnix/bridge.js';
import {
  assessDangerousAction,
  formatDangerousInferredKind,
} from '../../domain/types.js';
import {
  isReadOnlyOrcPluginInvocation,
  isReadOnlyOrcSlashCommand,
} from '../../plugins/orc-control-plugin.js';
import type { AgentPluginRegistry } from '../../plugins/registry.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../../plugins/types.js';

export interface AcpStdioMcpServerConfig {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
}

export interface IpcContextScope {
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly taskCode?: string;
}

export interface OrcIpcServerOptions {
  readonly registry: AgentPluginRegistry;
  readonly getContext: (scope?: IpcContextScope) => AgentPluginContext;
  readonly onAskPermission?: (scope?: IpcContextScope) => InteractivePermissionPrompt | undefined;
  readonly isWorkspaceReadOnly?: (scope?: IpcContextScope) => boolean;
  readonly getDangerGuard?: () => boolean;
  readonly requireWriteApproval?: (scope?: IpcContextScope) => boolean;
}

function readScopeHeaders(req: http.IncomingMessage): IpcContextScope | undefined {
  const sessionId =
    typeof req.headers['x-orc-session-id'] === 'string' && req.headers['x-orc-session-id'].trim()
      ? req.headers['x-orc-session-id'].trim()
      : undefined;
  const taskId =
    typeof req.headers['x-orc-task-id'] === 'string' && req.headers['x-orc-task-id'].trim()
      ? req.headers['x-orc-task-id'].trim()
      : undefined;
  const taskCode =
    typeof req.headers['x-orc-task-code'] === 'string' && req.headers['x-orc-task-code'].trim()
      ? req.headers['x-orc-task-code'].trim()
      : undefined;
  if (!sessionId && !taskId && !taskCode) return undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(taskCode ? { taskCode } : {}),
  };
}

function constantTimeTokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 2 * 1024 * 1024) {
      throw new Error('IPC request payload too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('IPC request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Per-process loopback IPC control server (127.0.0.1 ephemeral port + random bearer token).
 * Exposes the live AgentPluginRegistry and OrcProcessControlPort to external ACP agents
 * via the built-in stdio MCP bridge (`orc mcp-bridge`) or `orc ctl` fallback.
 */
export class OrcIpcServer {
  readonly token: string;
  private server: http.Server | undefined;
  private boundUrl: string | undefined;
  private configFilePath: string | undefined;
  private readonly sessionAllowedTiers = new Set<string>();

  constructor(private readonly options: OrcIpcServerOptions) {
    this.token = crypto.randomBytes(24).toString('hex');
  }

  get url(): string | undefined {
    return this.boundUrl;
  }

  get configPath(): string | undefined {
    return this.configFilePath;
  }

  clearSessionAllowedTiers(sessionId?: string): void {
    if (!sessionId) {
      this.sessionAllowedTiers.clear();
      return;
    }
    const prefix = `${sessionId}:`;
    for (const key of this.sessionAllowedTiers) {
      if (key.startsWith(prefix)) {
        this.sessionAllowedTiers.delete(key);
      }
    }
  }

  async start(): Promise<string> {
    if (this.boundUrl) return this.boundUrl;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind orc IPC server to loopback port');
    }
    this.server = server;
    this.boundUrl = `http://127.0.0.1:${addr.port}`;
    const cfgPath = path.join(
      os.tmpdir(),
      `orc-ipc-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
    );
    await fs.writeFile(
      cfgPath,
      JSON.stringify({ url: this.boundUrl, token: this.token, pid: process.pid }),
      { encoding: 'utf8', mode: 0o600 },
    );
    this.configFilePath = cfgPath;
    return this.boundUrl;
  }

  async close(): Promise<void> {
    const srv = this.server;
    const cfgPath = this.configFilePath;
    this.server = undefined;
    this.boundUrl = undefined;
    this.configFilePath = undefined;
    if (cfgPath) {
      await fs.rm(cfgPath, { force: true }).catch(() => {});
    }
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }

  buildMcpServerConfig(binPath: string, scope?: IpcContextScope): AcpStdioMcpServerConfig {
    if (!this.boundUrl || !this.configFilePath) {
      throw new Error('OrcIpcServer must be started before building MCP config.');
    }
    const env: Array<{ readonly name: string; readonly value: string }> = [
      { name: 'ORC_IPC_CONFIG', value: this.configFilePath },
    ];
    if (scope?.sessionId) env.push({ name: 'ORC_IPC_SESSION_ID', value: scope.sessionId });
    if (scope?.taskId) env.push({ name: 'ORC_IPC_TASK_ID', value: scope.taskId });
    if (scope?.taskCode) env.push({ name: 'ORC_IPC_TASK_CODE', value: scope.taskCode });
    return {
      name: 'orc',
      command: process.execPath,
      args: [binPath, 'mcp-bridge'],
      env,
    };
  }

  buildEnvOverrides(scope?: IpcContextScope): Readonly<Record<string, string>> {
    if (!this.configFilePath) return {};
    return {
      ORC_IPC_CONFIG: this.configFilePath,
      ...(scope?.sessionId ? { ORC_IPC_SESSION_ID: scope.sessionId } : {}),
      ...(scope?.taskId ? { ORC_IPC_TASK_ID: scope.taskId } : {}),
      ...(scope?.taskCode ? { ORC_IPC_TASK_CODE: scope.taskCode } : {}),
    };
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
    });
    res.end(body);
  }

  private authorize(req: http.IncomingMessage): boolean {
    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return constantTimeTokenEquals(header.slice(7).trim(), this.token);
  }

  private async checkPermission(
    tool: RegisteredPluginTool,
    args: Record<string, unknown>,
    ctx: AgentPluginContext,
    scope?: IpcContextScope,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const isReadonlyExec =
      (tool.name === 'orc_exec_command' &&
        typeof args['command'] === 'string' &&
        (ctx.processControl?.isReadOnlyCommand?.(args['command']) ??
          isReadOnlyOrcSlashCommand(args['command']))) ||
      isReadOnlyOrcPluginInvocation(tool.name, args);

    if (tool.tier === 'readonly' || tool.tier === 'tracking' || isReadonlyExec) {
      return { allowed: true };
    }

    if (ctx.permissionMode === 'readonly') {
      return {
        allowed: false,
        reason: `Tool '${tool.name}' is blocked in readonly permission mode.`,
      };
    }

    if (tool.tier === 'side_effect' && this.options.isWorkspaceReadOnly?.(scope)) {
      return {
        allowed: false,
        reason: `Tool '${tool.name}' is blocked by the task workspace read-only phase gate.`,
      };
    }

    const permReq: PermissionRequest = {
      requestId: `ipc_${crypto.randomUUID().slice(0, 8)}`,
      toolName: tool.name,
      toolKind: 'execute',
      title:
        tool.name === 'orc_exec_command' && typeof args['command'] === 'string'
          ? `orc ${args['command']}`
          : tool.name,
      input: args,
    };

    const dangerGuardEnabled = this.options.getDangerGuard ? this.options.getDangerGuard() : true;
    if (dangerGuardEnabled && tool.tier === 'side_effect') {
      const danger = assessDangerousAction(permReq);
      if (danger) {
        const ask = ctx.onAskPermission ?? this.options.onAskPermission?.(scope);
        if (!ask) {
          return {
            allowed: false,
            reason: 'dangerous_action_requires_confirmation',
          };
        }
        const outcome = await ask(permReq, formatDangerousInferredKind(danger.category));
        if (outcome === 'allow_once' || outcome === 'allow_kind') {
          return { allowed: true };
        }
        return { allowed: false, reason: `User denied dangerous tool '${tool.name}'.` };
      }
    }

    if (tool.tier === 'orchestrator_plan') {
      return { allowed: true };
    }

    if (ctx.permissionMode === 'auto' && !this.options.requireWriteApproval?.(scope)) {
      return { allowed: true };
    }

    // tier === 'side_effect' && permissionMode === 'ask' (scoped per task or session so
    // approving a side-effect tier in Session A never leaks into concurrent Session B)
    const tierScopeKey = `${scope?.taskId ?? ctx.taskId ?? scope?.sessionId ?? ctx.sessionId ?? 'global'}:${tool.tier}`;
    if (this.sessionAllowedTiers.has(tierScopeKey)) {
      return { allowed: true };
    }

    const ask = ctx.onAskPermission ?? this.options.onAskPermission?.(scope);
    if (!ask) {
      return {
        allowed: false,
        reason:
          ctx.permissionMode === 'auto'
            ? 'sage_exploring_write_requires_confirmation'
            : `Tool '${tool.name}' requires interactive approval in ask mode.`,
      };
    }

    const outcome = await ask(permReq, 'orc_control');
    if (outcome === 'allow_kind') {
      this.sessionAllowedTiers.add(tierScopeKey);
      return { allowed: true };
    }
    if (outcome === 'allow_once') {
      return { allowed: true };
    }
    return { allowed: false, reason: `User denied '${tool.name}'.` };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.authorize(req)) {
      this.sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }

    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const scope = readScopeHeaders(req);

    try {
      if (method === 'GET' && urlPath === '/health') {
        this.sendJson(res, 200, { ok: true, pid: process.pid });
        return;
      }

      if (method === 'GET' && urlPath === '/tools') {
        const ctx = this.options.getContext(scope);
        const bundle = this.options.registry.resolve(ctx);
        this.sendJson(res, 200, {
          ok: true,
          mode: ctx.mode,
          tools: bundle.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
            tier: t.tier,
            pluginId: t.pluginId,
          })),
        });
        return;
      }

      if (method === 'POST' && urlPath === '/tools/call') {
        const body = await readJsonBody(req);
        const toolName = typeof body['name'] === 'string' ? body['name'].trim() : '';
        const toolArgs =
          body['arguments'] &&
          typeof body['arguments'] === 'object' &&
          !Array.isArray(body['arguments'])
            ? (body['arguments'] as Record<string, unknown>)
            : {};

        const ctx = this.options.getContext(scope);
        const bundle = this.options.registry.resolve(ctx);
        const tool = bundle.tools.find((t) => t.name === toolName);
        if (!tool) {
          this.sendJson(res, 404, {
            ok: false,
            result: {
              content: `Tool '${toolName}' is not available in current '${ctx.mode}' mode.`,
              isError: true,
            } satisfies HarnessToolResult,
          });
          return;
        }

        const decision = await this.checkPermission(tool, toolArgs, ctx, scope);
        if (!decision.allowed) {
          this.sendJson(res, 200, {
            ok: true,
            result: {
              content: decision.reason ?? `Tool '${toolName}' denied.`,
              isError: true,
            } satisfies HarnessToolResult,
          });
          return;
        }

        const ac = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.once('close', onClientClose);
        try {
          const result = await tool.execute(toolArgs, {
            runId: `ipc_${crypto.randomUUID().slice(0, 8)}`,
            sessionId: ctx.sessionId,
            signal: ac.signal,
          });
          if (!res.writableEnded) {
            this.sendJson(res, 200, { ok: true, result });
          }
        } finally {
          res.off('close', onClientClose);
        }
        return;
      }

      if (method === 'POST' && urlPath === '/command') {
        const body = await readJsonBody(req);
        const command = typeof body['command'] === 'string' ? body['command'].trim() : '';
        if (!command) {
          this.sendJson(res, 400, { ok: false, error: 'Missing command' });
          return;
        }
        const ctx = this.options.getContext(scope);
        const bundle = this.options.registry.resolve(ctx);
        const execTool = bundle.tools.find((t) => t.name === 'orc_exec_command');
        if (!execTool) {
          this.sendJson(res, 403, { ok: false, error: 'orc_exec_command not available in current mode' });
          return;
        }
        const decision = await this.checkPermission(execTool, { command }, ctx, scope);
        if (!decision.allowed) {
          this.sendJson(res, 403, { ok: false, error: decision.reason ?? 'Permission denied' });
          return;
        }
        const ac = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.once('close', onClientClose);
        try {
          const result = await execTool.execute(
            { command },
            { runId: `ctl_${crypto.randomUUID().slice(0, 8)}`, sessionId: ctx.sessionId, signal: ac.signal },
          );
          if (!res.writableEnded) {
            this.sendJson(res, 200, { ok: !result.isError, result });
          }
        } finally {
          res.off('close', onClientClose);
        }
        return;
      }

      this.sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${method} ${urlPath}` });
    } catch (err) {
      this.sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

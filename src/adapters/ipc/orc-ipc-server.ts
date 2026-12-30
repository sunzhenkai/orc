import { resolveInternalOrcMcpServerName } from '../../domain/internal-mcp.js';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { HarnessToolResult, PermissionRequest } from 'harnix';
import {
  buildMcpErrorDedupeKey,
  buildToolErrorDedupeKey,
  isExemptPermissionDenialReason,
  redactSensitiveText,
  type RuntimeErrorLogger,
} from '../../app/issue-log-service.js';
import {
  verifyGitPushPreExecution,
  verifyManagedGitPushCommandPreExecution,
} from '../git/git-delivery-inspector.js';
import type { InteractivePermissionPrompt } from '../harnix/bridge.js';
import { parseExternalMcpToolName } from '../../domain/external-mcp.js';
import { isReadOnlyOrcSlashCommand } from '../../domain/orc-command.js';
import { extractCollapsedToolErrorLine } from '../../domain/tool-error-summary.js';
import {
  evaluateIpcPluginPermission,
  SessionApprovalStore,
  type DangerousActionAssessment,
  type TurnDangerGrantStore,
} from '../../domain/types.js';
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
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly taskKey?: string;
}

export type IpcGreyZoneDangerAssessor = (
  request: PermissionRequest,
  scope: IpcContextScope | undefined,
  signal: AbortSignal,
) => Promise<DangerousActionAssessment | undefined>;

export interface OrcIpcServerOptions {
  readonly registry: AgentPluginRegistry;
  readonly getContext: (scope?: IpcContextScope) => AgentPluginContext;
  readonly onAskPermission?: (scope?: IpcContextScope) => InteractivePermissionPrompt | undefined;
  readonly onPermissionWaiting?: (
    request: PermissionRequest,
    inferredKind: string,
    scope?: IpcContextScope,
  ) => void;
  readonly isWorkspaceReadOnly?: (scope?: IpcContextScope) => boolean;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    args: Record<string, unknown>,
    scope?: IpcContextScope,
  ) => boolean;
  readonly getDangerGuard?: () => boolean;
  readonly assessGreyZoneDanger?: IpcGreyZoneDangerAssessor;
  readonly approvalStore?: SessionApprovalStore;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly issueLog?: RuntimeErrorLogger;
}

function readHeader(req: http.IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function readScopeHeaders(req: http.IncomingMessage): IpcContextScope | undefined {
  const sessionId = readHeader(req, 'x-orc-session-id');
  const workSessionId = readHeader(req, 'x-orc-work-session-id');
  const sessionCode = readHeader(req, 'x-orc-session-code');
  const taskKey = readHeader(req, 'x-orc-task-key');
  if (!sessionId && !workSessionId && !sessionCode && !taskKey) return undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(workSessionId ? { workSessionId } : {}),
    ...(sessionCode ? { sessionCode } : {}),
    ...(taskKey ? { taskKey } : {}),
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
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private startPromise: Promise<string> | undefined;
  private readonly approvalStore: SessionApprovalStore;

  constructor(private readonly options: OrcIpcServerOptions) {
    this.token = crypto.randomBytes(24).toString('hex');
    this.approvalStore = options.approvalStore ?? new SessionApprovalStore();
  }

  get url(): string | undefined {
    return this.boundUrl;
  }

  get configPath(): string | undefined {
    return this.configFilePath;
  }

  /**
   * Clears cached `ask`-mode approvals matching either `workSessionId` OR `sessionId`
   * (or clears all cached approvals when omitted).
   */
  clearSessionAllowedTiers(idOrWorkSessionId?: string): void {
    this.approvalStore.clear(idOrWorkSessionId);
  }

  async start(): Promise<string> {
    if (this.closed) throw new Error('OrcIpcServer is closed');
    if (this.boundUrl && this.configFilePath) return this.boundUrl;
    if (this.startPromise) return this.startPromise;

    const pending = (async (): Promise<string> => {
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
      const cfgPath = path.join(
        os.tmpdir(),
        `orc-ipc-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
      );
      let url: string;
      try {
        if (this.closed) throw new Error('OrcIpcServer is closed');
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          throw new Error('Failed to bind orc IPC server to loopback port');
        }
        url = `http://127.0.0.1:${addr.port}`;
        await fs.writeFile(
          cfgPath,
          JSON.stringify({ url, token: this.token, pid: process.pid }),
          { encoding: 'utf8', mode: 0o600 },
        );
        if (this.closed) throw new Error('OrcIpcServer is closed');
      } catch (err) {
        await fs.rm(cfgPath, { force: true }).catch(() => {});
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
        throw err;
      }
      this.server = server;
      this.configFilePath = cfgPath;
      this.boundUrl = url;
      return url;
    })();

    this.startPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.startPromise === pending) {
        this.startPromise = undefined;
      }
    }
  }

  close(): Promise<void> {
    this.closed = true;
    return (this.closePromise ??= this.finishClose());
  }

  private async finishClose(): Promise<void> {
    const pendingStart = this.startPromise;
    if (pendingStart) await pendingStart.catch(() => {});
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
    const serverName = resolveInternalOrcMcpServerName(scope);
    const env: Array<{ readonly name: string; readonly value: string }> = [
      { name: 'ORC_IPC_CONFIG', value: this.configFilePath },
      { name: 'ORC_MCP_SERVER_NAME', value: serverName },
    ];
    if (scope?.sessionId) env.push({ name: 'ORC_IPC_SESSION_ID', value: scope.sessionId });
    if (scope?.workSessionId) {
      env.push({ name: 'ORC_IPC_WORK_SESSION_ID', value: scope.workSessionId });
    }
    if (scope?.sessionCode) env.push({ name: 'ORC_IPC_SESSION_CODE', value: scope.sessionCode });
    if (scope?.taskKey) env.push({ name: 'ORC_IPC_TASK_KEY', value: scope.taskKey });
    const args = this.resolveMcpBridgeArgs(binPath);
    return {
      name: serverName,
      command: process.execPath,
      args,
      env,
    };
  }

  private resolveMcpBridgeArgs(binPath: string): readonly string[] {
    if (path.basename(binPath) === 'bin.js') {
      const siblingPath = path.join(path.dirname(binPath), 'mcp-bridge-bin.js');
      if (fsSync.existsSync(siblingPath)) {
        return [siblingPath];
      }
    }
    return [binPath, 'mcp-bridge'];
  }

  buildEnvOverrides(scope?: IpcContextScope): Readonly<Record<string, string>> {
    if (!this.boundUrl || !this.configFilePath) return {};
    return {
      ORC_IPC_CONFIG: this.configFilePath,
      ...(scope?.sessionId ? { ORC_IPC_SESSION_ID: scope.sessionId } : {}),
      ...(scope?.workSessionId ? { ORC_IPC_WORK_SESSION_ID: scope.workSessionId } : {}),
      ...(scope?.sessionCode ? { ORC_IPC_SESSION_CODE: scope.sessionCode } : {}),
      ...(scope?.taskKey ? { ORC_IPC_TASK_KEY: scope.taskKey } : {}),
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
    signal?: AbortSignal,
  ): Promise<{ allowed: boolean; reason?: string; policyReason?: string }> {
    const workSessionId = scope?.workSessionId ?? ctx.workSessionId;
    const sessionId = scope?.sessionId ?? ctx.sessionId;
    const rawAsk = ctx.onAskPermission ?? this.options.onAskPermission?.(scope);
    const ask: InteractivePermissionPrompt | undefined = rawAsk
      ? (permReq, inferredKind, meta) => {
          this.options.onPermissionWaiting?.(permReq, inferredKind, scope);
          return rawAsk(permReq, inferredKind, meta);
        }
      : undefined;
    const dangerGuardEnabled = this.options.getDangerGuard ? this.options.getDangerGuard() : true;

    const decision = await evaluateIpcPluginPermission(
      {
        toolName: tool.name,
        toolTier: tool.tier,
        ...(tool.externalServerId ? { externalServerId: tool.externalServerId } : {}),
        ...(tool.approvalKind ? { approvalKind: tool.approvalKind } : {}),
        ...(tool.destructive || tool.annotations?.destructiveHint === true
          ? { destructive: true }
          : {}),
        args,
        permissionMode: ctx.permissionMode,
        agentMode: ctx.mode,
        ...(ctx.mainReadonlyGuard ? { mainReadonlyGuard: ctx.mainReadonlyGuard } : {}),
        isWorkspaceReadOnly: Boolean(this.options.isWorkspaceReadOnly?.(scope)),
        dangerGuard: dangerGuardEnabled,
        ...(this.options.assessGreyZoneDanger
          ? {
              assessGreyZoneDanger: (permReq, permSignal) =>
                this.options.assessGreyZoneDanger!(permReq, scope, permSignal),
            }
          : {}),
        isReadOnlySlashCommand: (cmd) =>
          ctx.processControl?.isReadOnlyCommand?.(cmd) ?? isReadOnlyOrcSlashCommand(cmd),
        ...(this.options.isReadOnlyPluginInvocation
          ? {
              isReadOnlyPluginInvocation: (toolName, toolArgs) =>
                Boolean(this.options.isReadOnlyPluginInvocation?.(toolName, toolArgs, scope)),
            }
          : {}),
        approvalStore: this.approvalStore,
        approvalScope: {
          ...(workSessionId ? { workSessionId } : {}),
          ...(sessionId ? { sessionId } : {}),
        },
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
        ...(this.options.turnDangerGrants
          ? { turnDangerGrants: this.options.turnDangerGrants }
          : {}),
        preExecuteGitPushCheck: (pushScope, commandText, cwd) =>
          verifyGitPushPreExecution(pushScope, {
            commandText,
            ...(cwd ? { cwd } : {}),
          }),
        preExecuteUnscopedGitPushCheck: (commandText, cwd, expectedVerifiedCandidateSha) =>
          verifyManagedGitPushCommandPreExecution(
            commandText,
            cwd,
            expectedVerifiedCandidateSha ? { expectedVerifiedCandidateSha } : undefined,
          ),
        ...(ask ? { onAsk: ask } : {}),
      },
      signal,
    );

    return decision.allowed
      ? { allowed: true, ...(decision.policyReason ? { policyReason: decision.policyReason } : {}) }
      : {
          allowed: false,
          ...(decision.reason ? { reason: decision.reason } : {}),
          ...(decision.policyReason ? { policyReason: decision.policyReason } : {}),
        };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const scope = readScopeHeaders(req);

    if (!this.authorize(req)) {
      this.options.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'ipc',
        code: 'IPC_UNAUTHORIZED',
        message: `Unauthorized IPC request: ${method} ${urlPath}`,
        ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
        ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
        ...(scope?.sessionCode ? { workSessionCode: scope.sessionCode } : {}),
        ...(scope?.taskKey ? { taskKey: scope.taskKey } : {}),
        dedupeKey: `ipc_unauth:${method}:${urlPath}`,
        metadata: { method, urlPath },
      });
      this.sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }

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
          tools: bundle.wireTools.map((t) => ({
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
          const msg = `Tool '${toolName}' is not available in current '${ctx.mode}' mode.`;
          this.options.issueLog?.recordRuntimeError({
            level: 'warn',
            source: 'ipc',
            code: 'IPC_TOOL_UNAVAILABLE',
            message: msg,
            domainSlug: ctx.domainSlug,
            ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
            ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
            ...(ctx.sessionCode ? { workSessionCode: ctx.sessionCode } : {}),
            ...(ctx.taskKey ? { taskKey: ctx.taskKey } : {}),
            dedupeKey: buildToolErrorDedupeKey(ctx.sessionId, toolName || 'unknown', msg),
            metadata: { toolName, mode: ctx.mode, endpoint: '/tools/call' },
          });
          this.sendJson(res, 404, {
            ok: false,
            result: {
              content: msg,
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
          const decision = await this.checkPermission(tool, toolArgs, ctx, scope, ac.signal);
          if (!decision.allowed) {
            const denyContent = decision.reason ?? `Tool '${toolName}' denied.`;
            if (!isExemptPermissionDenialReason(decision.policyReason)) {
              const redactedDenyContent = redactSensitiveText(denyContent);
              const parsedExt = parseExternalMcpToolName(tool.name);
              const extServerId = tool.externalServerId ?? parsedExt?.serverId;
              const extToolName = tool.externalToolName ?? parsedExt?.toolName ?? tool.name;
              const denyDedupeKey = extServerId
                ? buildMcpErrorDedupeKey(extServerId, extToolName, redactedDenyContent)
                : buildToolErrorDedupeKey(ctx.sessionId, tool.name, redactedDenyContent);
              this.options.issueLog?.recordRuntimeError({
                level: 'warn',
                source: 'ipc',
                code: 'IPC_SCOPE_DENIED',
                message: `IPC tool '${toolName}' denied (${decision.policyReason ?? 'denied'}): ${redactedDenyContent}`,
                domainSlug: ctx.domainSlug,
                ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
                ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
                ...(ctx.sessionCode ? { workSessionCode: ctx.sessionCode } : {}),
                ...(ctx.taskKey ? { taskKey: ctx.taskKey } : {}),
                dedupeKey: denyDedupeKey,
                metadata: {
                  toolName: tool.name,
                  mode: ctx.mode,
                  permissionMode: ctx.permissionMode,
                  ...(decision.policyReason ? { policyReason: decision.policyReason } : {}),
                  ...(decision.reason ? { reason: decision.reason } : {}),
                },
              });
            }
            if (!res.writableEnded) {
              this.sendJson(res, 200, {
                ok: true,
                result: {
                  content: denyContent,
                  isError: true,
                } satisfies HarnessToolResult,
              });
            }
            return;
          }

          const result = await tool.execute(toolArgs, {
            runId: `ipc_${crypto.randomUUID().slice(0, 8)}`,
            sessionId: ctx.sessionId,
            signal: ac.signal,
          });
          if (result.isError && !ac.signal.aborted && !tool.externalServerId) {
            const redactedResultContent = redactSensitiveText(result.content);
            const summaryLine =
              extractCollapsedToolErrorLine(redactedResultContent, 240) ||
              redactedResultContent.trim().slice(0, 240);
            if (!/main_session_offload_triggered/iu.test(result.content)) {
              this.options.issueLog?.recordRuntimeError({
                level: 'error',
                source: 'ipc',
                code: 'IPC_TOOL_FAILED',
                message: `IPC tool '${tool.name}' failed: ${summaryLine || 'tool error'}`,
                domainSlug: ctx.domainSlug,
                ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
                ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
                ...(ctx.sessionCode ? { workSessionCode: ctx.sessionCode } : {}),
                ...(ctx.taskKey ? { taskKey: ctx.taskKey } : {}),
                dedupeKey: buildToolErrorDedupeKey(
                  ctx.sessionId,
                  tool.name,
                  summaryLine || tool.name,
                ),
                metadata: {
                  toolName: tool.name,
                  mode: ctx.mode,
                  ...(summaryLine ? { errorSummary: summaryLine } : {}),
                },
              });
            }
          }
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
          const msg = 'orc_exec_command not available in current mode';
          this.options.issueLog?.recordRuntimeError({
            level: 'warn',
            source: 'ipc',
            code: 'IPC_TOOL_UNAVAILABLE',
            message: `${msg} (mode=${ctx.mode})`,
            domainSlug: ctx.domainSlug,
            ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
            ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
            ...(ctx.sessionCode ? { workSessionCode: ctx.sessionCode } : {}),
            ...(ctx.taskKey ? { taskKey: ctx.taskKey } : {}),
            metadata: { command, mode: ctx.mode, endpoint: '/command' },
          });
          this.sendJson(res, 403, { ok: false, error: msg });
          return;
        }
        const ac = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.once('close', onClientClose);
        try {
          const decision = await this.checkPermission(
            execTool,
            { command },
            ctx,
            scope,
            ac.signal,
          );
          if (!decision.allowed) {
            const denyMsg = decision.reason ?? 'Permission denied';
            if (!isExemptPermissionDenialReason(decision.policyReason)) {
              const redactedCommand = redactSensitiveText(command).slice(0, 120);
              this.options.issueLog?.recordRuntimeError({
                level: 'warn',
                source: 'ipc',
                code: 'IPC_SCOPE_DENIED',
                message: `IPC command '${redactedCommand}' denied (${decision.policyReason ?? 'denied'}): ${redactSensitiveText(denyMsg)}`,
                domainSlug: ctx.domainSlug,
                ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
                ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
                ...(ctx.sessionCode ? { workSessionCode: ctx.sessionCode } : {}),
                ...(ctx.taskKey ? { taskKey: ctx.taskKey } : {}),
                metadata: {
                  command: redactedCommand,
                  mode: ctx.mode,
                  permissionMode: ctx.permissionMode,
                  ...(decision.policyReason ? { policyReason: decision.policyReason } : {}),
                },
              });
            }
            if (!res.writableEnded) {
              this.sendJson(res, 403, { ok: false, error: denyMsg });
            }
            return;
          }
          const result = await execTool.execute(
            { command },
            { runId: `ctl_${crypto.randomUUID().slice(0, 8)}`, sessionId: ctx.sessionId, signal: ac.signal },
          );
          if (result.isError && !ac.signal.aborted) {
            const redactedCommand = redactSensitiveText(command).slice(0, 120);
            const redactedResultContent = redactSensitiveText(result.content);
            const summaryLine =
              extractCollapsedToolErrorLine(redactedResultContent, 240) ||
              redactedResultContent.trim().slice(0, 240);
            this.options.issueLog?.recordRuntimeError({
              level: 'error',
              source: 'ipc',
              code: 'IPC_COMMAND_FAILED',
              message: `IPC command '${redactedCommand}' failed: ${summaryLine || 'command error'}`,
              domainSlug: ctx.domainSlug,
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
              ...(ctx.sessionCode ? { workSessionCode: ctx.sessionCode } : {}),
              ...(ctx.taskKey ? { taskKey: ctx.taskKey } : {}),
              metadata: {
                command: redactedCommand,
                mode: ctx.mode,
                ...(summaryLine ? { errorSummary: summaryLine } : {}),
              },
            });
          }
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
      this.options.issueLog?.recordRuntimeError({
        level: 'error',
        source: 'ipc',
        code: 'IPC_REQUEST_ERROR',
        error: err,
        ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
        ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
        ...(scope?.sessionCode ? { workSessionCode: scope.sessionCode } : {}),
        ...(scope?.taskKey ? { taskKey: scope.taskKey } : {}),
        metadata: { method, urlPath },
      });
      this.sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

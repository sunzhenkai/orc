import {
  buildMcpErrorDedupeKey,
  redactSensitiveText,
  type RuntimeErrorLogger,
} from '../../app/issue-log-service.js';
import {
  collectEffectiveServerAllowlist,
  DEFAULT_EXTERNAL_MCP_IDLE_TTL_MS,
  type ExternalMcpConfig,
  type ExternalMcpServerConfig,
  type ExternalMcpToolCallResult,
  type ExternalMcpToolDescriptor,
} from '../../domain/external-mcp.js';
import { extractCollapsedToolErrorLine } from '../../domain/tool-error-summary.js';
import type { McpKbToolCaller } from '../knowledge/mcp-kb-adapter.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { StreamableHttpMcpTransport } from './http-transport.js';
import { StdioMcpTransport, type ExternalMcpTransport } from './stdio-transport.js';

export interface McpServerProbeResult {
  readonly ok: boolean;
  readonly serverId: string;
  readonly transport: string;
  readonly toolCount: number;
  readonly tools: readonly ExternalMcpToolDescriptor[];
  readonly latencyMs: number;
  readonly error?: string;
}

export interface McpClientManagerOptions {
  readonly getConfig: () => ExternalMcpConfig;
  readonly secrets: SecretStore;
  readonly idleTtlMs?: number;
  readonly transportFactory?: (server: ExternalMcpServerConfig) => ExternalMcpTransport;
  readonly issueLog?: RuntimeErrorLogger;
}

interface ManagedClientEntry {
  readonly serverId: string;
  readonly configFingerprint: string;
  readonly transport: ExternalMcpTransport;
  lastUsedAt: number;
}

function fingerprintServerConfig(server: ExternalMcpServerConfig): string {
  return JSON.stringify({
    id: server.id,
    transport: server.transport,
    command: server.command,
    args: server.args,
    env: server.env,
    cwd: server.cwd,
    url: server.url,
    headers: server.headers,
    apiKeyEnv: server.apiKeyEnv,
    secretRef: server.secretRef,
    authHeader: server.authHeader,
    authScheme: server.authScheme,
    caCertPath: server.caCertPath,
    caCertEnv: server.caCertEnv,
    timeoutMs: server.timeoutMs,
    maxRedirects: server.maxRedirects,
  });
}

/**
 * Single `OrcApp`-owned lazy pool of external MCP server connections with an in-memory
 * tool catalog snapshot cache. Snapshot reads are strictly synchronous so
 * `AgentPluginRegistry.resolve(ctx)` never performs network or subprocess I/O.
 */
export class McpClientManager {
  private readonly clients = new Map<string, ManagedClientEntry>();
  private readonly snapshots = new Map<string, readonly ExternalMcpToolDescriptor[]>();
  private readonly inflightConnect = new Map<string, Promise<ManagedClientEntry>>();
  private readonly idleTtlMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private issueLog: RuntimeErrorLogger | undefined;

  constructor(private readonly options: McpClientManagerOptions) {
    this.issueLog = options.issueLog;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_EXTERNAL_MCP_IDLE_TTL_MS;
    if (this.idleTtlMs > 0) {
      const intervalMs = Math.max(1_000, Math.min(60_000, Math.floor(this.idleTtlMs / 2)));
      this.sweepTimer = setInterval(() => {
        void this.evictIdle();
      }, intervalMs);
      this.sweepTimer.unref?.();
    }
  }

  setIssueLog(issueLog?: RuntimeErrorLogger): void {
    this.issueLog = issueLog;
  }

  // ---- Strictly synchronous snapshot accessors ----

  getSnapshot(serverId: string): readonly ExternalMcpToolDescriptor[] | undefined {
    return this.snapshots.get(serverId.trim().toLowerCase());
  }

  getAllSnapshots(): ReadonlyMap<string, readonly ExternalMcpToolDescriptor[]> {
    return this.snapshots;
  }

  getActiveServerIds(): readonly string[] {
    return [...this.clients.keys()];
  }

  seedSnapshotForTest(serverId: string, tools: readonly ExternalMcpToolDescriptor[]): void {
    this.snapshots.set(serverId.trim().toLowerCase(), [...tools]);
  }

  // ---- Lazy connection & discovery ----

  private createTransport(server: ExternalMcpServerConfig): ExternalMcpTransport {
    if (this.options.transportFactory) {
      return this.options.transportFactory(server);
    }
    if (server.transport === 'stdio') {
      return new StdioMcpTransport(server);
    }
    return new StreamableHttpMcpTransport(server, {
      resolveSecret: (srv) =>
        this.options.secrets.resolveProviderApiKeyAsync({
          ...(srv.apiKeyEnv ? { apiKeyEnv: srv.apiKeyEnv } : {}),
          ...(srv.secretRef ? { secretRef: srv.secretRef } : {}),
        }),
    });
  }

  private findServerConfig(serverId: string): ExternalMcpServerConfig {
    const id = serverId.trim().toLowerCase();
    const cfg = this.options.getConfig();
    const found = cfg.servers.find((s) => s.id === id);
    if (!found) {
      throw new Error(`External MCP server '${serverId}' is not configured.`);
    }
    if (!found.enabled) {
      throw new Error(`External MCP server '${found.id}' is disabled.`);
    }
    return found;
  }

  private async ensureClient(
    server: ExternalMcpServerConfig,
    signal?: AbortSignal,
  ): Promise<ManagedClientEntry> {
    if (this.closed) {
      throw new Error('McpClientManager is closed.');
    }
    const fp = fingerprintServerConfig(server);
    const existing = this.clients.get(server.id);
    if (existing && existing.configFingerprint === fp && existing.transport.isConnected()) {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    if (existing) {
      this.clients.delete(server.id);
      await existing.transport.close().catch(() => {});
    }

    const inflight = this.inflightConnect.get(server.id);
    if (inflight) {
      return inflight;
    }

    const pending = (async (): Promise<ManagedClientEntry> => {
      const transport = this.createTransport(server);
      try {
        await transport.connect(signal);
        const entry: ManagedClientEntry = {
          serverId: server.id,
          configFingerprint: fp,
          transport,
          lastUsedAt: Date.now(),
        };
        if (this.closed) {
          await transport.close().catch(() => {});
          throw new Error('McpClientManager closed during connect.');
        }
        this.clients.set(server.id, entry);
        return entry;
      } catch (err) {
        await transport.close().catch(() => {});
        throw err;
      }
    })();

    this.inflightConnect.set(server.id, pending);
    try {
      return await pending;
    } finally {
      if (this.inflightConnect.get(server.id) === pending) {
        this.inflightConnect.delete(server.id);
      }
    }
  }

  async refreshServerTools(
    serverId: string,
    signal?: AbortSignal,
  ): Promise<readonly ExternalMcpToolDescriptor[]> {
    const server = this.findServerConfig(serverId);
    const client = await this.ensureClient(server, signal);
    const tools = await client.transport.listTools(signal);
    client.lastUsedAt = Date.now();
    this.snapshots.set(server.id, tools);
    return tools;
  }

  async probeServer(serverId: string, signal?: AbortSignal): Promise<McpServerProbeResult> {
    const startedAt = Date.now();
    const id = serverId.trim().toLowerCase();
    const cfg = this.options.getConfig();
    const server = cfg.servers.find((s) => s.id === id);
    if (!server) {
      return {
        ok: false,
        serverId: id,
        transport: 'unknown',
        toolCount: 0,
        tools: [],
        latencyMs: Date.now() - startedAt,
        error: `External MCP server '${serverId}' is not configured.`,
      };
    }

    try {
      const client = await this.ensureClient(server, signal);
      const tools = await client.transport.listTools(signal);
      client.lastUsedAt = Date.now();
      this.snapshots.set(server.id, tools);
      return {
        ok: true,
        serverId: server.id,
        transport: server.transport,
        toolCount: tools.length,
        tools,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const latencyMs = Date.now() - startedAt;
      if (!this.closed && !signal?.aborted) {
        this.issueLog?.recordRuntimeError({
          level: 'warn',
          source: 'mcp',
          code: 'MCP_PROBE_FAILED',
          error: err,
          message: `External MCP server '${server.id}' probe failed: ${errMsg}`,
          metadata: {
            serverId: server.id,
            transport: server.transport,
            latencyMs,
          },
        });
      }
      return {
        ok: false,
        serverId: server.id,
        transport: server.transport,
        toolCount: 0,
        tools: [],
        latencyMs,
        error: errMsg,
      };
    }
  }

  /**
   * Asynchronously pre-warms in-memory tool snapshots ONLY for enabled servers that have
   * at least one allowlisted tool for the given domain / active profiles.
   * Servers with 0 allowlisted tools are never connected.
   */
  async prewarmForSession(options?: {
    readonly domainSlug?: string;
    readonly activeProfileIds?: readonly string[];
    readonly forceRefresh?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    if (this.closed) return;
    const cfg = this.options.getConfig();
    const tasks: Promise<void>[] = [];

    for (const server of cfg.servers) {
      const allowlist = collectEffectiveServerAllowlist(server, cfg.profiles, {
        ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
        ...(options?.activeProfileIds ? { activeProfileIds: options.activeProfileIds } : {}),
      });
      if (allowlist.size === 0) continue;
      if (!options?.forceRefresh && this.snapshots.has(server.id)) continue;

      tasks.push(
        this.refreshServerTools(server.id, options?.signal)
          .then(() => {})
          .catch((err) => {
            // Non-fatal: a single unreachable external MCP server must never break a turn.
            if (!this.closed && !options?.signal?.aborted) {
              const errMsg = err instanceof Error ? err.message : String(err);
              this.issueLog?.recordRuntimeError({
                level: 'warn',
                source: 'mcp',
                code: 'MCP_PREWARM_FAILED',
                error: err,
                message: `External MCP server '${server.id}' prewarm failed: ${errMsg}`,
                ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
                metadata: {
                  serverId: server.id,
                  transport: server.transport,
                },
              });
            }
          }),
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ExternalMcpToolCallResult> {
    try {
      const server = this.findServerConfig(serverId);
      const client = await this.ensureClient(server, signal);
      const result = await client.transport.callTool(toolName, args, signal);
      client.lastUsedAt = Date.now();
      if (result.isError && !this.closed && !signal?.aborted) {
        const redactedContent = redactSensitiveText(result.content);
        const summaryLine =
          extractCollapsedToolErrorLine(redactedContent, 240) ||
          redactedContent.trim().slice(0, 240);
        this.issueLog?.recordRuntimeError({
          level: 'error',
          source: 'mcp',
          code: 'MCP_CALL_FAILED',
          message: `External MCP tool '${server.id}:${toolName}' failed: ${summaryLine || 'tool error'}`,
          dedupeKey: buildMcpErrorDedupeKey(server.id, toolName, summaryLine || toolName),
          metadata: {
            serverId: server.id,
            transport: server.transport,
            toolName,
            ...(summaryLine ? { errorSummary: summaryLine } : {}),
          },
        });
      }
      return result;
    } catch (err) {
      if (!this.closed && !signal?.aborted) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.issueLog?.recordRuntimeError({
          level: 'error',
          source: 'mcp',
          code: 'MCP_CALL_FAILED',
          error: err,
          message: `External MCP tool '${serverId}:${toolName}' threw: ${errMsg}`,
          dedupeKey: buildMcpErrorDedupeKey(serverId, toolName, errMsg),
          metadata: {
            serverId,
            toolName,
          },
        });
      }
      throw err;
    }
  }

  async evictIdle(nowMs = Date.now()): Promise<number> {
    if (this.idleTtlMs <= 0) return 0;
    let evicted = 0;
    for (const [id, entry] of [...this.clients.entries()]) {
      if (nowMs - entry.lastUsedAt >= this.idleTtlMs) {
        this.clients.delete(id);
        await entry.transport.close().catch(() => {});
        evicted += 1;
      }
    }
    return evicted;
  }

  async invalidateServer(serverId: string): Promise<void> {
    const id = serverId.trim().toLowerCase();
    this.snapshots.delete(id);
    const entry = this.clients.get(id);
    if (entry) {
      this.clients.delete(id);
      await entry.transport.close().catch(() => {});
    }
  }

  async invalidateAll(): Promise<void> {
    this.snapshots.clear();
    const active = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.all(active.map((entry) => entry.transport.close().catch(() => {})));
  }

  /**
   * Adapts this `McpClientManager` into the `McpKbToolCaller` interface consumed by
   * `McpKbKnowledgeAdapter` (ADR 0023 M2).
   */
  asKnowledgeToolCaller(): McpKbToolCaller {
    return {
      isServerAvailable: (serverId: string) => {
        const cfg = this.options.getConfig();
        return cfg.servers.some((s) => s.id === serverId.trim().toLowerCase() && s.enabled);
      },
      listServerTools: async (serverId: string) => {
        const tools = await this.refreshServerTools(serverId);
        return tools.map((t) => t.name);
      },
      callTool: async (request) => {
        return this.callTool(request.serverId, request.toolName, request.arguments);
      },
    };
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const entries = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(entries.map((entry) => entry.transport.close().catch(() => {})));
  }
}

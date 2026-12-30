import {
  AcpHarness,
  HarnixError,
  LOCAL_AGENT_PRESETS as HARNIX_LOCAL_AGENT_PRESETS,
  createHarness,
  defaultHarnixSettings,
  discoverLocalAgents,
  listAcpAgentModels,
  listHarnessDescriptors,
  normalizeHarnixSettings,
  probeHarness,
  redactAcpAgents,
  resolveLoginShellPath,
  validateHarnixSettings,
  type AcpAgentEntry,
  type AcpSessionModelsState,
  type DiscoveredLocalAgent,
  type HarnixSettings,
  type Harness,
  type HarnessDescriptor,
  type HarnessEvent,
  type HarnessHealthCheckResult,
  type HarnessKind,
  type HarnessMessage,
  type HarnessProviderCredentials,
  type HarnessRunResult,
  type HarnessSlashCommand,
  type HarnessTool,
  type LocalAgentPreset,
  type PermissionDecision,
  type PermissionHandler,
  type PermissionRequest,
} from 'harnix';
import type {
  AgentBinding,
  ApprovalScope,
  GreyZoneDangerAssessor,
  InteractivePermissionPrompt,
  MainReadonlyGuard,
  PermissionMode,
  PermissionPolicyOptions,
  PluginToolPermissionMeta,
  PluginToolTier,
  ProviderConfig,
  ReasoningEffort,
  SessionApprovalStore,
  TurnDangerGrantStore,
} from '../../domain/types.js';
import {
  ConcurrencySemaphore,
  createPermissionPolicyHandler,
  resolveEffectivePluginToolRequest,
  type EffectivePluginToolRequest,
} from '../../domain/types.js';
import {
  ORC_NON_INTERACTIVE_ENV_DEFAULTS,
  formatAgentErrorMessage,
  mergeLocalAgentPresets,
  mergeSearchPath,
  shouldRetryWithoutAcpModel,
  upgradeAcpAgentEntry,
  upgradeDiscoveredLocalAgent,
} from '../acp/acp-compat.js';
import {
  verifyGitPushPreExecution,
  verifyManagedGitPushCommandPreExecution,
} from '../git/git-delivery-inspector.js';
import { probeAcpAgentCommands, type ProbeAcpCommandsResult } from '../acp/acp-review.js';
import type { SecretStore } from '../secrets/secret-store.js';
import type { RuntimeErrorLogger } from '../../app/issue-log-service.js';
import { createLocalWorkspaceTools, type LocalToolsLogContext } from '../tools/local-tools.js';

export {
  resolveEffectivePluginToolRequest,
  type ApprovalScope,
  type EffectivePluginToolRequest,
  type GreyZoneDangerAssessor,
  type InteractivePermissionPrompt,
  type MainReadonlyGuard,
  type PermissionPolicyOptions,
};

export interface ExecuteAgentRequest {
  readonly concurrencyLane?: 'default' | 'worker';
  readonly sessionId: string;
  readonly acpSessionId?: string;
  /** Phase 5 C2: probe a fresh milestone-generation ACP pool slot while keeping prior slot live for atomic rollback. */
  readonly startFreshAcpSession?: boolean;
  readonly agentMode?: 'main' | 'work_session' | 'task_worker';
  readonly cwd: string;
  readonly input: string;
  readonly systemPrompt?: string;
  /**
   * Pure-static prefix of `systemPrompt` when `ORC_EXP_STABLE_PROMPT_PREFIX` is enabled.
   * Sent as the wire `system` message so OpenAI-compatible servers (e.g. DeepSeek) can reuse
   * KV prefix cache across the entire `[system + tools]` prefix.
   */
  readonly staticSystemPrompt?: string;
  /**
   * Per-session / per-turn volatile state (`## Dynamic Session State`) separated from
   * `staticSystemPrompt`. Delivered in the current turn's `user` input (after `tools` and
   * prior `history`) so state mutations and cross-session changes never bust `[system + tools]`.
   */
  readonly dynamicSystemPrompt?: string;
  readonly history?: readonly HarnessMessage[];
  readonly binding: AgentBinding;
  readonly settings: HarnixSettings;
  readonly provider?: ProviderConfig;
  readonly tools?: readonly HarnessTool[];
  readonly extraTools?: readonly HarnessTool[];
  readonly toolTierResolver?: (toolName: string) => PluginToolTier | undefined;
  readonly toolMetaResolver?: (toolName: string) => PluginToolPermissionMeta | undefined;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    inputArgs?: Record<string, unknown>,
  ) => boolean;
  /**
   * Pre-execution read-only workspace guard for the single-active Main session.
   * Intercepts any workspace write/edit/delete or non-readonly shell command BEFORE
   * execution (even under `permissionMode: 'auto'`) and triggers automatic offload.
   */
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  /**
   * Dynamic per-tool-call phase gate check. When true (and mode !== 'readonly'), workspace
   * write/edit/delete/exec tools and `side_effect` plugins are denied while `readonly`,
   * `tracking`, and `orchestrator_plan` tools remain allowed so agents can explore, save
   * plans/checkpoints, and unlock the gate once confirmed.
   */
  readonly isWorkspaceReadOnly?: () => boolean;
  /**
   * WorkSession orchestration-only workspace guard. When true (and phase gate is not active),
   * direct workspace write/edit/delete tools are mechanically denied with
   * `work_session_orchestration_only`, while read-only inspection and ALL `orc` orchestration
   * plugins (`task_*`, `session_*`, `orch_*`, etc.) remain allowed, and shell `execute` calls
   * pass through to downstream `acpReadonlyOnly`, `dangerGuard`, and `permissionMode` (`auto`/`ask`)
   * checks so lightweight diagnostic scripts can run while file edits stay delegated to Task Workers.
   */
  readonly isOrchestrationOnly?: () => boolean;
  /**
   * When true (default), dangerous/irreversible actions require explicit per-call interactive
   * confirmation even in `auto` mode or after `allow_kind` in `ask` mode, and fail closed
   * when no interactive `onAskPermission` handler is available.
   */
  readonly dangerGuard?: boolean;
  /**
   * Optional tighten-only grey-zone safety auditor (powered by DecisionService).
   * Invoked ONLY when deterministic danger rules did NOT trigger and the command is not
   * proven safe read-only; can upgrade an ambiguous command to require confirmation,
   * never downgrade a deterministically dangerous command.
   */
  readonly assessGreyZoneDanger?: GreyZoneDangerAssessor;
  /**
   * Optional shared session-scoped approval cache for `ask`-mode `allow_kind` grants.
   * When omitted, `buildPermissionHandler()` uses a fresh per-execution store.
   */
  readonly approvalStore?: SessionApprovalStore;
  readonly approvalScope?: ApprovalScope;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly resolveVerifiedCandidateSha?: () => string | undefined;
  readonly mcpServers?: readonly unknown[];
  readonly extraEnvOverrides?: Readonly<Record<string, string>>;
  readonly readonlyAllowedRoots?: readonly string[];
  readonly safeReadonlyScripts?: readonly string[] | (() => readonly string[] | undefined);
  readonly reasoningEffort?: ReasoningEffort;
  readonly maxTokens?: number;
  readonly extraEnvPassthrough?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
  /** Optional interactive approval wait timeout in ms (>0 fails closed with reason 'approval_wait_timeout'). */
  readonly approvalWaitTimeoutMs?: number;
  /** Optional runtime error logger & context forwarded to local workspace tools. */
  readonly issueLog?: RuntimeErrorLogger;
  readonly logContext?: LocalToolsLogContext;
}

export function resolveHarnessTurnPromptPayload(
  request: Pick<
    ExecuteAgentRequest,
    'input' | 'systemPrompt' | 'staticSystemPrompt' | 'dynamicSystemPrompt'
  >,
): { readonly systemPrompt?: string; readonly input: string } {
  const dynamic = request.dynamicSystemPrompt?.trim();
  if (dynamic && request.staticSystemPrompt !== undefined) {
    const staticPrompt = request.staticSystemPrompt.trim();
    return {
      ...(staticPrompt ? { systemPrompt: staticPrompt } : {}),
      input: request.input ? `${dynamic}\n\n${request.input}` : dynamic,
    };
  }
  return {
    ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
    input: request.input,
  };
}

export interface ExecuteAgentResponse {
  readonly result: HarnessRunResult;
  readonly remoteAcpSessionId?: string;
  readonly acpModels?: AcpSessionModelsState;
  readonly warnings: readonly string[];
}

export interface AgentExecutionPort {
  listDescriptors(): readonly HarnessDescriptor[];
  discoverLocalAcpAgents(): Promise<readonly DiscoveredLocalAgent[]>;
  probe(options: {
    readonly kind: HarnessKind;
    readonly settings: HarnixSettings;
    readonly provider?: ProviderConfig;
    readonly acpAgentId?: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
  }): Promise<HarnessHealthCheckResult>;
  getCachedAcpModels?(acpAgentId: string, sessionId?: string): AcpSessionModelsState | undefined;
  probeAcpModels(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipPoolCache?: boolean;
  }): Promise<AcpSessionModelsState>;
  getCachedAcpCommands?(acpAgentId: string): readonly HarnessSlashCommand[] | undefined;
  probeAcpCommands?(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipCache?: boolean;
  }): Promise<ProbeAcpCommandsResult>;
  execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse>;
  closeSession(sessionId: string): Promise<void>;
  closeAll(): Promise<void>;
  getPoolStats?(acpAgentId?: string): AcpPoolStats;
  getApprovalWaitTimeoutMs?(): number | undefined;
}

export interface AcpPoolStats {
  readonly totalPoolEntries: number;
  readonly totalLiveConnections: number;
  readonly inFlightConnections: number;
  readonly evictedByCapacity: number;
  readonly evictedByIdleTtl: number;
  readonly closedSessions: number;
}

export interface HarnixBridgeOptions {
  /** Idle TTL for non-worker ACP sessions (main / work_session). Set <= 0 to disable. */
  readonly defaultIdleTtlMs?: number;
  /** Idle TTL for worker-lane ACP sessions. Set <= 0 to disable. */
  readonly workerIdleTtlMs?: number;
  /** Global max live ACP connections per acpAgentId across all poolKeys. */
  readonly maxLiveConnectionsPerAgent?: number;
  /** Optional default timeout in ms for interactive human approval waits (>0 fails closed). */
  readonly approvalWaitTimeoutMs?: number;
  /** Optional harness factory for deterministic unit tests. */
  readonly createAcpHarness?: (params: Parameters<typeof createHarness>[0]) => AcpHarness;
}

export const DEFAULT_ACP_IDLE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_ACP_WORKER_IDLE_TTL_MS = 60 * 1000;

export function buildPermissionHandler(options: PermissionPolicyOptions): PermissionHandler {
  return createPermissionPolicyHandler({
    ...options,
    preExecuteGitPushCheck:
      options.preExecuteGitPushCheck ??
      ((scope, commandText, cwd) =>
        verifyGitPushPreExecution(scope, {
          commandText,
          ...(cwd ? { cwd } : {}),
        })),
    preExecuteUnscopedGitPushCheck:
      options.preExecuteUnscopedGitPushCheck ??
      ((commandText, cwd, expectedVerifiedCandidateSha) =>
        verifyManagedGitPushCommandPreExecution(
          commandText,
          cwd,
          expectedVerifiedCandidateSha ? { expectedVerifiedCandidateSha } : undefined,
        )),
  });
}

export class ApprovalWaitTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Approval wait timed out after ${timeoutMs}ms.`);
    this.name = 'ApprovalWaitTimeoutError';
  }
}

export async function runInteractiveAskWithTimeout(
  ask: InteractivePermissionPrompt,
  permReq: PermissionRequest,
  inferredKind: string,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<'allow_once' | 'allow_kind' | 'deny'> {
  if (signal?.aborted) {
    throw new Error('Operation cancelled while waiting for approval.');
  }
  const hasTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!hasTimeout && !signal) {
    return ask(permReq, inferredKind);
  }
  const askAbortController = new AbortController();
  const expiresAtMs = hasTimeout ? Date.now() + timeoutMs : undefined;
  return new Promise<'allow_once' | 'allow_kind' | 'deny'>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const cancelErr = new Error('Operation cancelled while waiting for approval.');
      askAbortController.abort(cancelErr);
      reject(cancelErr);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (hasTimeout) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const timeoutErr = new ApprovalWaitTimeoutError(timeoutMs);
        askAbortController.abort(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
      timer.unref?.();
    }

    Promise.resolve()
      .then(() =>
        ask(permReq, inferredKind, {
          signal: askAbortController.signal,
          ...(hasTimeout && expiresAtMs !== undefined ? { timeoutMs, expiresAtMs } : {}),
        }),
      )
      .then(
        (answer) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(answer);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
  });
}

function wrapPermissionHandlerForApprovalTimeout(base: PermissionHandler): PermissionHandler {
  return async (
    permReq: PermissionRequest,
    permSignal: AbortSignal,
  ): Promise<PermissionDecision> => {
    try {
      return await base(permReq, permSignal);
    } catch (err) {
      if (err instanceof ApprovalWaitTimeoutError) {
        const rejectOption =
          permReq.options?.find((opt) => opt.kind === 'reject_once') ??
          permReq.options?.find((opt) => opt.kind === 'reject_always');
        return {
          outcome: 'deny',
          ...(rejectOption ? { optionId: rejectOption.optionId } : {}),
          reason: 'approval_wait_timeout',
        };
      }
      throw err;
    }
  };
}

const LOCAL_AGENT_PRESETS: readonly LocalAgentPreset[] = mergeLocalAgentPresets(
  HARNIX_LOCAL_AGENT_PRESETS,
);

const ACP_FINGERPRINT_VOLATILE_ENV_KEYS = new Set(['ORC_IPC_TASK_KEY']);

function stripVolatileFingerprintEnvOverrides(
  envOverrides: Readonly<Record<string, string>>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(envOverrides)) {
    if (!ACP_FINGERPRINT_VOLATILE_ENV_KEYS.has(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function stripVolatileFingerprintMcpServers(
  mcpServers: readonly unknown[] | undefined,
): readonly unknown[] | null {
  if (!mcpServers) return null;
  return mcpServers.map((server) => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) {
      return server;
    }
    const record = server as Record<string, unknown>;
    const rawEnv = record['env'];
    if (Array.isArray(rawEnv)) {
      const filteredEnv = rawEnv.filter(
        (entry) =>
          !(
            entry &&
            typeof entry === 'object' &&
            typeof (entry as Record<string, unknown>)['name'] === 'string' &&
            ACP_FINGERPRINT_VOLATILE_ENV_KEYS.has(
              (entry as Record<string, unknown>)['name'] as string,
            )
          ),
      );
      return {
        ...record,
        env: filteredEnv,
      };
    }
    if (rawEnv && typeof rawEnv === 'object') {
      const filteredEnv: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawEnv as Record<string, unknown>)) {
        if (!ACP_FINGERPRINT_VOLATILE_ENV_KEYS.has(key)) {
          filteredEnv[key] = value;
        }
      }
      return {
        ...record,
        env: filteredEnv,
      };
    }
    return server;
  });
}

interface PooledAcpEntry {
  readonly poolKey: string;
  readonly acpAgentId: string;
  readonly fingerprint: string;
  readonly harness: AcpHarness;
  inFlightCount: number;
}

interface AcpSessionLifecycleMeta {
  readonly sessionId: string;
  readonly acpAgentId: string;
  readonly poolKey: string;
  readonly lane: 'default' | 'worker';
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const ACP_COMMANDS_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedAcpCommandsEntry {
  readonly commands: readonly HarnessSlashCommand[];
  readonly updatedAt: number;
}

export class HarnixBridge implements AgentExecutionPort {
  private readonly acpPool = new Map<string, PooledAcpEntry>();
  private readonly acpSemaphores = new Map<string, { limit: number; sem: ConcurrencySemaphore }>();
  private readonly activeAcpSessionIds = new Set<string>();
  private readonly acpSessionMeta = new Map<string, AcpSessionLifecycleMeta>();
  private readonly acpSessionGenerationByLogicalId = new Map<string, number>();
  private readonly acpCommandsCache = new Map<string, CachedAcpCommandsEntry>();
  private readonly defaultIdleTtlMs: number;
  private readonly workerIdleTtlMs: number;
  private readonly maxLiveConnectionsPerAgent: number | undefined;
  private readonly approvalWaitTimeoutMs: number | undefined;
  private readonly createAcpHarnessFn: (
    params: Parameters<typeof createHarness>[0],
  ) => AcpHarness;
  private evictedByCapacity = 0;
  private evictedByIdleTtl = 0;
  private closedSessions = 0;

  constructor(
    private readonly secrets: SecretStore,
    options?: HarnixBridgeOptions,
  ) {
    this.defaultIdleTtlMs = options?.defaultIdleTtlMs ?? DEFAULT_ACP_IDLE_TTL_MS;
    this.workerIdleTtlMs = options?.workerIdleTtlMs ?? DEFAULT_ACP_WORKER_IDLE_TTL_MS;
    this.maxLiveConnectionsPerAgent = options?.maxLiveConnectionsPerAgent;
    this.approvalWaitTimeoutMs = options?.approvalWaitTimeoutMs;
    this.createAcpHarnessFn =
      options?.createAcpHarness ?? ((params) => createHarness(params) as AcpHarness);
  }

  getApprovalWaitTimeoutMs(): number | undefined {
    return this.approvalWaitTimeoutMs;
  }

  getAcpSemaphoreStats(
    acpAgentId: string,
    lane: ExecuteAgentRequest['concurrencyLane'] = 'default',
  ): { readonly activeCount: number; readonly waitingCount: number } | undefined {
    const key = lane === 'worker' ? `${acpAgentId}:worker` : acpAgentId;
    const entry = this.acpSemaphores.get(key);
    if (!entry) return undefined;
    return {
      activeCount: entry.sem.activeCount,
      waitingCount: entry.sem.waitingCount,
    };
  }

  private getGlobalAcpLimit(maxConcurrentSessions: number): number {
    return Math.max(
      1,
      this.maxLiveConnectionsPerAgent ?? Math.max(maxConcurrentSessions * 2, 6),
    );
  }

  getPoolStats(acpAgentId?: string): AcpPoolStats {
    let totalPoolEntries = 0;
    let totalLiveConnections = 0;
    let inFlightConnections = 0;
    for (const entry of this.acpPool.values()) {
      if (acpAgentId && entry.acpAgentId !== acpAgentId) continue;
      totalPoolEntries += 1;
      totalLiveConnections += entry.harness.listSessionIds().length;
      inFlightConnections += entry.inFlightCount;
    }
    return {
      totalPoolEntries,
      totalLiveConnections,
      inFlightConnections,
      evictedByCapacity: this.evictedByCapacity,
      evictedByIdleTtl: this.evictedByIdleTtl,
      closedSessions: this.closedSessions,
    };
  }

  private clearSessionIdleTimer(sessionId: string): void {
    const meta = this.acpSessionMeta.get(sessionId);
    if (meta?.idleTimer) {
      clearTimeout(meta.idleTimer);
      delete meta.idleTimer;
    }
  }

  private scheduleSessionIdleEviction(
    sessionId: string,
    acpAgentId: string,
    poolKey: string,
    lane: 'default' | 'worker',
  ): void {
    this.clearSessionIdleTimer(sessionId);
    const meta: AcpSessionLifecycleMeta = {
      sessionId,
      acpAgentId,
      poolKey,
      lane,
      lastUsedAt: Date.now(),
    };
    const ttlMs = lane === 'worker' ? this.workerIdleTtlMs : this.defaultIdleTtlMs;
    if (ttlMs > 0) {
      const timer = setTimeout(() => {
        if (this.activeAcpSessionIds.has(sessionId)) return;
        const current = this.acpSessionMeta.get(sessionId);
        if (!current || current.idleTimer !== timer) return;
        this.acpSessionMeta.delete(sessionId);
        const target = this.acpPool.get(current.poolKey);
        if (target && target.harness.listSessionIds().includes(sessionId)) {
          this.evictedByIdleTtl += 1;
          void target.harness
            .closeSession(sessionId)
            .catch(() => {})
            .finally(() => {
              void this.pruneEmptyAcpPoolEntries().catch(() => {});
            });
        } else {
          void this.pruneEmptyAcpPoolEntries().catch(() => {});
        }
      }, ttlMs);
      timer.unref?.();
      meta.idleTimer = timer;
    }
    this.acpSessionMeta.set(sessionId, meta);
  }

  private resolveAcpPoolSessionId(logicalSessionId: string, generation: number): string {
    return generation > 0 ? `${logicalSessionId}#m${generation}` : logicalSessionId;
  }

  getActiveAcpPoolSessionId(logicalSessionId: string): string {
    const gen = this.acpSessionGenerationByLogicalId.get(logicalSessionId) ?? 0;
    return this.resolveAcpPoolSessionId(logicalSessionId, gen);
  }

  private async ensureGlobalAcpCapacity(
    acpAgentId: string,
    incomingSessionId: string,
    maxConcurrentSessions: number,
    protectedSessionId?: string,
  ): Promise<void> {
    await this.pruneEmptyAcpPoolEntries();
    const globalLimit = this.getGlobalAcpLimit(maxConcurrentSessions);
    const liveEntries: Array<{ readonly poolEntry: PooledAcpEntry; readonly sessionId: string }> = [];
    for (const poolEntry of this.acpPool.values()) {
      if (poolEntry.acpAgentId !== acpAgentId) continue;
      for (const sid of poolEntry.harness.listSessionIds()) {
        if (sid === incomingSessionId) return;
        liveEntries.push({ poolEntry, sessionId: sid });
      }
    }
    if (liveEntries.length < globalLimit) return;

    const evictable = liveEntries
      .filter((item) => !this.activeAcpSessionIds.has(item.sessionId))
      .sort((a, b) => {
        // Keep protectedSessionId (e.g. previous milestone generation during switch probe) last in eviction order
        const aProt = a.sessionId === protectedSessionId ? 1 : 0;
        const bProt = b.sessionId === protectedSessionId ? 1 : 0;
        if (aProt !== bProt) return aProt - bProt;
        const ma = this.acpSessionMeta.get(a.sessionId);
        const mb = this.acpSessionMeta.get(b.sessionId);
        const ta = ma?.lastUsedAt ?? 0;
        const tb = mb?.lastUsedAt ?? 0;
        if (ta !== tb) return ta - tb;
        const la = ma?.lane === 'worker' ? 0 : 1;
        const lb = mb?.lane === 'worker' ? 0 : 1;
        return la - lb;
      });

    let remaining = liveEntries.length;
    for (const cand of evictable) {
      if (remaining < globalLimit) break;
      this.clearSessionIdleTimer(cand.sessionId);
      this.acpSessionMeta.delete(cand.sessionId);
      await cand.poolEntry.harness.closeSession(cand.sessionId).catch(() => {});
      this.evictedByCapacity += 1;
      remaining -= 1;
    }
    await this.pruneEmptyAcpPoolEntries();
  }

  private getAcpSemaphore(
    acpAgentId: string,
    maxConcurrentSessions: number,
    lane: ExecuteAgentRequest['concurrencyLane'] = 'default',
  ): ConcurrencySemaphore {
    // A parent can hold its slot while awaiting task_run on the same agent.
    const key = lane === 'worker' ? `${acpAgentId}:worker` : acpAgentId;
    const limit = Math.max(1, maxConcurrentSessions);
    const existing = this.acpSemaphores.get(key);
    if (existing && existing.limit === limit) {
      return existing.sem;
    }
    const sem = new ConcurrencySemaphore(limit);
    this.acpSemaphores.set(key, { limit, sem });
    return sem;
  }

  listDescriptors(): readonly HarnessDescriptor[] {
    return listHarnessDescriptors();
  }

  async discoverLocalAcpAgents(): Promise<readonly DiscoveredLocalAgent[]> {
    const pathEnv = mergeSearchPath(await resolveLoginShellPath());
    const raw = await discoverLocalAgents({
      presets: LOCAL_AGENT_PRESETS,
      pathEnv,
    });
    return raw.map((item) => upgradeDiscoveredLocalAgent(item));
  }

  private async resolveCredentials(
    provider: ProviderConfig,
    modelOverride?: string,
    signal?: AbortSignal,
  ): Promise<HarnessProviderCredentials> {
    const apiKey = await this.secrets.resolveProviderApiKeyAsync({
      ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      ...(provider.secretRef ? { secretRef: provider.secretRef } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!apiKey.trim() && provider.apiKeyEnv && !provider.secretRef) {
      throw new Error(
        `Provider '${provider.id}' requires environment variable '${provider.apiKeyEnv}', which is not set or empty.`,
      );
    }
    return {
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      apiKey,
      model: modelOverride?.trim() || provider.defaultModel,
    };
  }

  async probe(options: {
    readonly kind: HarnessKind;
    readonly settings: HarnixSettings;
    readonly provider?: ProviderConfig;
    readonly acpAgentId?: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
  }): Promise<HarnessHealthCheckResult> {
    const normalized = normalizeHarnixSettings(options.settings);
    const targetAcpId = options.acpAgentId ?? normalized.acp.defaultAgentId;
    const effectiveSettings =
      options.kind === 'acp' && targetAcpId && normalized.acp.agents[targetAcpId]
        ? {
            ...normalized,
            acp: {
              ...normalized.acp,
              agents: {
                ...normalized.acp.agents,
                [targetAcpId]: upgradeAcpAgentEntry(normalized.acp.agents[targetAcpId]!).entry,
              },
            },
          }
        : normalized;
    const providerCreds = options.provider
      ? await this.resolveCredentials(options.provider, undefined, options.signal)
      : undefined;
    return probeHarness({
      kind: options.kind,
      settings: effectiveSettings,
      ...(providerCreds ? { provider: providerCreds } : {}),
      ...(options.acpAgentId ? { acpAgentId: options.acpAgentId } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  getCachedAcpModels(acpAgentId: string, sessionId?: string): AcpSessionModelsState | undefined {
    if (sessionId) {
      for (const entry of this.acpPool.values()) {
        if (entry.acpAgentId !== acpAgentId) continue;
        const sessionModels = entry.harness.getSessionModels(sessionId);
        if (sessionModels && (sessionModels.availableModels.length > 0 || sessionModels.currentModelId)) {
          return sessionModels;
        }
      }
    }
    for (const entry of this.acpPool.values()) {
      if (entry.acpAgentId !== acpAgentId) continue;
      const cached = entry.harness.getCachedModels();
      if (cached && (cached.availableModels.length > 0 || cached.currentModelId)) {
        return cached;
      }
    }
    return undefined;
  }

  async probeAcpModels(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipPoolCache?: boolean;
  }): Promise<AcpSessionModelsState> {
    if (!options.skipPoolCache) {
      const cached = this.getCachedAcpModels(options.acpAgentId);
      if (cached) {
        return cached;
      }
    }
    const normalized = normalizeHarnixSettings(options.settings);
    const rawEntry = normalized.acp.agents[options.acpAgentId];
    if (!rawEntry) {
      throw new Error(`Unknown ACP agent '${options.acpAgentId}'`);
    }
    const entry = upgradeAcpAgentEntry(rawEntry).entry;
    const probed = await listAcpAgentModels(
      {
        command: entry.command,
        args: entry.args,
        envPassthrough: entry.envPassthrough,
        ...(entry.envOverrides ? { envOverrides: entry.envOverrides } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        initTimeoutMs: entry.initTimeoutMs,
        idleTimeoutMs: entry.idleTimeoutMs,
      },
      options.signal,
    );
    return probed.models;
  }

  getCachedAcpCommands(acpAgentId: string): readonly HarnessSlashCommand[] | undefined {
    const cached = this.acpCommandsCache.get(acpAgentId);
    if (!cached) return undefined;
    if (Date.now() - cached.updatedAt > ACP_COMMANDS_CACHE_TTL_MS) {
      this.acpCommandsCache.delete(acpAgentId);
      return undefined;
    }
    return cached.commands;
  }

  async probeAcpCommands(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipCache?: boolean;
  }): Promise<ProbeAcpCommandsResult> {
    if (!options.skipCache) {
      const cached = this.getCachedAcpCommands(options.acpAgentId);
      if (cached) {
        return { ok: true, commands: cached };
      }
    }
    const normalized = normalizeHarnixSettings(options.settings);
    const rawEntry = normalized.acp.agents[options.acpAgentId];
    if (!rawEntry) {
      return {
        ok: false,
        commands: [],
        message: `Unknown ACP agent '${options.acpAgentId}'`,
      };
    }
    const entry = upgradeAcpAgentEntry(rawEntry).entry;
    if (!entry.enabled) {
      return {
        ok: false,
        commands: [],
        message: `ACP agent '${options.acpAgentId}' is disabled`,
      };
    }
    const probed = await probeAcpAgentCommands(
      {
        command: entry.command,
        args: entry.args,
        envPassthrough: entry.envPassthrough,
        ...(entry.envOverrides ? { envOverrides: entry.envOverrides } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        initTimeoutMs: entry.initTimeoutMs,
        idleTimeoutMs: entry.idleTimeoutMs,
        clientInfo: { name: 'orc', version: '0.1.0' },
      },
      {
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (probed.ok) {
      this.acpCommandsCache.set(options.acpAgentId, {
        commands: probed.commands,
        updatedAt: Date.now(),
      });
    }
    return probed;
  }

  private getOrCreateAcpHarness(
    settings: HarnixSettings,
    acpAgentId: string,
    cwd: string,
    extraEnvPassthrough?: readonly string[],
    extraEnvOverrides?: Readonly<Record<string, string>>,
    mcpServers?: readonly unknown[],
    concurrencyLane: ExecuteAgentRequest['concurrencyLane'] = 'default',
  ): { readonly poolEntry: PooledAcpEntry; readonly entry: AcpAgentEntry } {
    const rawEntry = settings.acp.agents[acpAgentId];
    if (!rawEntry) {
      throw new Error(`ACP agent '${acpAgentId}' is not configured. Run 'orc agent discover --sync'.`);
    }
    const entry = upgradeAcpAgentEntry(rawEntry).entry;
    if (!entry.enabled) {
      throw new Error(`ACP agent '${acpAgentId}' is disabled.`);
    }

    const mergedPassthrough = [
      ...new Set([...entry.envPassthrough, ...(extraEnvPassthrough ?? [])]),
    ];
    const mergedEnvOverrides: Record<string, string> = {
      ...ORC_NON_INTERACTIVE_ENV_DEFAULTS,
      ...(entry.envOverrides ?? {}),
      ...(extraEnvOverrides ?? {}),
    };
    const poolMaxConnections = Math.max(
      settings.acp.maxConcurrentSessions,
      this.getGlobalAcpLimit(settings.acp.maxConcurrentSessions),
    );
    const effectiveSettings: HarnixSettings = {
      ...settings,
      acp: {
        ...settings.acp,
        maxConcurrentSessions: poolMaxConnections,
        agents: {
          ...settings.acp.agents,
          [acpAgentId]: {
            ...entry,
            envPassthrough: mergedPassthrough,
            envOverrides: mergedEnvOverrides,
          },
        },
      },
    };
    const fingerprint = JSON.stringify({
      command: entry.command,
      args: entry.args,
      envPassthrough: mergedPassthrough,
      envOverrides: stripVolatileFingerprintEnvOverrides(mergedEnvOverrides),
      initTimeoutMs: entry.initTimeoutMs,
      promptTimeoutMs: entry.promptTimeoutMs,
      idleTimeoutMs: entry.idleTimeoutMs,
      idleTimeoutAction: entry.idleTimeoutAction ?? 'warn',
      mcpServers: stripVolatileFingerprintMcpServers(mcpServers),
      maxConcurrent: settings.acp.maxConcurrentSessions,
    });
    const lane = concurrencyLane === 'worker' ? 'worker' : 'default';
    const poolKey = `${acpAgentId}::${lane}::${fingerprint}`;

    const cached = this.acpPool.get(poolKey);
    if (cached) {
      return { poolEntry: cached, entry };
    }

    const harness = this.createAcpHarnessFn({
      kind: 'acp',
      settings: effectiveSettings,
      acpAgentId,
      cwd,
      ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
      clientInfo: { name: 'orc', version: '0.1.0' },
    });

    const poolEntry: PooledAcpEntry = {
      poolKey,
      acpAgentId,
      fingerprint,
      harness,
      inFlightCount: 0,
    };
    this.acpPool.set(poolKey, poolEntry);
    return { poolEntry, entry };
  }

  private async ensureAcpSessionSlot(
    poolEntry: PooledAcpEntry,
    sessionId: string,
    protectedSessionId?: string,
  ): Promise<void> {
    if (poolEntry.harness.hasSessionCapacity(sessionId)) return;
    // Evict an idle (non-active) session connection on this harness before rejecting;
    // prefer evicting non-protected sessions first so rollback candidates stay intact during milestone probes.
    const candidates = poolEntry.harness
      .listSessionIds()
      .filter((sid) => sid !== sessionId && !this.activeAcpSessionIds.has(sid))
      .sort((a, b) => (a === protectedSessionId ? 1 : 0) - (b === protectedSessionId ? 1 : 0));
    for (const existingSessionId of candidates) {
      this.clearSessionIdleTimer(existingSessionId);
      this.acpSessionMeta.delete(existingSessionId);
      await poolEntry.harness.closeSession(existingSessionId).catch(() => {});
      this.evictedByCapacity += 1;
      if (poolEntry.harness.hasSessionCapacity(sessionId)) return;
    }
  }

  private async pruneEmptyAcpPoolEntries(): Promise<void> {
    for (const [key, entry] of [...this.acpPool.entries()]) {
      if (entry.inFlightCount === 0 && entry.harness.listSessionIds().length === 0) {
        this.acpPool.delete(key);
        await entry.harness.close().catch(() => {});
      }
    }
  }

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const normalized = normalizeHarnixSettings(request.settings);
    validateHarnixSettings(normalized);

    const kind = request.binding.harnessKind;
    const permissionMode: PermissionMode = request.binding.permissionMode ?? 'ask';
    const effectiveEffort: ReasoningEffort | undefined =
      request.reasoningEffort ?? request.binding.reasoningEffort;
    const warnings: string[] = [];

    const effectiveApprovalWaitTimeoutMs =
      request.approvalWaitTimeoutMs ?? this.approvalWaitTimeoutMs;

    if (kind === 'native' || kind === 'pi') {
      if (!request.provider) {
        throw new Error(
          `Provider is required for '${kind}' harness. Add one via 'orc provider add' or bind an ACP agent.`,
        );
      }
      const providerCreds = await this.resolveCredentials(
        request.provider,
        request.binding.model,
        request.signal,
      );
      const baseTools =
        request.tools ??
        createLocalWorkspaceTools({
          cwd: request.cwd,
          allowWrite: permissionMode !== 'readonly',
          shellMode: permissionMode === 'readonly' ? 'readonly' : 'full',
          ...(request.readonlyAllowedRoots && request.readonlyAllowedRoots.length > 0
            ? { readonlyAllowedRoots: request.readonlyAllowedRoots }
            : {}),
          ...(request.issueLog ? { issueLog: request.issueLog } : {}),
          ...(request.logContext ? { logContext: request.logContext } : {}),
        });
      const seenNames = new Set(baseTools.map((t) => t.name));
      const tools: HarnessTool[] = [
        ...baseTools,
        ...(request.extraTools ?? []).filter((t) => !seenNames.has(t.name)),
      ];

      const effectiveSettings: HarnixSettings =
        kind === 'pi' && effectiveEffort !== undefined
          ? {
              ...normalized,
              pi: {
                ...normalized.pi,
                reasoning: effectiveEffort !== 'off',
                ...(effectiveEffort !== 'off' ? { reasoningEffort: effectiveEffort } : {}),
              },
            }
          : normalized;

      const harness: Harness = createHarness({
        kind,
        settings: effectiveSettings,
        provider: providerCreds,
        cwd: request.cwd,
        defaultTools: tools,
      });

      const onPermission = wrapPermissionHandlerForApprovalTimeout(
        buildPermissionHandler({
          mode: permissionMode,
          ...(request.agentMode ? { agentMode: request.agentMode } : {}),
          cwd: request.cwd,
          ...(request.safeReadonlyScripts !== undefined
            ? { safeReadonlyScripts: request.safeReadonlyScripts }
            : {}),
          ...(request.mainReadonlyGuard ? { mainReadonlyGuard: request.mainReadonlyGuard } : {}),
          ...(request.isWorkspaceReadOnly
            ? { isWorkspaceReadOnly: request.isWorkspaceReadOnly }
            : {}),
          ...(request.isOrchestrationOnly
            ? { isOrchestrationOnly: request.isOrchestrationOnly }
            : {}),
          ...(request.dangerGuard !== undefined ? { dangerGuard: request.dangerGuard } : {}),
          ...(request.assessGreyZoneDanger
            ? { assessGreyZoneDanger: request.assessGreyZoneDanger }
            : {}),
          ...(request.toolTierResolver ? { toolTierResolver: request.toolTierResolver } : {}),
          ...(request.toolMetaResolver ? { toolMetaResolver: request.toolMetaResolver } : {}),
          ...(request.isReadOnlyPluginInvocation
            ? { isReadOnlyPluginInvocation: request.isReadOnlyPluginInvocation }
            : {}),
          ...(request.approvalStore ? { approvalStore: request.approvalStore } : {}),
          ...(request.approvalScope ? { approvalScope: request.approvalScope } : {}),
          ...(request.turnDangerGrants ? { turnDangerGrants: request.turnDangerGrants } : {}),
          ...(request.resolveVerifiedCandidateSha
            ? { resolveVerifiedCandidateSha: request.resolveVerifiedCandidateSha }
            : {}),
          ...(request.onAskPermission
            ? {
                onAsk: (permReq, inferredKind) =>
                  runInteractiveAskWithTimeout(
                    request.onAskPermission!,
                    permReq,
                    inferredKind,
                    effectiveApprovalWaitTimeoutMs,
                    request.signal,
                  ),
              }
            : {}),
        }),
      );

      const turnPayload = resolveHarnessTurnPromptPayload(request);
      const result = await harness.run(
        {
          sessionId: request.sessionId,
          cwd: request.cwd,
          input: turnPayload.input,
          ...(turnPayload.systemPrompt ? { systemPrompt: turnPayload.systemPrompt } : {}),
          ...(request.history ? { history: request.history } : {}),
          ...(effectiveEffort && effectiveEffort !== 'off'
            ? { reasoningEffort: effectiveEffort }
            : {}),
          ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
          tools,
        },
        {
          ...(request.signal ? { signal: request.signal } : {}),
          ...(request.onEvent ? { onEvent: request.onEvent } : {}),
          onPermission,
        },
      );

      return { result, warnings };
    }

    // ACP path
    const acpAgentId = request.binding.acpAgentId ?? normalized.acp.defaultAgentId;
    if (!acpAgentId) {
      throw new Error("No ACP agent specified. Use '--agent acp:<id>' or configure defaultAgentId.");
    }

    const sem = this.getAcpSemaphore(
      acpAgentId,
      normalized.acp.maxConcurrentSessions,
      request.concurrencyLane,
    );
    const lane = request.concurrencyLane === 'worker' ? 'worker' : 'default';
    return sem.run(async (permit) => {
      const currentGen = this.acpSessionGenerationByLogicalId.get(request.sessionId) ?? 0;
      const previousPoolSessionId = this.resolveAcpPoolSessionId(request.sessionId, currentGen);
      const isFreshMilestoneProbe = request.startFreshAcpSession === true;
      const candidateGen = isFreshMilestoneProbe ? currentGen + 1 : currentGen;
      const poolSessionId = this.resolveAcpPoolSessionId(request.sessionId, candidateGen);
      const protectedSessionId = isFreshMilestoneProbe ? previousPoolSessionId : undefined;

      this.clearSessionIdleTimer(poolSessionId);
      await this.ensureGlobalAcpCapacity(
        acpAgentId,
        poolSessionId,
        normalized.acp.maxConcurrentSessions,
        protectedSessionId,
      );
      const { poolEntry, entry } = this.getOrCreateAcpHarness(
        normalized,
        acpAgentId,
        request.cwd,
        request.extraEnvPassthrough,
        request.extraEnvOverrides,
        request.mcpServers,
        request.concurrencyLane,
      );
      const { harness } = poolEntry;
      const previousRemoteAcpSessionId = isFreshMilestoneProbe
        ? harness.getRemoteSessionId(previousPoolSessionId)
        : undefined;

      await this.ensureAcpSessionSlot(poolEntry, poolSessionId, protectedSessionId);
      if (!harness.hasSessionCapacity(poolSessionId)) {
        throw new Error(
          `ACP agent '${acpAgentId}' reached max concurrent sessions (${normalized.acp.maxConcurrentSessions}).`,
        );
      }

      const wrappedOnAsk: InteractivePermissionPrompt | undefined = request.onAskPermission
        ? (permReq, inferredKind) =>
            permit.yieldDuring(
              () =>
                runInteractiveAskWithTimeout(
                  request.onAskPermission!,
                  permReq,
                  inferredKind,
                  effectiveApprovalWaitTimeoutMs,
                  request.signal,
                ),
              request.signal,
            )
        : undefined;

      const onPermission = wrapPermissionHandlerForApprovalTimeout(
        buildPermissionHandler({
          mode: permissionMode,
          ...(request.agentMode ? { agentMode: request.agentMode } : {}),
          cwd: request.cwd,
          ...(request.safeReadonlyScripts !== undefined
            ? { safeReadonlyScripts: request.safeReadonlyScripts }
            : {}),
          acpEntry: entry,
          acpReadonlyOnly: permissionMode === 'readonly',
          ...(request.mainReadonlyGuard ? { mainReadonlyGuard: request.mainReadonlyGuard } : {}),
          ...(request.isWorkspaceReadOnly
            ? { isWorkspaceReadOnly: request.isWorkspaceReadOnly }
            : {}),
          ...(request.isOrchestrationOnly
            ? { isOrchestrationOnly: request.isOrchestrationOnly }
            : {}),
          ...(request.dangerGuard !== undefined ? { dangerGuard: request.dangerGuard } : {}),
          ...(request.assessGreyZoneDanger
            ? { assessGreyZoneDanger: request.assessGreyZoneDanger }
            : {}),
          ...(request.toolTierResolver ? { toolTierResolver: request.toolTierResolver } : {}),
          ...(request.toolMetaResolver ? { toolMetaResolver: request.toolMetaResolver } : {}),
          ...(request.isReadOnlyPluginInvocation
            ? { isReadOnlyPluginInvocation: request.isReadOnlyPluginInvocation }
            : {}),
          ...(request.approvalStore ? { approvalStore: request.approvalStore } : {}),
          ...(request.approvalScope ? { approvalScope: request.approvalScope } : {}),
          ...(request.turnDangerGrants ? { turnDangerGrants: request.turnDangerGrants } : {}),
          ...(request.resolveVerifiedCandidateSha
            ? { resolveVerifiedCandidateSha: request.resolveVerifiedCandidateSha }
            : {}),
          ...(wrappedOnAsk ? { onAsk: wrappedOnAsk } : {}),
        }),
      );

      const metadata: Record<string, unknown> = {};
      if (request.acpSessionId) metadata['acpSessionId'] = request.acpSessionId;
      if (request.binding.model) metadata['acpModel'] = request.binding.model;
      if (effectiveEffort && effectiveEffort !== 'off') {
        metadata['reasoningEffort'] = effectiveEffort;
      }

      const wrappedOnEvent = async (event: HarnessEvent): Promise<void> => {
        if (event.type === 'agent.commands_updated') {
          this.acpCommandsCache.set(acpAgentId, {
            commands: event.commands,
            updatedAt: Date.now(),
          });
        }
        if (request.onEvent) {
          await request.onEvent(event);
        }
      };

      poolEntry.inFlightCount += 1;
      this.activeAcpSessionIds.add(poolSessionId);
      this.acpSessionMeta.set(poolSessionId, {
        sessionId: poolSessionId,
        acpAgentId,
        poolKey: poolEntry.poolKey,
        lane,
        lastUsedAt: Date.now(),
      });
      const acpTurnPayload = resolveHarnessTurnPromptPayload(request);
      let result: HarnessRunResult;
      let runSucceeded = false;
      try {
        try {
          result = await harness.run(
            {
              sessionId: poolSessionId,
              cwd: request.cwd,
              input: acpTurnPayload.input,
              ...(acpTurnPayload.systemPrompt
                ? { systemPrompt: acpTurnPayload.systemPrompt }
                : {}),
              ...(request.history ? { history: request.history } : {}),
              ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            },
            {
              ...(request.signal ? { signal: request.signal } : {}),
              onEvent: wrappedOnEvent,
              onPermission,
            },
          );
          runSucceeded = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (request.binding.model && shouldRetryWithoutAcpModel(msg)) {
            const cleanReason = formatAgentErrorMessage(msg);
            warnings.push(
              `ACP agent '${acpAgentId}' rejected model '${request.binding.model}' (${cleanReason}); retrying with agent default model.`,
            );
            const fallbackMeta: Record<string, unknown> = {};
            if (request.acpSessionId) fallbackMeta['acpSessionId'] = request.acpSessionId;
            try {
              result = await harness.run(
                {
                  sessionId: poolSessionId,
                  cwd: request.cwd,
                  input: acpTurnPayload.input,
                  ...(acpTurnPayload.systemPrompt
                    ? { systemPrompt: acpTurnPayload.systemPrompt }
                    : {}),
                  ...(request.history ? { history: request.history } : {}),
                  ...(Object.keys(fallbackMeta).length > 0 ? { metadata: fallbackMeta } : {}),
                },
                {
                  ...(request.signal ? { signal: request.signal } : {}),
                  onEvent: wrappedOnEvent,
                  onPermission,
                },
              );
              runSucceeded = true;
            } catch (retryErr) {
              if (request.signal?.aborted) throw retryErr;
              const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              const formatted = formatAgentErrorMessage(retryMsg);
              if (retryErr instanceof HarnixError) {
                throw new HarnixError(retryErr.code, formatted, {
                  retryable: retryErr.retryable,
                  ...(retryErr.details ? { details: retryErr.details } : {}),
                  cause: retryErr,
                });
              }
              throw new Error(formatted);
            }
          } else {
            if (request.signal?.aborted) throw err;
            const formatted = formatAgentErrorMessage(msg);
            if (err instanceof HarnixError) {
              throw new HarnixError(err.code, formatted, {
                retryable: err.retryable,
                ...(err.details ? { details: err.details } : {}),
                cause: err,
              });
            }
            throw new Error(formatted);
          }
        }
      } finally {
        poolEntry.inFlightCount = Math.max(0, poolEntry.inFlightCount - 1);
        this.activeAcpSessionIds.delete(poolSessionId);
        if (isFreshMilestoneProbe && !runSucceeded) {
          // Roll back failed fresh-generation probe while leaving previousPoolSessionId intact
          this.clearSessionIdleTimer(poolSessionId);
          this.acpSessionMeta.delete(poolSessionId);
          await harness.closeSession(poolSessionId).catch(() => {});
          void this.pruneEmptyAcpPoolEntries().catch(() => {});
        } else if (harness.listSessionIds().includes(poolSessionId)) {
          this.scheduleSessionIdleEviction(poolSessionId, acpAgentId, poolEntry.poolKey, lane);
        } else {
          this.clearSessionIdleTimer(poolSessionId);
          this.acpSessionMeta.delete(poolSessionId);
          void this.pruneEmptyAcpPoolEntries().catch(() => {});
        }
      }

      const remoteAcpSessionId = harness.getRemoteSessionId(poolSessionId);
      const sessionModels = harness.getSessionModels(poolSessionId) ?? harness.getCachedModels();
      const acpModels =
        sessionModels && (sessionModels.availableModels.length > 0 || sessionModels.currentModelId)
          ? sessionModels
          : undefined;

      if (isFreshMilestoneProbe) {
        const distinctFreshRemote =
          result.stopReason !== 'error' &&
          Boolean(remoteAcpSessionId) &&
          (!previousRemoteAcpSessionId || remoteAcpSessionId !== previousRemoteAcpSessionId);
        if (distinctFreshRemote) {
          this.acpSessionGenerationByLogicalId.set(request.sessionId, candidateGen);
          if (previousPoolSessionId !== poolSessionId) {
            void this.closeRawAcpPoolSession(previousPoolSessionId).catch(() => {});
          }
        } else {
          // Did not obtain a verified distinct remote ACP session -> tear down probe slot and keep previous generation intact
          await this.closeRawAcpPoolSession(poolSessionId).catch(() => {});
        }
      }

      return {
        result,
        ...(remoteAcpSessionId ? { remoteAcpSessionId } : {}),
        ...(acpModels ? { acpModels } : {}),
        warnings,
      };
    }, request.signal);
  }

  private async closeRawAcpPoolSession(rawPoolSessionId: string): Promise<void> {
    this.clearSessionIdleTimer(rawPoolSessionId);
    const hadMeta = this.acpSessionMeta.delete(rawPoolSessionId);
    let closedAny = false;
    await Promise.all(
      [...this.acpPool.values()].map(async ({ harness }) => {
        if (harness.listSessionIds().includes(rawPoolSessionId)) {
          closedAny = true;
        }
        await harness.closeSession(rawPoolSessionId);
      }),
    );
    if (closedAny || hadMeta) {
      this.closedSessions += 1;
    }
    await this.pruneEmptyAcpPoolEntries();
  }

  async closeSession(sessionId: string): Promise<void> {
    const targetIds = new Set<string>([sessionId]);
    const currentGen = this.acpSessionGenerationByLogicalId.get(sessionId);
    if (currentGen !== undefined) {
      targetIds.add(this.resolveAcpPoolSessionId(sessionId, currentGen));
      this.acpSessionGenerationByLogicalId.delete(sessionId);
    }
    for (const key of this.acpSessionMeta.keys()) {
      if (key === sessionId || key.startsWith(`${sessionId}#m`)) {
        targetIds.add(key);
      }
    }
    for (const { harness } of this.acpPool.values()) {
      for (const sid of harness.listSessionIds()) {
        if (sid === sessionId || sid.startsWith(`${sessionId}#m`)) {
          targetIds.add(sid);
        }
      }
    }
    await Promise.all([...targetIds].map((id) => this.closeRawAcpPoolSession(id)));
  }

  async closeAll(): Promise<void> {
    for (const sid of [...this.acpSessionMeta.keys()]) {
      this.clearSessionIdleTimer(sid);
    }
    this.acpSessionMeta.clear();
    this.acpSessionGenerationByLogicalId.clear();
    this.activeAcpSessionIds.clear();
    const entries = [...this.acpPool.values()];
    this.acpPool.clear();
    await Promise.all(entries.map(({ harness }) => harness.close()));
  }
}

export {
  LOCAL_AGENT_PRESETS,
  defaultHarnixSettings,
  normalizeHarnixSettings,
  redactAcpAgents,
  validateHarnixSettings,
};

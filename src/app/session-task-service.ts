import crypto from 'node:crypto';
import type { HarnessEvent, HarnessUsage } from 'harnix';
import { z } from 'zod';
import type { AgentExecutionPort, InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  LEASE_STALE_TTL_MS,
  WorkSessionLeaseConflictError,
  type SqliteStore,
} from '../adapters/storage/sqlite-store.js';
import {
  computeInsertTaskDependencyUpdates,
  computeSplitTaskDependencyUpdates,
  getRunnableSessionTasks,
  isSessionTaskBlockedByFailure,
  validateSessionTaskDag,
} from '../domain/dag.js';
import {
  clipHeadTail,
  detectPrematureProgressReply,
  detectTruncatedOutput,
  runDeliveryPreflightCheck,
} from '../domain/delivery-preflight.js';
import {
  buildRedactedPermissionRequestedPayload,
  redactPermissionSummary,
  type InteractivePermissionPromptMeta,
} from '../domain/permission-policy.js';
import {
  DEFAULT_EFFICIENCY_FLAGS,
  type EfficiencyFlags,
} from '../domain/efficiency-flags.js';
import {
  sanitizeArtifacts,
  splitTopLevelArtifactList,
} from '../domain/handoff-content.js';
import {
  buildSessionTaskTree,
  isPendingWorkerProposal,
  isTaskActivelyExecuting,
  resolveTaskNodeDisplayStatus,
  summarizeSessionTasks,
  summarizeSessionTaskTree,
} from '../domain/session-task-tree.js';
import {
  assessDangerousAction,
  canTransitionWorkSession,
  DEFAULT_KNOWLEDGE_RETRIEVAL_CONFIG,
  detectEmptyOrInterruptedTurn,
  evaluateWorkSessionTransition,
  formatBinding,
  formatKnowledgeRetrievalWorkerBriefBlock,
  getActiveWorkflowStep,
  inferDefaultSpecialistRole,
  isAbortError,
  isSpecialistRoleId,
  normalizeSessionTaskStatus,
  normalizeSpecialistRoleId,
  parseRoleAssignReference,
  type AgentBinding,
  type PermissionMode,
  type ReasoningEffort,
  type RoleDelegationRecord,
  type RunRecord,
  type SessionPlan,
  type SessionTask,
  type SessionTaskKind,
  type SessionTaskOrigin,
  type SessionTaskScopeType,
  type SessionTaskStatus,
  type SessionTaskSummary,
  type SessionTaskTreeInput,
  type SessionTaskTreeNode,
  type SpecialistRoleId,
  type StoredMessage,
  type TokenUsageStats,
  type TurnDangerGrantStore,
  type WorkerEntry,
  type WorkSession,
  type WorkSessionTokenUsageSummary,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { ChatService, SendMessageOptions } from './chat-service.js';
import type { CheckpointService } from './checkpoint-service.js';
import type { DelegationService } from './delegation-service.js';
import type { KnowledgeRetrievalService } from './knowledge-retrieval-service.js';
import { runChatWithPermissionRecovery } from './permission-recovery.js';
import type { RoleService } from './role-service.js';
import {
  TaskDispatchManager,
  type CompactTaskCompletedDeltaItem,
  type CompactTaskWaitResult,
  type PendingYieldWait,
  type RegisterYieldWaitResult,
  type TaskDispatchResult,
  type TaskWaitOptions,
  type TaskWaitResult,
  type YieldWaitAcceptedResult,
} from './task-dispatch-manager.js';
import type { WorkSessionService } from './work-session-service.js';
import type { WorktreeService } from './worktree-service.js';

export type {
  CompactTaskCompletedDeltaItem,
  CompactTaskWaitResult,
  PendingYieldWait,
  RegisterYieldWaitResult,
  TaskDispatchResult,
  TaskWaitOptions,
  TaskWaitResult,
  YieldWaitAcceptedResult,
};

const MAX_TASK_DEPTH = 8;
const MAX_PENDING_PROPOSALS_PER_WORKER = 5;

/** Maximum automatic or agent-driven retries after the initial attempt fails (1 initial + 2 retries = 3 attempts). */
export const MAX_TASK_RETRIES = 2;
export const MAX_TASK_ATTEMPTS = 1 + MAX_TASK_RETRIES;
export const MAX_STICKY_WORKER_TASKS = 8;

const WORKER_BRIEF_GOAL_MAX_CHARS = 1200;
export const WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS = 2000;
const STRICT_READONLY_PREFLIGHT_ROLES = new Set<SpecialistRoleId>([
  'explorer',
  'oracle',
  'reviewer',
]);
const PREMATURE_PROGRESS_GUARD_ROLES = new Set<SpecialistRoleId>([
  'explorer',
  'oracle',
  'reviewer',
  'designer',
]);

function bindingFingerprint(b: AgentBinding): string {
  return `${b.harnessKind}:${b.acpAgentId ?? ''}:${b.providerId ?? ''}:${b.model ?? ''}`;
}

export class TaskRetryExhaustedError extends Error {
  readonly code = 'TASK_RETRY_EXHAUSTED';
  readonly sessionCode: string;
  readonly taskKey?: string;
  readonly roleId?: SpecialistRoleId;
  readonly bindingLabel?: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly sessionPaused: boolean;
  readonly pauseReason: string;
  readonly lastError?: string;

  constructor(info: {
    readonly sessionCode: string;
    readonly taskKey?: string;
    readonly roleId?: SpecialistRoleId;
    readonly bindingLabel?: string;
    readonly attempts: number;
    readonly maxAttempts: number;
    readonly sessionPaused: boolean;
    readonly pauseReason: string;
    readonly lastError?: string;
  }) {
    super(info.pauseReason);
    this.name = 'TaskRetryExhaustedError';
    this.sessionCode = info.sessionCode;
    if (info.taskKey) this.taskKey = info.taskKey;
    if (info.roleId) this.roleId = info.roleId;
    if (info.bindingLabel) this.bindingLabel = info.bindingLabel;
    this.attempts = info.attempts;
    this.maxAttempts = info.maxAttempts;
    this.sessionPaused = info.sessionPaused;
    this.pauseReason = info.pauseReason;
    if (info.lastError) this.lastError = info.lastError;
  }
}

export interface TaskMcpBridgePayload {
  readonly mcpServers?: readonly unknown[];
  readonly extraEnvOverrides?: Readonly<Record<string, string>>;
}

export type TaskMcpBridgeProvider = (
  session: WorkSession,
  task: SessionTask,
) => TaskMcpBridgePayload | undefined | Promise<TaskMcpBridgePayload | undefined>;

export type WorkSessionMcpBridgeProvider = (
  session: WorkSession,
) => TaskMcpBridgePayload | undefined | Promise<TaskMcpBridgePayload | undefined>;

export type TaskAskPermissionProvider = (
  session: WorkSession,
  task: SessionTask,
) => InteractivePermissionPrompt | undefined;

const SplitTaskItemSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  acceptance: z.string().default(''),
  dependsOn: z.array(z.string()).default([]),
  recommendedRole: z.string().optional(),
  recommendedAgent: z.string().optional(),
});

const SplitPayloadSchema = z.array(SplitTaskItemSchema).min(1).max(16);

export interface SessionTaskTreeSnapshot {
  readonly scopeType: SessionTaskScopeType;
  readonly scopeId: string;
  readonly roots: readonly SessionTaskTreeNode[];
  readonly flat: readonly SessionTask[];
  readonly summary: SessionTaskSummary;
}

export interface UpsertSessionTaskInput {
  readonly id?: string;
  readonly key?: string;
  readonly parentId?: string | null;
  readonly position?: number;
  readonly stepId?: string | null;
  readonly origin?: SessionTaskOrigin;
  readonly taskKind?: SessionTaskKind;
  readonly priority?: number;
  readonly proposedByTaskId?: string | null;
  readonly title?: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly dependsOn?: readonly string[];
  readonly roleId?: SpecialistRoleId | null;
  readonly binding?: AgentBinding | null;
  readonly reuseWorkerFromTaskKey?: string | null;
  readonly status?: SessionTaskStatus;
  readonly note?: string | null;
}

export interface ExecutableSessionTaskInput {
  readonly key?: string;
  readonly stepId?: string;
  readonly origin?: SessionTaskOrigin;
  readonly taskKind?: SessionTaskKind;
  readonly priority?: number;
  readonly title: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly dependsOn?: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly reuseWorkerFromTaskKey?: string;
  readonly parentId?: string;
  readonly note?: string;
}

export interface InsertDynamicTaskInput {
  readonly key?: string;
  readonly title: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly afterTaskKeys?: readonly string[];
  readonly beforeTaskKeys?: readonly string[];
  /**
   * Optional failed task keys superseded by this new remediation/replacement task.
   * Superseded tasks are marked `skipped`, their upstream prerequisites transfer to the new task,
   * and their downstream dependents are rewired to depend on the new task so execution unblocks cleanly.
   */
  readonly replacesFailedTaskKeys?: readonly string[];
  readonly stepId?: string;
  readonly origin?: SessionTaskOrigin;
  readonly taskKind?: SessionTaskKind;
  readonly priority?: number;
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly reuseWorkerFromTaskKey?: string;
  readonly parentId?: string;
  readonly note?: string;
}

export interface ReplanRemainingTasksResult {
  readonly keptKeys: readonly string[];
  readonly removedKeys: readonly string[];
  readonly createdTasks: readonly SessionTask[];
  readonly tree: SessionTaskTreeSnapshot;
}

export type SessionTaskServiceEvent =
  | {
      readonly kind: 'tasks_changed';
      readonly scopeType: SessionTaskScopeType;
      readonly scopeId: string;
    }
  | {
      readonly kind: 'task_started';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly agentRef: string;
      readonly model?: string;
      readonly startedAt: number;
    }
  | {
      readonly kind: 'task_event';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly event: HarnessEvent;
    }
  | {
      readonly kind: 'task_finished';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly effectiveRoleId?: SpecialistRoleId;
    }
  | {
      readonly kind: 'task_failed';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly error: string;
    }
  | {
      readonly kind: 'task_cancelled';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly reason?: string;
    };

export interface SplitDynamicSubTaskInput {
  readonly key?: string;
  readonly title: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly dependsOn?: readonly string[];
  readonly stepId?: string;
  readonly priority?: number;
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly reuseWorkerFromTaskKey?: string;
  readonly note?: string;
}

export interface TaskPendingApprovalInfo {
  readonly requestId?: string;
  readonly toolName?: string;
  readonly commandSummary?: string;
  readonly reason?: string;
  readonly requestedAt: string;
  readonly expiresAt?: string;
  readonly remainingMs?: number;
}

export interface GetTaskOutputOptions {
  readonly offset?: number;
  readonly maxChars?: number;
  readonly tail?: boolean;
}

export interface TaskOutputResult {
  readonly sessionCode: string;
  readonly taskKey: string;
  readonly taskId: string;
  readonly status: SessionTaskStatus;
  readonly totalChars: number;
  readonly offset: number;
  readonly returnedChars: number;
  readonly truncated: boolean;
  readonly nextOffset?: number;
  readonly output: string;
}

export interface TaskWaveTaskReport {
  readonly id: string;
  readonly key?: string;
  readonly title: string;
  readonly status: SessionTaskStatus;
  readonly stepId?: string;
  readonly origin?: SessionTaskOrigin;
  readonly roleId?: SpecialistRoleId;
  readonly effectiveRoleId?: SpecialistRoleId;
  readonly agentRef?: string;
  readonly bindingLabel?: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly remainingRetries: number;
  readonly retryBudgetExhausted?: boolean;
  readonly summary?: string;
  readonly outputExcerpt?: string;
  readonly artifacts: readonly string[];
  readonly preflightWarnings?: readonly string[];
  readonly prematureProgressWarning?: string;
  readonly error?: string;
  readonly durationMs?: number;
  readonly tokenUsage?: TokenUsageStats;
}

export interface TaskWaveRemainingTaskSummary {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly status: SessionTaskStatus;
  readonly roleId?: SpecialistRoleId;
  readonly dependsOn: readonly string[];
  readonly blockedByFailure: boolean;
  readonly pendingApproval?: TaskPendingApprovalInfo;
}

export interface TaskWaveProposalSummary {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly stepId?: string;
  readonly proposedByTaskId?: string;
  readonly note?: string;
}

export interface TaskWaveResult {
  readonly mode: 'next_wave' | 'single' | 'batch';
  readonly executed: readonly TaskWaveTaskReport[];
  readonly failedKeys: readonly string[];
  readonly blockedKeys: readonly string[];
  readonly retryBudgetExhaustedKeys?: readonly string[];
  readonly sessionPaused?: boolean;
  readonly pauseReason?: string;
  readonly pendingProposals: readonly TaskWaveProposalSummary[];
  readonly nextRunnableKeys: readonly string[];
  readonly remainingTasks: readonly TaskWaveRemainingTaskSummary[];
  readonly remainingCount: number;
  readonly allDone: boolean;
  readonly adaptationGuidance: string;
}

export type TaskWaveRunResult = TaskWaveResult;

export interface TaskRunCallbacks {
  readonly onDirectStart?: (session: WorkSession) => void;
  readonly onDirectEvent?: (session: WorkSession, event: HarnessEvent) => void | Promise<void>;
  readonly onTaskStart?: (task: SessionTask, agentRef: string, model?: string) => void;
  readonly onTaskEvent?: (task: SessionTask, event: HarnessEvent) => void | Promise<void>;
  readonly onTaskFinish?: (task: SessionTask, warnings: readonly string[]) => void;
  readonly onTaskError?: (task: SessionTask, error: string) => void;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface RunSessionTasksOptions extends TaskRunCallbacks {
  readonly concurrency?: number;
  readonly continueOnError?: boolean;
  /** Retries allowed per failing task using its configured role model (default: MAX_TASK_RETRIES = 2). */
  readonly maxTaskRetries?: number;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly enterWaiting?: boolean;
  readonly leaseToken?: string;
  readonly signal?: AbortSignal;
}

export interface RunSessionTasksResult {
  readonly session: WorkSession;
  readonly tasks: readonly SessionTask[];
  readonly failedKeys: readonly string[];
  readonly pausedByRetryExhaustion?: boolean;
  readonly pauseReason?: string;
  readonly directReply?: string;
  readonly directThinking?: string;
  readonly directUsage?: HarnessUsage;
  readonly directAgentRef?: string;
  readonly directModel?: string;
  readonly directWarnings?: readonly string[];
  readonly directSummary?: string;
  readonly directArtifacts?: readonly string[];
  readonly directError?: string;
  readonly warnings?: readonly string[];
}

export interface WorkSessionOverview {
  readonly session: WorkSession;
  readonly activePlan?: SessionPlan;
  readonly plans: readonly SessionPlan[];
  readonly tasks: readonly SessionTask[];
  readonly tree: SessionTaskTreeSnapshot;
  readonly runs: readonly RunRecord[];
  readonly delegations: readonly RoleDelegationRecord[];
  readonly tokenUsage: WorkSessionTokenUsageSummary;
}

export interface AutoReuseThresholdStats {
  readonly checked: number;
  readonly skippedOverThreshold: number;
  readonly fallbackMissingContextTokens: number;
  readonly rotatedToNewWorker: number;
  readonly reusedAlternateCandidate: number;
}

export interface SessionTaskServiceOptions {
  readonly instanceToken?: string;
  readonly staleLeaseTtlMs?: number;
  readonly worktrees?: WorktreeService;
  readonly bridge?: AgentExecutionPort;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly knowledgeRetrieval?: KnowledgeRetrievalService;
  readonly efficiencyFlags?: EfficiencyFlags;
}

export function sessionTaskStatusIcon(
  status: SessionTaskStatus,
  taskKind?: SessionTaskKind,
): string {
  if (isPendingWorkerProposal({ status, taskKind })) {
    return '◇';
  }
  switch (status) {
    case 'done':
      return '✓';
    case 'in_progress':
      return '▶';
    case 'waiting_approval':
      return '◷';
    case 'failed':
    case 'blocked':
      return '✗';
    case 'cancelled':
    case 'skipped':
      return '⊘';
    default:
      return '○';
  }
}

export function formatSessionTaskTreeLines(
  roots: readonly SessionTaskTreeNode[],
  options?: {
    readonly collapsedIds?: ReadonlySet<string>;
    readonly maxLines?: number;
    readonly showIds?: boolean;
  },
): string[] {
  const out: string[] = [];
  const collapsed = options?.collapsedIds;
  const maxLines = options?.maxLines;
  const showIds = options?.showIds ?? false;

  const visit = (nodes: readonly SessionTaskTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      if (maxLines !== undefined && out.length >= maxLines) return;
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      const isCollapsed = collapsed?.has(node.id) ?? false;
      const foldMark =
        node.children.length > 0 ? (isCollapsed ? `[+${node.children.length}] ` : '') : '';
      const keyTag = node.key ? `[${node.key}] ` : '';
      const roleTag = node.roleId ? ` @${node.roleId}` : '';
      const workerTag = node.binding ? ` · ${formatBinding(node.binding)}` : '';
      const depsTag = node.dependsOn.length > 0 ? ` ←${node.dependsOn.join(',')}` : '';
      const idTag = showIds ? ` (${node.id})` : '';
      const noteTag = node.note ? ` — ${node.note}` : '';
      out.push(
        `${prefix}${connector}${sessionTaskStatusIcon(resolveTaskNodeDisplayStatus(node), node.taskKind)} ${foldMark}${keyTag}${node.title}${roleTag}${workerTag}${depsTag}${idTag}${noteTag}`,
      );
      if (node.children.length > 0 && !isCollapsed) {
        const nextPrefix = node.depth === 0 ? '  ' : `${prefix}${isLast ? '   ' : '│  '}`;
        visit(node.children, nextPrefix);
      }
    }
  };

  visit(roots, '');
  return out;
}

function extractJsonArrayFromText(raw: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw);
  const candidate = fenced?.[1]?.trim() ?? raw.trim();
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start < 0 || end <= start) {
    throw new Error('Could not find a JSON array in agent output.');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
}

function extractSummaryFromOutput(text: string): string {
  const cleaned = text.replace(/\n\s*ARTIFACTS\s*:\s*[^\n]*$/imu, '').trim();
  const match = /^##\s*(?:Summary|总结|结果)\s*\n+([\s\S]*?)(?=\n##\s|$)/imu.exec(cleaned);
  const raw = (match?.[1] ?? cleaned).replace(/\n\s*ARTIFACTS\s*:\s*[^\n]*$/imu, '').trim();
  if (raw.length <= 500) return raw;
  return `${raw.slice(0, 497).trimEnd()}...`;
}

function extractArtifactsFromOutput(text: string): string[] {
  const raw: string[] = [];
  const section = /^##\s*(?:Artifacts|Files|产出|改动文件)\s*\n+([\s\S]*?)(?=\n##\s|$)/imu.exec(text);
  if (section?.[1]) {
    for (const line of section[1].split(/\r?\n/u)) {
      const cleaned = line
        .replace(/^\s*[-*•]\s*/u, '')
        .replace(/`/gu, '')
        .trim();
      if (cleaned && cleaned.length < 240) {
        raw.push(cleaned);
      }
    }
  }
  const inline = /^\s*ARTIFACTS\s*:\s*(.+)$/imu.exec(text);
  if (inline?.[1]) {
    raw.push(...splitTopLevelArtifactList(inline[1]));
  }
  return sanitizeArtifacts(raw, { maxItems: 20, maxItemLength: 180 });
}

/**
 * Layer 3 (`SessionTask`) unified service:
 * - Default lightweight hierarchical checklist tree (8 levels deep) for `work_session` or `main` scopes
 * - Progressive on-demand upgrade to DAG-scheduled executable workers (`sessions(kind='task_worker')`)
 *   when tasks have `objective`/`roleId`/`binding` or when `runTask`/`runSessionTasks` is invoked.
 */
export class SessionTaskService {
  private readonly instanceToken: string;
  private readonly staleLeaseTtlMs: number;
  private readonly worktrees: WorktreeService | undefined;
  private readonly bridge: AgentExecutionPort | undefined;
  private readonly turnDangerGrants: TurnDangerGrantStore | undefined;
  private readonly knowledgeRetrieval: KnowledgeRetrievalService | undefined;
  private readonly efficiencyFlags: EfficiencyFlags;
  private checkpoints: CheckpointService | undefined;
  private defaultTaskMcpBridgeProvider: TaskMcpBridgeProvider | undefined;
  private defaultWorkSessionMcpBridgeProvider: WorkSessionMcpBridgeProvider | undefined;
  private defaultTaskAskPermissionProvider: TaskAskPermissionProvider | undefined;
  private readonly listeners = new Set<(event: SessionTaskServiceEvent) => void>();
  private readonly consecutiveFailuresBySession = new Map<string, number>();
  private readonly dispatchManager = new TaskDispatchManager();
  private readonly activeWorkerSessionIds = new Set<string>();
  private readonly activeTaskByWorkerSession = new Map<string, string>();
  private readonly stickyWorkerTaskHistory = new Map<string, string[]>();
  private readonly pendingApprovalsByTaskId = new Map<
    string,
    {
      readonly requestId: string;
      readonly toolName: string;
      readonly commandSummary?: string;
      readonly reason?: string;
      readonly requestedAt: string;
      readonly expiresAtMs?: number;
    }
  >();
  private readonly autoReuseStats = {
    checked: 0,
    skippedOverThreshold: 0,
    fallbackMissingContextTokens: 0,
    rotatedToNewWorker: 0,
    reusedAlternateCandidate: 0,
  };

  constructor(
    private readonly store: SqliteStore,
    private readonly agents: AgentService,
    private readonly chat: ChatService,
    private readonly workSessions: WorkSessionService,
    private readonly roles?: RoleService,
    private readonly delegations?: DelegationService,
    options: SessionTaskServiceOptions = {},
  ) {
    this.instanceToken =
      options.instanceToken ?? `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    this.worktrees = options.worktrees;
    this.bridge = options.bridge;
    this.turnDangerGrants = options.turnDangerGrants;
    this.knowledgeRetrieval = options.knowledgeRetrieval;
    this.efficiencyFlags = options.efficiencyFlags ?? DEFAULT_EFFICIENCY_FLAGS;
  }

  getEfficiencyFlags(): EfficiencyFlags {
    return this.efficiencyFlags;
  }

  getAutoReuseThresholdStats(): AutoReuseThresholdStats {
    return { ...this.autoReuseStats };
  }

  /**
   * Returns the latest completed non-externalContext run's explicit `contextTokens` for a worker
   * session. Never infers or falls back to cumulative `totalTokens` or `inputTokens + outputTokens`.
   */
  getLatestTrustedContextTokens(workerSessionId: string): number | undefined {
    const runs = this.store.listRunsBySession(workerSessionId, 20);
    for (const run of runs) {
      if (run.status !== 'completed') continue;
      if (run.agentRef.startsWith('council:')) continue;
      if (run.usage?.externalContext === true) continue;
      const ctx = run.usage?.contextTokens;
      if (typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0) {
        return Math.round(ctx);
      }
      // Latest completed non-externalContext run lacks trusted contextTokens -> do NOT fall back to older runs or totalTokens
      return undefined;
    }
    return undefined;
  }

  private isWorkerOverAutoReuseThreshold(workerSessionId: string): boolean {
    if (!this.efficiencyFlags.contextAutoReuseThreshold) return false;
    const trusted = this.getLatestTrustedContextTokens(workerSessionId);
    if (trusted === undefined) return false;
    return trusted >= this.efficiencyFlags.contextAutoReuseThresholdTokens;
  }

  subscribe(listener: (event: SessionTaskServiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: SessionTaskServiceEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from task execution
      }
    }
  }

  private emitTasksChanged(scopeType: SessionTaskScopeType, scopeId: string): void {
    this.emit({ kind: 'tasks_changed', scopeType, scopeId });
  }

  setCheckpoints(checkpoints: CheckpointService): void {
    this.checkpoints = checkpoints;
  }

  getActiveTaskIdForWorkerSession(workerSessionId: string): string | undefined {
    return this.activeTaskByWorkerSession.get(workerSessionId);
  }

  getPendingApprovalForTask(taskId: string): TaskPendingApprovalInfo | undefined {
    const entry = this.pendingApprovalsByTaskId.get(taskId);
    if (!entry) return undefined;
    const remainingMs =
      entry.expiresAtMs !== undefined ? Math.max(0, entry.expiresAtMs - Date.now()) : undefined;
    return {
      requestId: entry.requestId,
      toolName: entry.toolName,
      ...(entry.commandSummary ? { commandSummary: entry.commandSummary } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      requestedAt: entry.requestedAt,
      ...(entry.expiresAtMs !== undefined
        ? { expiresAt: new Date(entry.expiresAtMs).toISOString() }
        : {}),
      ...(remainingMs !== undefined ? { remainingMs } : {}),
    };
  }

  getTaskOutput(
    sessionRef: string,
    taskRef: string,
    options: GetTaskOutputOptions = {},
  ): TaskOutputResult {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) {
      throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    }
    const fullOutput = this.resolveTaskFullAssistantOutput(session, task);
    const totalChars = fullOutput.length;
    const maxChars = Math.max(1, Math.min(200_000, Math.floor(options.maxChars ?? 12_000)));
    let offset: number;
    let output: string;
    let truncated: boolean;
    let nextOffset: number | undefined;
    if (options.tail === true) {
      offset = Math.max(0, totalChars - maxChars);
      output = fullOutput.slice(offset);
      truncated = offset > 0;
      nextOffset = undefined;
    } else {
      offset = Math.max(0, Math.min(totalChars, Math.floor(options.offset ?? 0)));
      output = fullOutput.slice(offset, offset + maxChars);
      truncated = offset + output.length < totalChars;
      nextOffset = truncated ? offset + output.length : undefined;
    }
    return {
      sessionCode: session.code,
      taskKey: task.key ?? task.id,
      taskId: task.id,
      status: task.status,
      totalChars,
      offset,
      returnedChars: output.length,
      truncated,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      output,
    };
  }

  private resolveTaskFullAssistantOutput(session: WorkSession, task: SessionTask): string {
    if (!task.workerSessionId) {
      return task.summary ?? '';
    }
    const messages = this.store.listMessages(task.workerSessionId);
    if (messages.length === 0) {
      return task.summary ?? '';
    }

    const BRIEF_PREFIX = '# Task Execution Brief:';
    const briefIndices: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role === 'user' && m.content.trimStart().startsWith(BRIEF_PREFIX)) {
        briefIndices.push(i);
      }
    }

    if (briefIndices.length > 0) {
      const keyPrefix = task.key
        ? `${BRIEF_PREFIX} ${session.code} · ${task.key}`
        : undefined;
      const titlePrefix = `${BRIEF_PREFIX} ${session.code} — ${task.title}`;
      let matchedBriefPos = -1;
      for (let idx = briefIndices.length - 1; idx >= 0; idx -= 1) {
        const msg = messages[briefIndices[idx]!]!;
        const firstLine = msg.content.trimStart().split(/\r?\n/u, 1)[0]?.trim() ?? '';
        const matchesKey =
          keyPrefix !== undefined &&
          (firstLine === keyPrefix ||
            firstLine.startsWith(`${keyPrefix} `) ||
            firstLine.startsWith(`${keyPrefix}—`));
        const matchesTitle = !keyPrefix && firstLine.startsWith(titlePrefix);
        if (matchesKey || matchesTitle) {
          matchedBriefPos = idx;
          break;
        }
      }
      if (matchedBriefPos >= 0) {
        const startIdx = briefIndices[matchedBriefPos]!;
        const endIdx =
          matchedBriefPos + 1 < briefIndices.length
            ? briefIndices[matchedBriefPos + 1]!
            : messages.length;
        const sliced = messages
          .slice(startIdx + 1, endIdx)
          .filter((m) => m.role === 'assistant')
          .map((m) => m.content.trim())
          .filter(Boolean);
        if (sliced.length > 0) {
          return sliced.join('\n\n');
        }
      }
    }

    const siblings = this.store
      .listSessionTasks('work_session', session.id)
      .filter((t) => t.workerSessionId === task.workerSessionId);
    if (siblings.length <= 1) {
      const allAssistant = messages
        .filter((m) => m.role === 'assistant')
        .map((m) => m.content.trim())
        .filter(Boolean);
      if (allAssistant.length > 0) {
        return allAssistant.join('\n\n');
      }
      return task.summary ?? '';
    }

    const parseTime = (iso?: string): number | undefined => {
      if (!iso) return undefined;
      const ts = Date.parse(iso);
      return Number.isFinite(ts) ? ts : undefined;
    };
    const taskStart = parseTime(task.startedAt);
    const taskEnd = parseTime(task.finishedAt);
    let windowStart = taskStart !== undefined ? taskStart - 2_000 : -Infinity;
    let windowEnd = taskEnd !== undefined ? taskEnd + 2_000 : Infinity;

    for (const sib of siblings) {
      if (sib.id === task.id) continue;
      const sibStart = parseTime(sib.startedAt);
      const sibEnd = parseTime(sib.finishedAt);
      if (taskStart !== undefined && sibEnd !== undefined && sibEnd <= taskStart) {
        windowStart = Math.max(windowStart, sibEnd);
      }
      if (taskStart !== undefined && sibStart !== undefined && sibStart > taskStart) {
        windowEnd = Math.min(windowEnd, sibStart - 1);
      }
    }

    const windowed = messages
      .filter((m) => {
        if (m.role !== 'assistant') return false;
        const ts = parseTime(m.createdAt);
        if (ts === undefined) return false;
        return ts >= windowStart && ts <= windowEnd;
      })
      .map((m) => m.content.trim())
      .filter(Boolean);
    if (windowed.length > 0) {
      return windowed.join('\n\n');
    }

    return task.summary ?? '';
  }

  setDefaultTaskMcpBridgeProvider(provider?: TaskMcpBridgeProvider): void {
    this.defaultTaskMcpBridgeProvider = provider;
  }

  setDefaultWorkSessionMcpBridgeProvider(provider?: WorkSessionMcpBridgeProvider): void {
    this.defaultWorkSessionMcpBridgeProvider = provider;
  }

  setDefaultTaskAskPermissionProvider(provider?: TaskAskPermissionProvider): void {
    this.defaultTaskAskPermissionProvider = provider;
  }

  resetSessionFailureStreak(workSessionId: string): void {
    this.consecutiveFailuresBySession.delete(workSessionId);
  }

  /**
   * Resets interrupted/failed tasks (including exhausted retry attempts) when the user explicitly
   * resumes a paused/failed/blocked WorkSession after resolving the underlying issue.
   * Already completed (`done`/`skipped`) tasks are preserved untouched.
   */
  resetTasksForUserResume(
    workSessionId: string,
    options?: { readonly resetFailed?: boolean },
  ): number {
    this.resetSessionFailureStreak(workSessionId);
    const allTasks = this.store.listSessionTasks('work_session', workSessionId);
    const resetFailed = options?.resetFailed !== false;
    let changed = 0;
    for (const task of allTasks) {
      if (isTaskActivelyExecuting(task)) {
        this.store.updateSessionTask(task.id, {
          status: 'pending',
          error: null,
          finishedAt: null,
        });
        changed += 1;
      } else if (resetFailed && (task.status === 'failed' || task.status === 'blocked')) {
        this.store.updateSessionTask(task.id, {
          status: 'pending',
          error: null,
          finishedAt: null,
          attempts: 0,
        });
        changed += 1;
      }
    }
    if (changed > 0) {
      this.emitTasksChanged('work_session', workSessionId);
    }
    return changed;
  }

  getLatestPauseReason(workSessionId: string): string | undefined {
    const latestCp = this.store.getLatestSessionCheckpoint(workSessionId);
    if (latestCp?.stage === 'paused') {
      return latestCp.blockers[0] || latestCp.contextSummary || undefined;
    }
    const transitions = this.store.listWorkSessionTransitions(workSessionId, 10);
    const latestPause = [...transitions].reverse().find((t) => t.toStatus === 'paused');
    return latestPause?.reason || latestCp?.blockers[0] || undefined;
  }

  private pauseSessionOnRetryExhausted(
    session: WorkSession,
    details: {
      readonly taskKey?: string;
      readonly taskTitle?: string;
      readonly roleId?: SpecialistRoleId;
      readonly bindingLabel?: string;
      readonly attempts: number;
      readonly maxAttempts: number;
      readonly error: string;
    },
  ): { readonly session: WorkSession; readonly pauseReason: string } {
    const taskLabel = details.taskKey
      ? `[${details.taskKey}]${details.taskTitle ? ` ${details.taskTitle}` : ''}`
      : details.taskTitle || '任务';
    const roleLabel = details.roleId ? `@${details.roleId}` : 'worker';
    const modelPart = details.bindingLabel ? ` · ${details.bindingLabel}` : '';
    const retriesCount = Math.max(0, details.maxAttempts - 1);
    const errText = details.error.trim() || '未知错误';
    const pauseReason = `任务 ${taskLabel}（${roleLabel}${modelPart}）连续失败 ${details.attempts} 次（已用尽 ${retriesCount} 次重试），已自动暂停会话等待处理：${errText}`;

    let current = this.store.getWorkSessionById(session.id) ?? session;
    if (current.status !== 'paused' && canTransitionWorkSession(current.status, 'paused')) {
      current = this.workSessions.transitionWorkSession(current.id, 'paused', {
        reason: pauseReason,
        actor: 'system',
      }).session;
    }

    if (this.checkpoints) {
      const latest = this.store.getLatestSessionCheckpoint(current.id);
      this.checkpoints.saveCheckpoint(current.id, {
        stage: 'paused',
        ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
        ...(latest?.criterion ? { criterion: latest.criterion } : {}),
        decisions: latest?.decisions ?? [],
        blockers: [pauseReason],
        nextAction: `请先处理上述报错原因（如配额、认证、网络、环境或角色模型配置），完成后执行 $resume 或 $session resume ${current.code} 继续执行。`,
        contextSummary: pauseReason,
      });
    }

    this.emitTasksChanged('work_session', current.id);
    this.cancelActiveDispatches(session.id);
    return { session: current, pauseReason };
  }

  // ---- Lightweight Hierarchical Tree API ----

  private resolveScopedTask(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    idOrKey: string,
  ): SessionTask | undefined {
    const trimmed = idOrKey.trim();
    if (!trimmed) return undefined;
    const byId = this.store.getSessionTaskById(trimmed);
    if (byId && byId.scopeType === scopeType && byId.scopeId === scopeId) return byId;
    const byKey = this.store.getSessionTaskByKey(scopeType, scopeId, trimmed);
    if (byKey) return byKey;
    const prefixed = this.store.getSessionTaskById(`${scopeId}:${trimmed}`);
    if (prefixed && prefixed.scopeType === scopeType && prefixed.scopeId === scopeId) {
      return prefixed;
    }
    return undefined;
  }

  private allocateTaskId(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    preferredId: string | undefined,
    usedInBatch: Set<string>,
  ): string {
    const clean = preferredId?.trim();
    if (clean) {
      const existing = this.store.getSessionTaskById(clean);
      const collidesOtherScope =
        existing !== undefined && (existing.scopeType !== scopeType || existing.scopeId !== scopeId);
      const candidate = collidesOtherScope ? `${scopeId}:${clean}` : clean;
      if (!usedInBatch.has(candidate)) {
        usedInBatch.add(candidate);
        return candidate;
      }
      throw new Error(`Duplicate task id '${clean}' in the same tree.`);
    }
    let generated = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    while (usedInBatch.has(generated)) {
      generated = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    }
    usedInBatch.add(generated);
    return generated;
  }

  getTree(scopeType: SessionTaskScopeType, scopeId: string): SessionTaskTreeSnapshot {
    const flat = this.store.listSessionTasks(scopeType, scopeId);
    const roots = buildSessionTaskTree(flat, MAX_TASK_DEPTH);
    return {
      scopeType,
      scopeId,
      roots,
      flat,
      summary: summarizeSessionTaskTree(roots),
    };
  }

  setTree(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    nodes: readonly SessionTaskTreeInput[],
  ): SessionTaskTreeSnapshot {
    const flattened: Array<{
      readonly id: string;
      readonly key?: string;
      readonly parentId?: string;
      readonly position: number;
      readonly stepId?: string;
      readonly origin?: SessionTaskOrigin;
      readonly taskKind?: SessionTaskKind;
      readonly priority?: number;
      readonly proposedByTaskId?: string;
      readonly title: string;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly dependsOn?: readonly string[];
      readonly roleId?: SpecialistRoleId;
      readonly binding?: AgentBinding;
      readonly reuseWorkerFromTaskKey?: string;
      readonly status: SessionTaskStatus;
      readonly note?: string;
    }> = [];
    const usedIds = new Set<string>();

    const walk = (
      list: readonly SessionTaskTreeInput[],
      parentId: string | undefined,
      depth: number,
    ): void => {
      if (depth > MAX_TASK_DEPTH) {
        throw new Error(`Task tree exceeds maximum nesting depth of ${MAX_TASK_DEPTH}.`);
      }
      list.forEach((node, idx) => {
        const title = node.title.trim();
        if (!title) throw new Error('Every task must have a non-empty title.');
        const status = node.status ? normalizeSessionTaskStatus(node.status) : 'pending';
        const id = this.allocateTaskId(scopeType, scopeId, node.id, usedIds);
        flattened.push({
          id,
          ...(node.key?.trim() ? { key: node.key.trim().toUpperCase() } : {}),
          ...(parentId ? { parentId } : {}),
          position: idx,
          ...(node.stepId?.trim() ? { stepId: node.stepId.trim() } : {}),
          ...(node.origin ? { origin: node.origin } : {}),
          ...(node.taskKind ? { taskKind: node.taskKind } : {}),
          ...(node.priority !== undefined ? { priority: node.priority } : {}),
          ...(node.proposedByTaskId?.trim()
            ? { proposedByTaskId: node.proposedByTaskId.trim() }
            : {}),
          title,
          ...(node.objective?.trim() ? { objective: node.objective.trim() } : {}),
          ...(node.acceptance?.trim() ? { acceptance: node.acceptance.trim() } : {}),
          ...(node.dependsOn && node.dependsOn.length > 0
            ? { dependsOn: node.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean) }
            : {}),
          ...(node.roleId ? { roleId: node.roleId } : {}),
          ...(node.binding ? { binding: node.binding } : {}),
          ...(node.reuseWorkerFromTaskKey?.trim()
            ? { reuseWorkerFromTaskKey: node.reuseWorkerFromTaskKey.trim() }
            : {}),
          status,
          ...(node.note?.trim() ? { note: node.note.trim() } : {}),
        });
        if (node.children && node.children.length > 0) {
          walk(node.children, id, depth + 1);
        }
      });
    };

    walk(nodes, undefined, 0);
    const keyed = flattened.filter((f) => Boolean(f.key) && f.taskKind !== 'proposal');
    if (keyed.length > 0) {
      const check = validateSessionTaskDag(
        keyed.map((k) => ({ key: k.key!, dependsOn: k.dependsOn ?? [] })),
      );
      if (!check.valid) {
        throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
      }
    }
    this.store.replaceSessionTasksForScope(scopeType, scopeId, flattened);
    this.emitTasksChanged(scopeType, scopeId);
    return this.getTree(scopeType, scopeId);
  }

  upsertTask(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    input: UpsertSessionTaskInput,
  ): SessionTask {
    const existing = input.id
      ? this.resolveScopedTask(scopeType, scopeId, input.id)
      : input.key
        ? this.resolveScopedTask(scopeType, scopeId, input.key)
        : undefined;
    const allInScope = this.store.listSessionTasks(scopeType, scopeId);
    const byId = new Map(allInScope.map((t) => [t.id, t]));

    let resolvedParentId: string | null | undefined;
    if (input.parentId === null) {
      resolvedParentId = null;
    } else if (input.parentId !== undefined) {
      const parent = this.resolveScopedTask(scopeType, scopeId, input.parentId);
      if (!parent) {
        throw new Error(`Parent task '${input.parentId}' not found in current ${scopeType} scope.`);
      }
      if (existing && parent.id === existing.id) {
        throw new Error(`Task '${existing.id}' cannot be its own parent.`);
      }
      let cursor: SessionTask | undefined = parent;
      let depth = 1;
      while (cursor?.parentId) {
        if (existing && cursor.parentId === existing.id) {
          throw new Error(`Reparenting task '${existing.id}' under '${parent.id}' creates a cycle.`);
        }
        cursor = byId.get(cursor.parentId);
        depth += 1;
        if (depth > MAX_TASK_DEPTH) {
          throw new Error(`Task tree exceeds maximum nesting depth of ${MAX_TASK_DEPTH}.`);
        }
      }
      resolvedParentId = parent.id;
    }

    const status =
      input.status !== undefined ? normalizeSessionTaskStatus(input.status) : undefined;
    const normalizedDependsOn =
      input.dependsOn !== undefined
        ? input.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean)
        : undefined;
    const nextKey =
      input.key !== undefined ? input.key.trim().toUpperCase() || undefined : existing?.key;
    const nextTaskKind = input.taskKind ?? existing?.taskKind ?? 'task';

    // Real-time DAG validation for keyed work_session tasks whenever key or dependsOn is specified
    if (
      scopeType === 'work_session' &&
      nextKey &&
      nextTaskKind !== 'proposal' &&
      (input.key !== undefined || input.dependsOn !== undefined || !existing)
    ) {
      const candidateDeps = normalizedDependsOn ?? existing?.dependsOn ?? [];
      const dagNodes = [
        ...allInScope
          .filter(
            (t) =>
              t.id !== existing?.id && Boolean(t.key) && t.taskKind !== 'proposal',
          )
          .map((t) => ({ key: t.key!.toUpperCase(), dependsOn: t.dependsOn })),
        { key: nextKey, dependsOn: candidateDeps },
      ];
      const check = validateSessionTaskDag(dagNodes);
      if (!check.valid) {
        throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
      }
    }

    if (existing) {
      const updated = this.store.updateSessionTask(existing.id, {
        ...(input.key !== undefined ? { key: input.key.trim().toUpperCase() || null } : {}),
        ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        ...(input.taskKind !== undefined ? { taskKind: input.taskKind } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.proposedByTaskId !== undefined
          ? { proposedByTaskId: input.proposedByTaskId }
          : {}),
        ...(input.title !== undefined ? { title: input.title.trim() || existing.title } : {}),
        ...(input.objective !== undefined ? { objective: input.objective.trim() } : {}),
        ...(input.acceptance !== undefined ? { acceptance: input.acceptance.trim() } : {}),
        ...(normalizedDependsOn !== undefined ? { dependsOn: normalizedDependsOn } : {}),
        ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
        ...(input.binding !== undefined ? { binding: input.binding } : {}),
        ...(input.reuseWorkerFromTaskKey !== undefined
          ? {
              reuseWorkerFromTaskKey:
                input.reuseWorkerFromTaskKey === null
                  ? null
                  : input.reuseWorkerFromTaskKey.trim() || null,
            }
          : {}),
        ...(status !== undefined ? { status } : {}),
        ...(status === 'pending' ? { error: null, finishedAt: null } : {}),
        ...(input.note !== undefined ? { note: input.note === null ? null : input.note.trim() } : {}),
      });
      this.emitTasksChanged(scopeType, scopeId);
      return updated;
    }

    const title = input.title?.trim();
    if (!title) throw new Error('Creating a new task requires a non-empty title.');
    const id = this.allocateTaskId(scopeType, scopeId, input.id, new Set<string>());
    const created = this.store.createSessionTask({
      id,
      scopeType,
      scopeId,
      ...(nextKey ? { key: nextKey } : {}),
      ...(typeof resolvedParentId === 'string' ? { parentId: resolvedParentId } : {}),
      ...(input.position !== undefined ? { position: input.position } : {}),
      ...(typeof input.stepId === 'string' && input.stepId.trim()
        ? { stepId: input.stepId.trim() }
        : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.taskKind ? { taskKind: input.taskKind } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(typeof input.proposedByTaskId === 'string' && input.proposedByTaskId.trim()
        ? { proposedByTaskId: input.proposedByTaskId.trim() }
        : {}),
      title,
      ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
      ...(input.acceptance?.trim() ? { acceptance: input.acceptance.trim() } : {}),
      ...(normalizedDependsOn && normalizedDependsOn.length > 0
        ? { dependsOn: normalizedDependsOn }
        : {}),
      ...(input.roleId ? { roleId: input.roleId } : {}),
      ...(input.binding ? { binding: input.binding } : {}),
      ...(typeof input.reuseWorkerFromTaskKey === 'string' && input.reuseWorkerFromTaskKey.trim()
        ? { reuseWorkerFromTaskKey: input.reuseWorkerFromTaskKey.trim() }
        : {}),
      status: status ?? 'pending',
      ...(input.note ? { note: input.note.trim() } : {}),
    });
    this.emitTasksChanged(scopeType, scopeId);
    return created;
  }

  removeTask(scopeType: SessionTaskScopeType, scopeId: string, idOrKey: string): boolean {
    const existing = this.resolveScopedTask(scopeType, scopeId, idOrKey);
    if (!existing) return false;
    // Safely bridge or clear upstream dependencies on sibling tasks so removing a node never leaves dangling DAG refs
    if (existing.key) {
      const removedUpper = existing.key.toUpperCase();
      const upstreamDeps = existing.dependsOn
        .map((d) => d.trim().toUpperCase())
        .filter((d) => d && d !== removedUpper);
      const all = this.store.listSessionTasks(scopeType, scopeId);
      for (const item of all) {
        if (item.id === existing.id || !item.key) continue;
        const upperDeps = item.dependsOn.map((d) => d.trim().toUpperCase());
        if (!upperDeps.includes(removedUpper)) continue;
        const nextDeps = [
          ...new Set(upperDeps.flatMap((d) => (d === removedUpper ? upstreamDeps : [d]))),
        ].filter((d) => d && d !== item.key!.toUpperCase());
        this.store.updateSessionTask(item.id, { dependsOn: nextDeps });
      }
    }
    const deleted = this.store.deleteSessionTask(existing.id);
    if (deleted) this.emitTasksChanged(scopeType, scopeId);
    return deleted;
  }

  rebindScope(
    fromScopeType: SessionTaskScopeType,
    fromScopeId: string,
    toScopeType: SessionTaskScopeType,
    toScopeId: string,
  ): number {
    return this.store.rebindSessionTasksScope(fromScopeType, fromScopeId, toScopeType, toScopeId);
  }

  // ---- WorkSession Overview, Logs & Executable Worker API ----

  getOverview(sessionRef: string): WorkSessionOverview {
    const session = this.workSessions.getWorkSession(sessionRef);
    const activePlan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const plans = this.store.listSessionPlans(session.id);
    const tree = this.getTree('work_session', session.id);
    const runs = this.store.listRuns({ workSessionId: session.id, limit: 50 });
    const delegations = this.store.listRoleDelegations({ workSessionId: session.id, limit: 50 });
    const tokenUsage = this.workSessions.getWorkSessionTokenUsage(session.id);
    return {
      session,
      ...(activePlan ? { activePlan } : {}),
      plans,
      tasks: tree.flat,
      tree,
      runs,
      delegations,
      tokenUsage,
    };
  }

  getTaskTokenUsage(taskId: string): TokenUsageStats {
    return this.store.getSessionTaskTokenUsage(taskId);
  }

  getLogs(
    sessionRef: string,
    taskRef?: string,
  ): {
    readonly session: WorkSession;
    readonly task?: SessionTask;
    readonly messages: readonly StoredMessage[];
    readonly runs: readonly RunRecord[];
  } {
    const session = this.workSessions.getWorkSession(sessionRef);
    if (taskRef) {
      const task = this.resolveScopedTask('work_session', session.id, taskRef);
      if (!task) {
        throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
      }
      return {
        session,
        task,
        messages: task.workerSessionId ? this.store.listMessages(task.workerSessionId) : [],
        runs: this.store.listRuns({ sessionTaskId: task.id, limit: 30 }),
      };
    }
    return {
      session,
      messages: this.store.listMessages(session.transcriptSessionId),
      runs: this.store.listRuns({ workSessionId: session.id, limit: 30 }),
    };
  }

  listTasks(sessionRef: string): SessionTask[] {
    const session = this.workSessions.getWorkSession(sessionRef);
    return this.store.listSessionTasks('work_session', session.id);
  }

  private allocateNextTaskKey(existing: readonly SessionTask[]): string {
    let maxNum = 0;
    for (const item of existing) {
      const m = /^T(\d+)$/iu.exec(item.key ?? '');
      if (m?.[1]) {
        const n = Number.parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > maxNum) maxNum = n;
      }
    }
    return `T${maxNum + 1}`;
  }

  insertDynamicTask(
    sessionRef: string,
    input: InsertDynamicTaskInput,
  ): { readonly task: SessionTask; readonly rewiredTasks: readonly SessionTask[] } {
    const session = this.workSessions.getWorkSession(sessionRef);
    const existing = this.store.listSessionTasks('work_session', session.id);
    const nonProposals = existing.filter((t) => t.taskKind !== 'proposal');
    const byUpperKey = new Map(
      nonProposals
        .filter((t): t is SessionTask & { readonly key: string } => Boolean(t.key))
        .map((t) => [t.key.toUpperCase(), t]),
    );
    const key = (input.key?.trim() || this.allocateNextTaskKey(existing)).toUpperCase();

    const rawAfter = (input.afterTaskKeys ?? [])
      .map((k) => k.trim().toUpperCase())
      .filter(Boolean);
    const rawBefore = (input.beforeTaskKeys ?? [])
      .map((k) => k.trim().toUpperCase())
      .filter(Boolean);
    const supersededSet = new Set(
      (input.replacesFailedTaskKeys ?? [])
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean),
    );
    // When inserting a remediation task after a failed task, automatically supersede the failed node
    // so the remediation task inherits its upstream prerequisites and unblocks downstream dependents.
    if (input.taskKind === 'remediation') {
      for (const afterKey of rawAfter) {
        const node = byUpperKey.get(afterKey);
        if (node && node.status === 'failed') {
          supersededSet.add(afterKey);
        }
      }
    }

    const effectiveAfter = new Set<string>(rawAfter.filter((k) => !supersededSet.has(k)));
    const effectiveBefore = new Set<string>(rawBefore);
    const supersededTasks: SessionTask[] = [];
    for (const supKey of supersededSet) {
      const supTask = byUpperKey.get(supKey);
      if (!supTask) {
        throw new Error(`replacesFailedTaskKey '${supKey}' not found in session tasks.`);
      }
      supersededTasks.push(supTask);
      for (const up of supTask.dependsOn) {
        const upKey = up.trim().toUpperCase();
        if (upKey && !supersededSet.has(upKey)) {
          effectiveAfter.add(upKey);
        }
      }
      for (const item of nonProposals) {
        if (item.id === supTask.id || !item.key) continue;
        if (item.dependsOn.some((d) => d.trim().toUpperCase() === supKey)) {
          effectiveBefore.add(item.key.toUpperCase());
        }
      }
    }

    const inheritedAttempts = supersededTasks.reduce(
      (max, supTask) => Math.max(max, supTask.attempts),
      0,
    );
    if (supersededTasks.length > 0 && (session.status === 'paused' || inheritedAttempts >= MAX_TASK_ATTEMPTS)) {
      const lastSup = supersededTasks[supersededTasks.length - 1]!;
      const paused = this.pauseSessionOnRetryExhausted(session, {
        ...(lastSup.key ? { taskKey: lastSup.key } : {}),
        taskTitle: lastSup.title,
        ...(lastSup.roleId ? { roleId: lastSup.roleId } : {}),
        attempts: Math.max(inheritedAttempts, MAX_TASK_ATTEMPTS),
        maxAttempts: MAX_TASK_ATTEMPTS,
        error: lastSup.error || this.getLatestPauseReason(session.id) || '已达最大重试次数',
      });
      throw new TaskRetryExhaustedError({
        sessionCode: session.code,
        ...(lastSup.key ? { taskKey: lastSup.key } : {}),
        ...(lastSup.roleId ? { roleId: lastSup.roleId } : {}),
        attempts: Math.max(inheritedAttempts, MAX_TASK_ATTEMPTS),
        maxAttempts: MAX_TASK_ATTEMPTS,
        sessionPaused: true,
        pauseReason: paused.pauseReason,
        ...(lastSup.error ? { lastError: lastSup.error } : {}),
      });
    }

    const dagPlan = computeInsertTaskDependencyUpdates({
      existing: nonProposals,
      newKey: key,
      ...(effectiveAfter.size > 0 ? { afterTaskKeys: [...effectiveAfter] } : {}),
      ...(effectiveBefore.size > 0 ? { beforeTaskKeys: [...effectiveBefore] } : {}),
    });
    const activeStepId = input.stepId?.trim() || getActiveWorkflowStep(session.workflowSteps)?.id;

    const created = this.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: session.id,
      key,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      position: existing.length,
      ...(activeStepId ? { stepId: activeStepId } : {}),
      origin: input.origin ?? 'dynamic',
      taskKind: input.taskKind ?? 'task',
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      title: input.title.trim(),
      objective: (input.objective ?? input.title).trim(),
      acceptance: (input.acceptance ?? '').trim(),
      dependsOn: dagPlan.dependsOn,
      ...(input.roleId ? { roleId: input.roleId } : {}),
      ...(input.binding ? { binding: input.binding } : {}),
      ...(input.reuseWorkerFromTaskKey?.trim()
        ? { reuseWorkerFromTaskKey: input.reuseWorkerFromTaskKey.trim() }
        : {}),
      ...(input.note ? { note: input.note.trim() } : {}),
      ...(inheritedAttempts > 0 ? { attempts: inheritedAttempts } : {}),
      status: 'pending',
    });

    const rewiredById = new Map<string, SessionTask>();
    const nowIso = new Date().toISOString();
    for (const supTask of supersededTasks) {
      const updatedSup = this.store.updateSessionTask(supTask.id, {
        status: 'skipped',
        note: `Superseded by ${key}`,
        finishedAt: nowIso,
      });
      rewiredById.set(updatedSup.id, updatedSup);
    }

    for (const upd of dagPlan.downstreamUpdates) {
      const cleanedDeps = upd.nextDependsOn.filter((d) => !supersededSet.has(d.toUpperCase()));
      const updatedDownstream = this.store.updateSessionTask(upd.taskId, {
        dependsOn: [...new Set(cleanedDeps)],
      });
      rewiredById.set(updatedDownstream.id, updatedDownstream);
    }

    this.emitTasksChanged('work_session', session.id);
    return { task: created, rewiredTasks: [...rewiredById.values()] };
  }

  /**
   * Dynamically replans all remaining unfinished tasks in a WorkSession while preserving
   * every completed (`done`), currently running (`in_progress`), or pending-approval task.
   * New tasks may reference preserved task keys in `dependsOn`; full DAG validity is checked
   * before mutating SQLite.
   */
  replanRemainingTasks(
    sessionRef: string,
    nextTasks: readonly ExecutableSessionTaskInput[],
    options?: { readonly keepFailed?: boolean },
  ): ReplanRemainingTasksResult {
    const session = this.workSessions.getWorkSession(sessionRef);
    const existing = this.store.listSessionTasks('work_session', session.id);

    const isPreserved = (t: SessionTask): boolean => {
      if (isPendingWorkerProposal(t)) return true;
      if (t.status === 'done' || t.status === 'in_progress' || t.status === 'waiting_approval') {
        return true;
      }
      if (options?.keepFailed && t.status === 'failed') return true;
      return false;
    };

    const preserved = existing.filter(isPreserved);
    const toRemove = existing.filter((t) => !isPreserved(t));
    const discardedFailed = toRemove.filter((t) => t.status === 'failed' || t.attempts > 0);
    const maxDiscardedAttempts = discardedFailed.reduce((max, t) => Math.max(max, t.attempts), 0);
    if (
      discardedFailed.length > 0 &&
      (session.status === 'paused' || maxDiscardedAttempts >= MAX_TASK_ATTEMPTS)
    ) {
      const lastFailed = discardedFailed[discardedFailed.length - 1]!;
      const paused = this.pauseSessionOnRetryExhausted(session, {
        ...(lastFailed.key ? { taskKey: lastFailed.key } : {}),
        taskTitle: lastFailed.title,
        ...(lastFailed.roleId ? { roleId: lastFailed.roleId } : {}),
        attempts: Math.max(maxDiscardedAttempts, MAX_TASK_ATTEMPTS),
        maxAttempts: MAX_TASK_ATTEMPTS,
        error: lastFailed.error || this.getLatestPauseReason(session.id) || '已达最大重试次数',
      });
      throw new TaskRetryExhaustedError({
        sessionCode: session.code,
        ...(lastFailed.key ? { taskKey: lastFailed.key } : {}),
        ...(lastFailed.roleId ? { roleId: lastFailed.roleId } : {}),
        attempts: Math.max(maxDiscardedAttempts, MAX_TASK_ATTEMPTS),
        maxAttempts: MAX_TASK_ATTEMPTS,
        sessionPaused: true,
        pauseReason: paused.pauseReason,
        ...(lastFailed.error ? { lastError: lastFailed.error } : {}),
      });
    }
    const preservedKeyed = preserved.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
    const usedKeys = new Set(preservedKeyed.map((t) => t.key!.toUpperCase()));

    let autoNum = 1;
    for (const item of preserved) {
      const m = /^T(\d+)$/iu.exec(item.key ?? '');
      if (m?.[1]) {
        const n = Number.parseInt(m[1], 10);
        if (!Number.isNaN(n) && n >= autoNum) autoNum = n + 1;
      }
    }

    const activeStepId = getActiveWorkflowStep(session.workflowSteps)?.id;
    const normalizedNew = nextTasks.map((item) => {
      const title = item.title.trim();
      if (!title) throw new Error('Every replanned task requires a non-empty title.');
      let key = item.key?.trim().toUpperCase();
      if (!key) {
        while (usedKeys.has(`T${autoNum}`)) autoNum += 1;
        key = `T${autoNum++}`;
      } else if (usedKeys.has(key)) {
        throw new Error(`Replanned task key '${key}' collides with a preserved or duplicate task key.`);
      }
      usedKeys.add(key);
      const dependsOn = (item.dependsOn ?? [])
        .map((d) => d.trim().toUpperCase())
        .filter(Boolean);
      return {
        ...item,
        key,
        title,
        objective: (item.objective ?? title).trim(),
        acceptance: (item.acceptance ?? '').trim(),
        dependsOn,
      };
    });

    const combinedDag = [
      ...preservedKeyed.map((t) => ({
        key: t.key!.toUpperCase(),
        dependsOn: t.dependsOn.map((d) => d.toUpperCase()),
      })),
      ...normalizedNew.map((n) => ({ key: n.key, dependsOn: n.dependsOn })),
    ];
    const check = validateSessionTaskDag(combinedDag);
    if (!check.valid) {
      throw new Error(`Invalid task DAG after replan: ${check.errors.join('; ')}`);
    }

    const removedKeys: string[] = [];
    for (const item of toRemove) {
      if (item.key) removedKeys.push(item.key);
      this.store.deleteSessionTask(item.id);
    }

    const basePos =
      preserved.reduce((max, t) => Math.max(max, t.position), -1) + 1;
    const newKeySet = new Set(normalizedNew.map((n) => n.key));
    const createdTasks: SessionTask[] = [];
    normalizedNew.forEach((item, idx) => {
      const isEntryReplanned =
        maxDiscardedAttempts > 0 && !item.dependsOn.some((dep) => newKeySet.has(dep));
      createdTasks.push(
        this.store.createSessionTask({
          scopeType: 'work_session',
          scopeId: session.id,
          key: item.key,
          position: basePos + idx,
          ...(item.stepId?.trim() || activeStepId
            ? { stepId: item.stepId?.trim() || activeStepId! }
            : {}),
          origin: item.origin ?? 'dynamic',
          taskKind: item.taskKind ?? 'task',
          ...(item.priority !== undefined ? { priority: item.priority } : {}),
          title: item.title,
          objective: item.objective,
          acceptance: item.acceptance,
          dependsOn: item.dependsOn,
          ...(item.roleId ? { roleId: item.roleId } : {}),
          ...(item.binding ? { binding: item.binding } : {}),
          ...(item.reuseWorkerFromTaskKey?.trim()
            ? { reuseWorkerFromTaskKey: item.reuseWorkerFromTaskKey.trim() }
            : {}),
          ...(item.note ? { note: item.note.trim() } : {}),
          ...(isEntryReplanned ? { attempts: maxDiscardedAttempts } : {}),
          status: 'pending',
        }),
      );
    });

    this.emitTasksChanged('work_session', session.id);
    return {
      keptKeys: preservedKeyed.map((t) => t.key!),
      removedKeys,
      createdTasks,
      tree: this.getTree('work_session', session.id),
    };
  }

  splitDynamicTask(
    sessionRef: string,
    targetTaskRef: string,
    subTasks: readonly SplitDynamicSubTaskInput[],
    options?: { readonly chain?: boolean },
  ): {
    readonly originalTask: SessionTask;
    readonly subTasks: readonly SessionTask[];
    readonly rewiredTasks: readonly SessionTask[];
  } {
    const session = this.workSessions.getWorkSession(sessionRef);
    const existing = this.store.listSessionTasks('work_session', session.id);
    const target = this.resolveScopedTask('work_session', session.id, targetTaskRef);
    if (!target) {
      throw new Error(`Task '${targetTaskRef}' not found in session '${session.code}'.`);
    }
    if (!target.key) {
      throw new Error(`Task '${targetTaskRef}' must have a key before splitting.`);
    }
    if (
      target.attempts >= MAX_TASK_ATTEMPTS ||
      (target.status === 'failed' && session.status === 'paused')
    ) {
      const paused = this.pauseSessionOnRetryExhausted(session, {
        taskKey: target.key,
        taskTitle: target.title,
        ...(target.roleId ? { roleId: target.roleId } : {}),
        attempts: Math.max(target.attempts, MAX_TASK_ATTEMPTS),
        maxAttempts: MAX_TASK_ATTEMPTS,
        error: target.error || this.getLatestPauseReason(session.id) || '已达最大重试次数',
      });
      throw new TaskRetryExhaustedError({
        sessionCode: session.code,
        taskKey: target.key,
        ...(target.roleId ? { roleId: target.roleId } : {}),
        attempts: Math.max(target.attempts, MAX_TASK_ATTEMPTS),
        maxAttempts: MAX_TASK_ATTEMPTS,
        sessionPaused: true,
        pauseReason: paused.pauseReason,
        ...(target.error ? { lastError: target.error } : {}),
      });
    }

    const usedKeys = new Set(existing.map((t) => t.key?.toUpperCase()).filter(Boolean) as string[]);
    const normalizedSubs = subTasks.map((sub, idx) => {
      let key = sub.key?.trim().toUpperCase();
      if (!key) {
        let suffixCode = 65 + idx; // A, B, C...
        let candidate = `${target.key!.toUpperCase()}${String.fromCharCode(suffixCode)}`;
        while (usedKeys.has(candidate)) {
          suffixCode += 1;
          candidate = `${target.key!.toUpperCase()}${suffixCode - 64}`;
        }
        key = candidate;
      }
      usedKeys.add(key);
      return { ...sub, key };
    });

    const dagPlan = computeSplitTaskDependencyUpdates({
      existing: existing.filter((t) => t.taskKind !== 'proposal'),
      targetTask: target,
      subTasks: normalizedSubs.map((s) => ({
        key: s.key,
        ...(s.dependsOn ? { dependsOn: s.dependsOn } : {}),
      })),
      ...(options?.chain !== undefined ? { chain: options.chain } : {}),
    });

    const now = new Date().toISOString();
    const originalUpdated = this.store.updateSessionTask(target.id, {
      status: 'skipped',
      note: `Split into: ${normalizedSubs.map((s) => s.key).join(', ')}`,
      finishedAt: now,
    });

    const createdSubs: SessionTask[] = [];
    normalizedSubs.forEach((sub, idx) => {
      const planEntry = dagPlan.subTasks[idx]!;
      createdSubs.push(
        this.store.createSessionTask({
          scopeType: 'work_session',
          scopeId: session.id,
          key: sub.key,
          parentId: target.id,
          position: idx,
          ...(sub.stepId?.trim() || target.stepId
            ? { stepId: sub.stepId?.trim() || target.stepId! }
            : {}),
          origin: 'dynamic',
          taskKind: 'subtask',
          ...(sub.priority !== undefined
            ? { priority: sub.priority }
            : target.priority
              ? { priority: target.priority }
              : {}),
          title: sub.title.trim(),
          objective: (sub.objective ?? sub.title).trim(),
          acceptance: (sub.acceptance ?? target.acceptance ?? '').trim(),
          dependsOn: planEntry.dependsOn,
          ...(sub.roleId ?? target.roleId ? { roleId: (sub.roleId ?? target.roleId)! } : {}),
          ...(sub.binding ?? target.binding ? { binding: (sub.binding ?? target.binding)! } : {}),
          ...(sub.reuseWorkerFromTaskKey?.trim()
            ? { reuseWorkerFromTaskKey: sub.reuseWorkerFromTaskKey.trim() }
            : {}),
          ...(sub.note ? { note: sub.note.trim() } : {}),
          status: 'pending',
        }),
      );
    });

    const rewiredTasks: SessionTask[] = [];
    for (const upd of dagPlan.downstreamUpdates) {
      rewiredTasks.push(
        this.store.updateSessionTask(upd.taskId, { dependsOn: upd.nextDependsOn }),
      );
    }

    this.emitTasksChanged('work_session', session.id);
    return {
      originalTask: originalUpdated,
      subTasks: createdSubs,
      rewiredTasks,
    };
  }

  skipTask(
    sessionRef: string,
    taskRef: string,
    reason?: string,
    options?: { readonly cascade?: boolean },
  ): { readonly task: SessionTask; readonly cascadedKeys: readonly string[] } {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const now = new Date().toISOString();
    const skipped = this.store.updateSessionTask(task.id, {
      status: 'skipped',
      note: reason?.trim() || task.note || 'Skipped dynamically',
      finishedAt: now,
    });

    const cascadedKeys: string[] = [];
    if (options?.cascade && skipped.key) {
      const all = this.store.listSessionTasks('work_session', session.id);
      const skippedKeys = new Set<string>([skipped.key.toUpperCase()]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const item of all) {
          if (
            !item.key ||
            skippedKeys.has(item.key.toUpperCase()) ||
            item.status === 'done' ||
            item.status === 'skipped'
          ) {
            continue;
          }
          if (item.dependsOn.some((d) => skippedKeys.has(d.toUpperCase()))) {
            this.store.updateSessionTask(item.id, {
              status: 'skipped',
              note: `Cascaded skip from ${skipped.key}`,
              finishedAt: now,
            });
            skippedKeys.add(item.key.toUpperCase());
            cascadedKeys.push(item.key);
            changed = true;
          }
        }
      }
    } else if (skipped.key && skipped.dependsOn.length > 0) {
      // Preserve transitive upstream prerequisites when splicing out a skipped middle node
      const skippedUpper = skipped.key.toUpperCase();
      const all = this.store.listSessionTasks('work_session', session.id);
      for (const item of all) {
        if (item.id === skipped.id || !item.key) continue;
        const upperDeps = item.dependsOn.map((d) => d.trim().toUpperCase());
        if (!upperDeps.includes(skippedUpper)) continue;
        const nextDeps = [
          ...new Set(
            upperDeps.flatMap((d) =>
              d === skippedUpper ? skipped.dependsOn.map((u) => u.trim().toUpperCase()) : [d],
            ),
          ),
        ].filter((d) => d && d !== item.key!.toUpperCase());
        this.store.updateSessionTask(item.id, { dependsOn: nextDeps });
      }
    }

    this.emitTasksChanged('work_session', session.id);
    return { task: skipped, cascadedKeys };
  }

  proposeDynamicTask(
    sessionRef: string,
    input: {
      readonly title: string;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly rationale?: string;
      readonly roleId?: SpecialistRoleId;
      readonly priority?: number;
      readonly proposedByTaskRef?: string;
    },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const title = input.title.trim();
    if (!title) throw new Error('Proposed task requires a non-empty title.');
    const existing = this.store.listSessionTasks('work_session', session.id);
    const proposer = input.proposedByTaskRef
      ? this.resolveScopedTask('work_session', session.id, input.proposedByTaskRef)
      : undefined;
    const proposerKey = proposer?.key ?? proposer?.id ?? input.proposedByTaskRef;

    if (proposerKey) {
      const pendingByWorker = existing.filter(
        (t) => isPendingWorkerProposal(t) && t.proposedByTaskId === proposerKey,
      );
      if (pendingByWorker.length >= MAX_PENDING_PROPOSALS_PER_WORKER) {
        throw new Error(
          `Worker '${proposerKey}' reached the limit of ${MAX_PENDING_PROPOSALS_PER_WORKER} pending task proposals. Wait for the WorkSession Sage to review existing proposals.`,
        );
      }
    }

    const stepId = proposer?.stepId ?? getActiveWorkflowStep(session.workflowSteps)?.id;
    const created = this.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: session.id,
      ...(proposer ? { parentId: proposer.id } : {}),
      ...(stepId ? { stepId } : {}),
      origin: 'worker_proposed',
      taskKind: 'proposal',
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(proposerKey ? { proposedByTaskId: proposerKey } : {}),
      title,
      objective: (input.objective ?? title).trim(),
      acceptance: (input.acceptance ?? '').trim(),
      ...(input.roleId ? { roleId: input.roleId } : {}),
      status: 'waiting_approval',
      ...(input.rationale?.trim() ? { note: input.rationale.trim() } : {}),
    });
    this.emitTasksChanged('work_session', session.id);
    return created;
  }

  adoptTaskProposal(
    sessionRef: string,
    proposalRef: string,
    decision: {
      readonly action: 'adopt' | 'reject';
      readonly key?: string;
      readonly afterTaskKeys?: readonly string[];
      readonly beforeTaskKeys?: readonly string[];
      readonly roleId?: SpecialistRoleId;
      readonly priority?: number;
      readonly note?: string;
    },
  ): { readonly task: SessionTask; readonly rewiredTasks: readonly SessionTask[] } {
    const session = this.workSessions.getWorkSession(sessionRef);
    const proposal = this.resolveScopedTask('work_session', session.id, proposalRef);
    if (!proposal) {
      throw new Error(`Proposal '${proposalRef}' not found in session '${session.code}'.`);
    }
    if (proposal.taskKind !== 'proposal' && proposal.status !== 'waiting_approval') {
      throw new Error(
        `Task '${proposalRef}' is not a pending proposal (kind=${proposal.taskKind ?? 'task'}, status=${proposal.status}).`,
      );
    }

    if (decision.action === 'reject') {
      const rejected = this.store.updateSessionTask(proposal.id, {
        status: 'cancelled',
        note: decision.note?.trim() || 'Rejected by WorkSession Sage',
        finishedAt: new Date().toISOString(),
      });
      this.emitTasksChanged('work_session', session.id);
      return { task: rejected, rewiredTasks: [] };
    }

    const existing = this.store.listSessionTasks('work_session', session.id);
    const key = (decision.key?.trim() || this.allocateNextTaskKey(existing)).toUpperCase();
    const dagPlan = computeInsertTaskDependencyUpdates({
      existing: existing.filter((t) => t.id !== proposal.id && t.taskKind !== 'proposal'),
      newKey: key,
      ...(decision.afterTaskKeys ? { afterTaskKeys: decision.afterTaskKeys } : {}),
      ...(decision.beforeTaskKeys ? { beforeTaskKeys: decision.beforeTaskKeys } : {}),
    });

    const adopted = this.store.updateSessionTask(proposal.id, {
      key,
      taskKind: 'task',
      status: 'pending',
      dependsOn: dagPlan.dependsOn,
      ...(decision.roleId !== undefined ? { roleId: decision.roleId } : {}),
      ...(decision.priority !== undefined ? { priority: decision.priority } : {}),
      ...(decision.note?.trim() ? { note: decision.note.trim() } : {}),
    });

    const rewiredTasks: SessionTask[] = [];
    for (const upd of dagPlan.downstreamUpdates) {
      rewiredTasks.push(
        this.store.updateSessionTask(upd.taskId, { dependsOn: upd.nextDependsOn }),
      );
    }
    this.emitTasksChanged('work_session', session.id);
    return { task: adopted, rewiredTasks };
  }

  addExecutableTask(sessionRef: string, input: ExecutableSessionTaskInput): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const existing = this.store.listSessionTasks('work_session', session.id);
    const byId = new Map(existing.map((t) => [t.id, t]));
    const key = (input.key?.trim() || this.allocateNextTaskKey(existing)).toUpperCase();
    const dependsOn = (input.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean);

    let resolvedParentId: string | undefined;
    if (input.parentId?.trim()) {
      const parent = this.resolveScopedTask('work_session', session.id, input.parentId.trim());
      if (!parent) {
        throw new Error(
          `Parent task '${input.parentId.trim()}' not found in session '${session.code}'.`,
        );
      }
      let cursor: SessionTask | undefined = parent;
      let depth = 1;
      while (cursor?.parentId) {
        cursor = byId.get(cursor.parentId);
        depth += 1;
        if (depth > MAX_TASK_DEPTH) {
          throw new Error(`Task tree exceeds maximum nesting depth of ${MAX_TASK_DEPTH}.`);
        }
      }
      resolvedParentId = parent.id;
    }

    const candidate = [
      ...existing
        .filter((t) => Boolean(t.key) && t.taskKind !== 'proposal')
        .map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      { key, dependsOn },
    ];
    const check = validateSessionTaskDag(candidate);
    if (!check.valid) {
      throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
    }

    const activeStepId = input.stepId?.trim() || getActiveWorkflowStep(session.workflowSteps)?.id;
    const created = this.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: session.id,
      key,
      ...(resolvedParentId ? { parentId: resolvedParentId } : {}),
      position: existing.length,
      ...(activeStepId ? { stepId: activeStepId } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      taskKind: input.taskKind ?? (resolvedParentId ? 'subtask' : 'task'),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      title: input.title.trim(),
      objective: (input.objective ?? input.title).trim(),
      acceptance: (input.acceptance ?? '').trim(),
      dependsOn,
      ...(input.roleId ? { roleId: input.roleId } : {}),
      ...(input.binding ? { binding: input.binding } : {}),
      ...(input.note ? { note: input.note.trim() } : {}),
      status: 'pending',
    });
    const ensured = this.ensureWorkerSession(session, created).task;
    this.emitTasksChanged('work_session', session.id);
    return ensured;
  }

  replaceExecutableTasks(
    sessionRef: string,
    inputs: readonly ExecutableSessionTaskInput[],
    options?: { readonly force?: boolean },
  ): SessionTask[] {
    const session = this.workSessions.getWorkSession(sessionRef);
    const existing = this.store.listSessionTasks('work_session', session.id);
    if (!options?.force && existing.some((t) => t.status === 'done')) {
      throw new Error(
        `Session '${session.code}' already has completed tasks. Pass force=true to replace them.`,
      );
    }
    const normalized = inputs.map((item, idx) => ({
      key: (item.key?.trim() || `T${idx + 1}`).toUpperCase(),
      title: item.title.trim(),
      objective: (item.objective ?? item.title).trim(),
      acceptance: (item.acceptance ?? '').trim(),
      dependsOn: (item.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean),
      ...(item.roleId ? { roleId: item.roleId } : {}),
      ...(item.binding ? { binding: item.binding } : {}),
      ...(item.note ? { note: item.note.trim() } : {}),
    }));
    const check = validateSessionTaskDag(
      normalized.map((n) => ({ key: n.key, dependsOn: n.dependsOn })),
    );
    if (!check.valid) {
      throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
    }

    this.store.deleteSessionTasksForScope('work_session', session.id);
    const created: SessionTask[] = [];
    normalized.forEach((item, idx) => {
      created.push(
        this.store.createSessionTask({
          scopeType: 'work_session',
          scopeId: session.id,
          key: item.key,
          position: idx,
          title: item.title,
          objective: item.objective,
          acceptance: item.acceptance,
          dependsOn: item.dependsOn,
          ...(item.roleId ? { roleId: item.roleId } : {}),
          ...(item.binding ? { binding: item.binding } : {}),
          ...(item.note ? { note: item.note } : {}),
          status: 'pending',
        }),
      );
    });
    this.emitTasksChanged('work_session', session.id);
    return created;
  }

  async splitSessionWithAgent(
    sessionRef: string,
    options?: {
      readonly overrideBinding?: AgentBinding;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
    },
  ): Promise<{ readonly tasks: readonly SessionTask[]; readonly warnings: readonly string[] }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const plan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const sourceDoc = plan ? plan.markdown : session.goal;

    const prompt = [
      `Decompose session ${session.code} (${session.title}) into 2 to 6 concrete, executable tasks forming a DAG.`,
      'Return ONLY a valid JSON array inside a ```json code block, where each item has:',
      '- "key": short unique id like "T1", "T2", "T3"',
      '- "title": short imperative title',
      '- "objective": detailed executable instruction for the assigned worker agent',
      '- "acceptance": concrete checkable completion criteria',
      '- "dependsOn": array of upstream task keys (e.g. [] or ["T1"])',
      '- "recommendedRole": specialist role ("explorer" | "oracle" | "reviewer" | "designer" | "fixer" | "helper")',
      '',
      plan ? `Plan v${plan.version}:` : 'Goal:',
      sourceDoc,
    ].join('\n');

    const wsMcp = await this.defaultWorkSessionMcpBridgeProvider?.(session);
    const recovered = await runChatWithPermissionRecovery(
      (opts) => this.chat.sendMessage(opts),
      {
        sessionId: session.transcriptSessionId,
        workSessionId: session.id,
        sessionCode: session.code,
        input: prompt,
        ...(options?.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        permissionMode: 'readonly',
        disableOutputMode: true,
        ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onEvent ? { onEvent: options.onEvent } : {}),
        ...(wsMcp?.mcpServers ? { mcpServers: wsMcp.mcpServers } : {}),
        ...(wsMcp?.extraEnvOverrides ? { extraEnvOverrides: wsMcp.extraEnvOverrides } : {}),
      },
      { ...(options?.signal ? { signal: options.signal } : {}) },
    );
    if (recovered.emptyOrInterrupted) {
      throw new Error(recovered.failureReason ?? recovered.emptyOrInterrupted.reason);
    }
    const res = recovered.result;

    const rawJson = extractJsonArrayFromText(res.reply.content);
    const parsed = SplitPayloadSchema.parse(rawJson);

    const inputs: ExecutableSessionTaskInput[] = parsed.map((item) => {
      let roleId: SpecialistRoleId | undefined = normalizeSpecialistRoleId(item.recommendedRole);
      if (item.recommendedAgent) {
        const parsedRole = parseRoleAssignReference(item.recommendedAgent);
        if (parsedRole) {
          roleId = parsedRole;
        }
      }
      if (!roleId) {
        roleId = inferDefaultSpecialistRole({
          title: item.title,
          objective: item.objective,
        });
      }
      return {
        key: item.key,
        title: item.title,
        objective: item.objective,
        acceptance: item.acceptance,
        dependsOn: item.dependsOn,
        ...(roleId ? { roleId } : {}),
      };
    });

    const tasks = this.replaceExecutableTasks(session.id, inputs);
    return { tasks, warnings: res.warnings };
  }

  assignTaskWorker(
    sessionRef: string,
    taskRef: string,
    binding: AgentBinding | null,
    options?: { readonly roleId?: SpecialistRoleId | null },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    if (binding) {
      this.agents.resolveBinding({ domain, subtaskBinding: binding });
    }
    const updated = this.store.updateSessionTask(task.id, {
      binding,
      ...(options?.roleId !== undefined ? { roleId: options.roleId } : {}),
    });
    this.emitTasksChanged('work_session', session.id);
    return updated;
  }

  assignTaskRole(
    sessionRef: string,
    taskRef: string,
    roleId: SpecialistRoleId | null,
    options?: { readonly clearBinding?: boolean },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    if (roleId && this.roles) {
      this.roles.resolveRoleExecution(roleId, {
        domain,
        callerPermissionMode: session.permissionMode ?? 'ask',
      });
    }
    const updated = this.store.updateSessionTask(task.id, {
      roleId,
      ...(options?.clearBinding ? { binding: null } : {}),
    });
    this.emitTasksChanged('work_session', session.id);
    return updated;
  }

  private canReuseWorkerSession(
    candidate: SessionTask,
    session: WorkSession,
    effectiveRoleId?: SpecialistRoleId,
    binding?: AgentBinding,
    allTasks?: readonly SessionTask[],
  ): boolean {
    const sid = candidate.workerSessionId;
    if (!sid) return false;
    if (this.activeWorkerSessionIds.has(sid)) return false;
    if (
      allTasks?.some(
        (t) =>
          t.workerSessionId === sid &&
          (t.status === 'in_progress' || t.status === 'waiting_approval'),
      )
    ) {
      return false;
    }
    const sess = this.store.getSession(sid);
    if (!sess || sess.cwd !== session.cwd) return false;
    if (candidate.roleId !== effectiveRoleId) return false;
    if (sess.binding && binding && bindingFingerprint(sess.binding) !== bindingFingerprint(binding)) {
      return false;
    }
    const executedCount = this.stickyWorkerTaskHistory.get(sid)?.length ?? 1;
    if (executedCount >= MAX_STICKY_WORKER_TASKS) return false;
    return true;
  }

  private ensureWorkerSession(
    session: WorkSession,
    task: SessionTask,
    stickyOpts?: {
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly binding?: AgentBinding;
      readonly allTasks?: readonly SessionTask[];
      readonly stickyWorker?: boolean;
    },
  ): { readonly task: SessionTask; readonly reusedFromKeys: readonly string[] } {
    const existingSessionValid =
      Boolean(task.workerSessionId) && Boolean(this.store.getSession(task.workerSessionId!));

    if (!stickyOpts) {
      if (existingSessionValid) {
        return { task, reusedFromKeys: [] };
      }
    } else if (
      existingSessionValid &&
      task.attempts > 0 &&
      !this.activeWorkerSessionIds.has(task.workerSessionId!)
    ) {
      // Same-task retry NEVER force-rotates on auto-reuse threshold
      const history = this.stickyWorkerTaskHistory.get(task.workerSessionId!) ?? [];
      const selfKey = task.key ?? task.id;
      return { task, reusedFromKeys: history.filter((k) => k !== selfKey) };
    }

    if (stickyOpts) {
      const candidatesPool =
        stickyOpts.allTasks ?? this.store.listSessionTasks('work_session', session.id);
      let reusedCandidate: SessionTask | undefined;

      const explicitKey = task.reuseWorkerFromTaskKey?.trim();
      if (explicitKey) {
        const explicitKeyLower = explicitKey.toLowerCase();
        // Explicit reuseWorkerFromTaskKey NEVER force-rotates on auto-reuse threshold
        const explicit = candidatesPool.find(
          (t) =>
            t.id !== task.id &&
            (t.id === explicitKey ||
              (Boolean(t.key) && t.key!.trim().toLowerCase() === explicitKeyLower)),
        );
        if (
          explicit &&
          this.canReuseWorkerSession(
            explicit,
            session,
            stickyOpts.effectiveRoleId,
            stickyOpts.binding,
            candidatesPool,
          )
        ) {
          reusedCandidate = explicit;
        }
      }

      const autoStickyEnabled =
        stickyOpts.stickyWorker === true ||
        (session.worktree?.status === 'active' && stickyOpts.stickyWorker !== false);
      if (!reusedCandidate && autoStickyEnabled) {
        const doneCandidates = candidatesPool
          .filter(
            (t) =>
              t.status === 'done' &&
              t.id !== task.id &&
              this.canReuseWorkerSession(
                t,
                session,
                stickyOpts.effectiveRoleId,
                stickyOpts.binding,
                candidatesPool,
              ),
          )
          .sort((a, b) => {
            const aTs = a.finishedAt ? Date.parse(a.finishedAt) || 0 : 0;
            const bTs = b.finishedAt ? Date.parse(b.finishedAt) || 0 : 0;
            return bTs !== aTs ? bTs - aTs : b.position - a.position;
          });

        if (this.efficiencyFlags.contextAutoReuseThreshold) {
          const threshold = this.efficiencyFlags.contextAutoReuseThresholdTokens;
          const seenSids = new Set<string>();
          let skippedAnyOverThreshold = false;
          for (const candidate of doneCandidates) {
            const sid = candidate.workerSessionId;
            if (!sid || seenSids.has(sid)) continue;
            seenSids.add(sid);
            this.autoReuseStats.checked += 1;
            const trustedContextTokens = this.getLatestTrustedContextTokens(sid);
            if (trustedContextTokens === undefined) {
              // Missing or inferred-only contextTokens -> fall back to original reuse path
              this.autoReuseStats.fallbackMissingContextTokens += 1;
              reusedCandidate = candidate;
              break;
            }
            if (trustedContextTokens >= threshold) {
              this.autoReuseStats.skippedOverThreshold += 1;
              skippedAnyOverThreshold = true;
              continue;
            }
            reusedCandidate = candidate;
            break;
          }
          if (skippedAnyOverThreshold) {
            if (reusedCandidate) {
              this.autoReuseStats.reusedAlternateCandidate += 1;
            } else {
              this.autoReuseStats.rotatedToNewWorker += 1;
            }
          }
        } else {
          reusedCandidate = doneCandidates[0];
        }
      }

      if (reusedCandidate?.workerSessionId) {
        const sid = reusedCandidate.workerSessionId;
        const history = this.stickyWorkerTaskHistory.get(sid);
        const reusedFromKeys =
          history && history.length > 0
            ? [...history]
            : [reusedCandidate.key ?? reusedCandidate.id];
        const updated =
          task.workerSessionId === sid
            ? task
            : this.store.updateSessionTask(task.id, { workerSessionId: sid });
        return { task: updated, reusedFromKeys };
      }

      if (existingSessionValid && !this.activeWorkerSessionIds.has(task.workerSessionId!)) {
        return { task, reusedFromKeys: [] };
      }
    }

    const resolvedBinding = stickyOpts?.binding ?? task.binding;
    const label = task.key
      ? `[${session.code}:${task.key}] ${task.title}`
      : `[${session.code}] ${task.title}`;
    const workerSession = this.store.createSession({
      domainId: session.domainId,
      kind: 'task_worker',
      workSessionId: session.id,
      sessionTaskId: task.id,
      title: label,
      ...(resolvedBinding ? { binding: resolvedBinding } : {}),
      cwd: session.cwd,
    });
    const updated = this.store.updateSessionTask(task.id, { workerSessionId: workerSession.id });
    return { task: updated, reusedFromKeys: [] };
  }

  private buildWorkerBrief(
    session: WorkSession,
    plan: SessionPlan | undefined,
    task: SessionTask,
    allTasks: readonly SessionTask[],
    reusedFromKeys: readonly string[] = [],
  ): string {
    const byKey = new Map(allTasks.filter((t) => t.key).map((t) => [t.key!, t]));
    const lines: string[] = [
      `# Task Execution Brief: ${session.code}${task.key ? ` · ${task.key}` : ''} — ${task.title}`,
      `Working Directory: ${session.cwd}`,
      ...(session.worktree?.status === 'active'
        ? [
            `Isolated Git Worktree: ${session.worktree.worktreePath} (branch: ${session.worktree.branch}, base: ${session.worktree.baseBranch})`,
          ]
        : []),
      ...(reusedFromKeys.length > 0
        ? [
            '',
            '## Sticky Worker Continuation',
            `- Reusing warm worker context from prior task(s) in the same worktree: ${reusedFromKeys.join(', ')}.`,
            '- Skip redundant repository rediscovery unless files changed; focus directly on this task Objective and Acceptance Criteria below.',
          ]
        : []),
      '',
      '## Objective',
      task.objective || task.title,
    ];
    if (task.acceptance) {
      lines.push('', '## Acceptance Criteria', task.acceptance);
    }
    if (task.note?.trim()) {
      lines.push('', '## Orchestrator Guidance', task.note.trim());
    }
    const originalGoal = session.goal?.trim();
    if (originalGoal) {
      lines.push(
        '',
        '## User Original Request (Verbatim)',
        clipHeadTail(originalGoal, WORKER_BRIEF_GOAL_MAX_CHARS),
      );
    }
    const latestCheckpoint = this.store.getLatestSessionCheckpoint(session.id);
    if (this.efficiencyFlags.contextAutoReuseThreshold) {
      const supplementalSections: string[] = [];
      const seenNormalized = new Set<string>();
      const pushUnique = (target: string[], rawLine: string): void => {
        const norm = rawLine.replace(/\s+/gu, ' ').trim().toLowerCase();
        if (!norm || seenNormalized.has(norm)) return;
        seenNormalized.add(norm);
        target.push(rawLine);
      };

      if (latestCheckpoint) {
        const constraintLines: string[] = [];
        if (latestCheckpoint.confirmedIntent?.trim()) {
          pushUnique(
            constraintLines,
            `- Confirmed Intent: ${clipHeadTail(latestCheckpoint.confirmedIntent.trim(), 320)}`,
          );
        }
        if (latestCheckpoint.criterion?.trim()) {
          pushUnique(
            constraintLines,
            `- Acceptance Criterion: ${clipHeadTail(latestCheckpoint.criterion.trim(), 320)}`,
          );
        }
        const uniqueDecisions: string[] = [];
        for (const decision of latestCheckpoint.decisions.map((d) => d.trim()).filter(Boolean).slice(-10)) {
          pushUnique(uniqueDecisions, `  - ${clipHeadTail(decision, 200)}`);
        }
        if (uniqueDecisions.length > 0) {
          constraintLines.push('- Confirmed Decisions:', ...uniqueDecisions);
        }
        const uniqueBlockers: string[] = [];
        for (const blocker of latestCheckpoint.blockers.map((b) => b.trim()).filter(Boolean).slice(-6)) {
          pushUnique(uniqueBlockers, `  - ${clipHeadTail(blocker, 200)}`);
        }
        if (uniqueBlockers.length > 0) {
          constraintLines.push('- Known Blockers / Constraints:', ...uniqueBlockers);
        }
        if (constraintLines.length > 0) {
          supplementalSections.push(
            ['## Confirmed Constraints & Decisions', ...constraintLines].join('\n'),
          );
        }
      }

      if (task.dependsOn.length > 0) {
        const upstreamLines: string[] = [];
        const seenDeps = new Set<string>();
        for (const depKey of task.dependsOn) {
          if (seenDeps.has(depKey)) continue;
          seenDeps.add(depKey);
          const up = byKey.get(depKey);
          if (!up) continue;
          const uniqueArtifacts = sanitizeArtifacts(up.artifacts);
          const conciseSummary = up.summary?.trim() ? clipHeadTail(up.summary.trim(), 280) : '';
          pushUnique(
            upstreamLines,
            `- [${up.key}] ${up.title} (${up.status})${conciseSummary ? `: ${conciseSummary}` : ''}${uniqueArtifacts.length > 0 ? ` | artifacts: ${uniqueArtifacts.join(', ')}` : ''}`,
          );
        }
        if (upstreamLines.length > 0) {
          supplementalSections.push(['## Upstream Results', ...upstreamLines].join('\n'));
        }
      }

      if (supplementalSections.length > 0) {
        const combinedSupplemental = supplementalSections.join('\n\n');
        const cappedSupplemental =
          combinedSupplemental.length <= WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS
            ? combinedSupplemental
            : clipHeadTail(combinedSupplemental, WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS);
        lines.push('', cappedSupplemental);
      }
    } else {
      if (latestCheckpoint) {
        const constraintLines: string[] = [];
        if (latestCheckpoint.confirmedIntent?.trim()) {
          constraintLines.push(
            `- Confirmed Intent: ${clipHeadTail(latestCheckpoint.confirmedIntent.trim(), 400)}`,
          );
        }
        if (latestCheckpoint.criterion?.trim()) {
          constraintLines.push(
            `- Acceptance Criterion: ${clipHeadTail(latestCheckpoint.criterion.trim(), 400)}`,
          );
        }
        const decisions = latestCheckpoint.decisions.map((d) => d.trim()).filter(Boolean);
        if (decisions.length > 0) {
          constraintLines.push('- Confirmed Decisions:');
          for (const decision of decisions.slice(-10)) {
            constraintLines.push(`  - ${clipHeadTail(decision, 240)}`);
          }
        }
        const blockers = latestCheckpoint.blockers.map((b) => b.trim()).filter(Boolean);
        if (blockers.length > 0) {
          constraintLines.push('- Known Blockers / Constraints:');
          for (const blocker of blockers.slice(-6)) {
            constraintLines.push(`  - ${clipHeadTail(blocker, 240)}`);
          }
        }
        if (constraintLines.length > 0) {
          lines.push('', '## Confirmed Constraints & Decisions', ...constraintLines);
        }
      }
      if (task.dependsOn.length > 0) {
        const upstreamLines: string[] = [];
        for (const depKey of task.dependsOn) {
          const up = byKey.get(depKey);
          if (!up) continue;
          const cleanArtifacts = sanitizeArtifacts(up.artifacts);
          upstreamLines.push(
            `- [${up.key}] ${up.title} (${up.status})${up.summary ? `: ${up.summary}` : ''}${cleanArtifacts.length > 0 ? ` | artifacts: ${cleanArtifacts.join(', ')}` : ''}`,
          );
        }
        if (upstreamLines.length > 0) {
          lines.push('', '## Upstream Results', ...upstreamLines);
        }
      }
    }
    if (plan) {
      lines.push('', `## Session Plan (v${plan.version})`, plan.markdown.slice(0, 2000));
    }
    if (
      session.knowledgeRetrieval &&
      (session.knowledgeRetrieval.wrapupHits.length > 0 ||
        session.knowledgeRetrieval.kbHits.length > 0)
    ) {
      const maxWorkerBriefChars =
        this.knowledgeRetrieval?.getConfig().maxWorkerBriefChars ??
        DEFAULT_KNOWLEDGE_RETRIEVAL_CONFIG.maxWorkerBriefChars;
      if (maxWorkerBriefChars > 0) {
        const knowledgeBlock = formatKnowledgeRetrievalWorkerBriefBlock(
          session.knowledgeRetrieval,
          maxWorkerBriefChars,
        );
        if (knowledgeBlock) {
          lines.push(
            '',
            '## Relevant Knowledge & Prior Experience (Reference Only)',
            knowledgeBlock,
          );
        }
      }
    }
    if (this.efficiencyFlags.contextScopedReadHint) {
      lines.push(
        '',
        '## Scoped Reading Guidance',
        '- For known file paths, locate target symbols/lines first (`rg`/`grep`) and read bounded ranges (suggested initial read <= 8 KiB or 160 lines) rather than dumping entire large files by default.',
        '- Expand to wider or full-file reads whenever needed for full-file verification, independent review, unknown scope, or files you change.',
      );
    }
    lines.push(
      '',
      '## Dynamic Discovery & Scope Discipline',
      '- Stay strictly focused on your assigned objective and acceptance criteria.',
      '- If you uncover out-of-scope bugs, missing prerequisites, or extra callers requiring separate work, call `task_propose` (if available) to propose a follow-up task for the parent WorkSession Sage to review instead of silently expanding scope.',
      '',
      '## Output Format',
      'End your response with:',
      '## Summary',
      '(Concise summary of changes and verification results)',
      '## Artifacts',
      '- path/to/changed-file',
    );
    return lines.join('\n');
  }

  async runTask(
    sessionRef: string,
    taskRef: string,
    options: {
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly stickyWorker?: boolean;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
      readonly enforceRetryLimit?: boolean;
      readonly maxRetries?: number;
      /** Keep worker ACP connection open for caller-managed sticky reuse (default false: close in finally). */
      readonly retainWorkerSession?: boolean;
    } = {},
  ): Promise<{
    readonly task: SessionTask;
    readonly warnings: readonly string[];
    readonly preflightWarnings?: readonly string[];
    readonly prematureProgressWarning?: string;
    readonly rawOutput?: string;
    readonly effectiveRoleId?: SpecialistRoleId;
    readonly agentRef: string;
    readonly bindingLabel: string;
  }> {
    let session = this.workSessions.getWorkSession(sessionRef);
    if (this.worktrees && !session.worktree) {
      const wtRes = await this.worktrees
        .ensureSessionWorktree(session.id)
        .catch(() => undefined);
      if (wtRes?.session) session = wtRes.session;
    }
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const found = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!found) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);

    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const plan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options.permissionMode,
    );

    const effectiveRoleId: SpecialistRoleId | undefined =
      found.roleId ??
      (!found.binding
        ? inferDefaultSpecialistRole({
            title: found.title,
            objective: found.objective,
            ...(found.taskKind ? { taskKind: found.taskKind } : {}),
            ...(found.stepId ? { stepId: found.stepId } : {}),
          })
        : undefined);

    const roleResolution =
      effectiveRoleId && this.roles
        ? this.roles.resolveRoleExecution(effectiveRoleId, {
            domain,
            callerPermissionMode: effectivePermissionMode,
            ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
            ...(found.binding ? { overrideBinding: found.binding } : {}),
          })
        : undefined;

    const resolved =
      roleResolution ??
      this.agents.resolveBinding({
        domain,
        ...(found.binding ? { subtaskBinding: found.binding } : {}),
        permissionModeOverride: effectivePermissionMode,
      });
    const bindingLabel = formatBinding(resolved.binding);
    const maxRetries = Math.max(0, options.maxRetries ?? MAX_TASK_RETRIES);
    const maxAttempts = 1 + maxRetries;

    if (options.enforceRetryLimit) {
      if (session.status === 'paused') {
        const pauseReason =
          this.getLatestPauseReason(session.id) ||
          `会话 ${session.code} 已暂停，请等待用户处理问题并执行 $resume 后再继续。`;
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(found.key ? { taskKey: found.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          attempts: found.attempts,
          maxAttempts,
          sessionPaused: true,
          pauseReason,
          ...(found.error ? { lastError: found.error } : {}),
        });
      }
      if (found.attempts >= maxAttempts) {
        const paused = this.pauseSessionOnRetryExhausted(session, {
          ...(found.key ? { taskKey: found.key } : {}),
          taskTitle: found.title,
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          attempts: found.attempts,
          maxAttempts,
          error: found.error || '已达最大重试次数',
        });
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(found.key ? { taskKey: found.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          attempts: found.attempts,
          maxAttempts,
          sessionPaused: true,
          pauseReason: paused.pauseReason,
          ...(found.error ? { lastError: found.error } : {}),
        });
      }
    }

    const { task, reusedFromKeys } = this.ensureWorkerSession(session, found, {
      ...(effectiveRoleId ? { effectiveRoleId } : {}),
      binding: resolved.binding,
      allTasks,
      ...(options.stickyWorker !== undefined ? { stickyWorker: options.stickyWorker } : {}),
    });

    const startedAtMs = Date.now();
    const priorAttempts = task.attempts;
    const started = this.store.updateSessionTask(task.id, {
      status: 'in_progress',
      attempts: priorAttempts + 1,
      error: null,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: null,
      ...(!task.roleId && effectiveRoleId ? { roleId: effectiveRoleId } : {}),
    });
    const sid = started.workerSessionId!;
    this.activeWorkerSessionIds.add(sid);
    this.activeTaskByWorkerSession.set(sid, started.id);
    let emittedCancel = false;
    const emitTaskCancelled = (reason?: string): void => {
      if (emittedCancel) return;
      emittedCancel = true;
      const latestTask = this.store.getSessionTaskById(started.id) ?? started;
      this.emit({
        kind: 'task_cancelled',
        workSessionId: session.id,
        sessionCode: session.code,
        task: latestTask.workerSessionId ? latestTask : { ...latestTask, workerSessionId: sid },
        ...(effectiveRoleId ? { effectiveRoleId } : {}),
        ...(reason ? { reason } : {}),
      });
    };
    const onSignalAbort = (): void => {
      emitTaskCancelled('Task execution aborted by caller');
    };
    options.signal?.addEventListener('abort', onSignalAbort, { once: true });

    try {
      this.emit({
        kind: 'task_started',
        workSessionId: session.id,
        sessionCode: session.code,
        task: started,
        ...(effectiveRoleId ? { effectiveRoleId } : {}),
        agentRef: resolved.agentRef,
        ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
        startedAt: startedAtMs,
      });
      this.emitTasksChanged('work_session', session.id);
      options.callbacks?.onTaskStart?.(started, resolved.agentRef, resolved.binding.model);
      const brief = this.buildWorkerBrief(session, plan, started, allTasks, reusedFromKeys);
      const taskMcp = await this.defaultTaskMcpBridgeProvider?.(session, started);
      const effectiveOnAskPermission =
        this.defaultTaskAskPermissionProvider?.(session, started) ??
        options.callbacks?.onAskPermission;
      const workerOptions: SendMessageOptions = {
        sessionId: started.workerSessionId!,
        workSessionId: session.id,
        sessionTaskId: started.id,
        sessionCode: session.code,
        ...(started.key ? { taskKey: started.key } : {}),
        agentMode: 'task_worker',
        ...(this.turnDangerGrants ? { turnDangerGrants: this.turnDangerGrants } : {}),
        input: brief,
        overrideBinding: resolved.binding,
        disableOutputMode: true,
        ...(taskMcp?.mcpServers ? { mcpServers: taskMcp.mcpServers } : {}),
        ...(taskMcp?.extraEnvOverrides ? { extraEnvOverrides: taskMcp.extraEnvOverrides } : {}),
        ...(resolved.binding.permissionMode
          ? { permissionMode: resolved.binding.permissionMode }
          : {}),
        ...(roleResolution
          ? {
              reasoningEffort: roleResolution.effectiveReasoningEffort,
              systemPromptOverride: roleResolution.roleSystemPrompt,
            }
          : resolved.binding.reasoningEffort
            ? { reasoningEffort: resolved.binding.reasoningEffort }
            : options.reasoningEffort
              ? { reasoningEffort: options.reasoningEffort }
              : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        onEvent: async (ev) => {
          if (ev.type === 'permission.resolved') {
            this.pendingApprovalsByTaskId.delete(started.id);
            const cur = this.store.getSessionTaskById(started.id);
            if (cur && cur.status === 'waiting_approval') {
              this.store.updateSessionTask(started.id, { status: 'in_progress' });
              this.emitTasksChanged('work_session', session.id);
            }
          }
          this.emit({
            kind: 'task_event',
            workSessionId: session.id,
            sessionCode: session.code,
            task: started,
            event: ev,
          });
          await options.callbacks?.onTaskEvent?.(started, ev);
        },
        ...(effectiveOnAskPermission
          ? {
              onAskPermission: async (req, kind, meta?: InteractivePermissionPromptMeta) => {
                const nowMs = Date.now();
                const defaultTimeoutMs = this.bridge?.getApprovalWaitTimeoutMs?.();
                const expiresAtMs =
                  meta?.expiresAtMs ??
                  (meta?.timeoutMs !== undefined &&
                  Number.isFinite(meta.timeoutMs) &&
                  meta.timeoutMs > 0
                    ? nowMs + meta.timeoutMs
                    : defaultTimeoutMs !== undefined &&
                        Number.isFinite(defaultTimeoutMs) &&
                        defaultTimeoutMs > 0
                      ? nowMs + defaultTimeoutMs
                      : undefined);
                const payload = buildRedactedPermissionRequestedPayload(req);
                const danger = assessDangerousAction(req);
                const commandSummary =
                  payload.commandSummary ||
                  payload.title ||
                  redactPermissionSummary(req.toolName, 120);
                const reason = danger
                  ? `[${danger.category}] ${danger.reasonKey}`
                  : redactPermissionSummary(kind, 120);
                this.pendingApprovalsByTaskId.set(started.id, {
                  requestId: req.requestId,
                  toolName: req.toolName,
                  ...(commandSummary ? { commandSummary } : {}),
                  ...(reason ? { reason } : {}),
                  requestedAt: new Date(nowMs).toISOString(),
                  ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
                });
                this.store.updateSessionTask(started.id, { status: 'waiting_approval' });
                this.emitTasksChanged('work_session', session.id);
                try {
                  return await effectiveOnAskPermission(req, kind, meta);
                } finally {
                  this.pendingApprovalsByTaskId.delete(started.id);
                  const cur = this.store.getSessionTaskById(started.id);
                  if (cur && cur.status === 'waiting_approval') {
                    this.store.updateSessionTask(started.id, { status: 'in_progress' });
                    this.emitTasksChanged('work_session', session.id);
                  }
                }
              },
            }
          : {}),
      };

      const recovered = await runChatWithPermissionRecovery(
        (opts) => this.chat.sendMessage(opts),
        workerOptions,
        { ...(options.signal ? { signal: options.signal } : {}) },
      );
      const { result, emptyOrInterrupted } = recovered;

      if (options.signal?.aborted) {
        const cur = this.store.getSessionTaskById(started.id);
        if (cur) {
          this.store.updateSessionTask(started.id, {
            status: 'pending',
            attempts: priorAttempts,
            error: null,
            finishedAt: null,
          });
          this.emitTasksChanged('work_session', session.id);
        }
        emitTaskCancelled('Task execution aborted by caller');
        throw new Error('Task execution aborted by caller');
      }

      if (emptyOrInterrupted) {
        const reason = recovered.failureReason ?? emptyOrInterrupted.reason;
        const failed = this.store.updateSessionTask(started.id, {
          status: 'failed',
          error: reason,
          finishedAt: new Date().toISOString(),
        });
        this.emit({
          kind: 'task_failed',
          workSessionId: session.id,
          sessionCode: session.code,
          task: failed,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          error: reason,
        });
        this.emitTasksChanged('work_session', session.id);
        options.callbacks?.onTaskError?.(failed, reason);
        throw new Error(reason);
      }

      this.consecutiveFailuresBySession.set(session.id, 0);

      let finalOutput = result.reply.content;
      let finalStopReason = result.stopReason;
      const allWarnings: string[] = [...result.warnings];

      // L0 silent continuation: if output was truncated (max_tokens / unclosed code fence),
      // attempt at most 1 warm-cache continuation on the same workerSessionId.
      const initialTruncation = detectTruncatedOutput(finalOutput, finalStopReason);
      if (initialTruncation.truncated && !options.signal?.aborted) {
        const continuationPrompt = [
          'Your previous response appears truncated before completion.',
          'Continue seamlessly from where you stopped without repeating already-emitted content.',
          'Close any open code blocks and ensure you end with `## Summary` and `## Artifacts`.',
        ].join('\n');
        try {
          const contResult = await this.chat.sendMessage({
            ...workerOptions,
            skipEmptyAssistantMessagePersist: true,
            input: continuationPrompt,
          });
          if (options.signal?.aborted) {
            const cur = this.store.getSessionTaskById(started.id);
            if (cur) {
              this.store.updateSessionTask(started.id, {
                status: 'pending',
                attempts: priorAttempts,
                error: null,
                finishedAt: null,
              });
              this.emitTasksChanged('work_session', session.id);
            }
            throw new Error('Task execution aborted by caller');
          }
          if (contResult.warnings.length > 0) {
            allWarnings.push(...contResult.warnings);
          }
          const contText = contResult.reply.content.trim();
          if (contText.length > 0) {
            finalOutput = finalOutput.endsWith('\n')
              ? `${finalOutput}${contText}`
              : `${finalOutput}\n${contText}`;
            finalStopReason = contResult.stopReason;
          }
        } catch (contErr) {
          if (isAbortError(contErr, options.signal)) {
            throw contErr;
          }
          // Non-fatal L0 continuation failure: retain original output and let preflight surface warnings.
        }
      }

      // Premature progress-reply guard: if a review/analysis worker stops after only
      // announcing what it is about to inspect (no conclusion/findings), run at most 1
      // silent continuation asking for the final conclusion & findings.
      let prematureProgressWarning: string | undefined;
      const shouldGuardPrematureProgress =
        !effectiveRoleId || PREMATURE_PROGRESS_GUARD_ROLES.has(effectiveRoleId);
      if (shouldGuardPrematureProgress && !options.signal?.aborted) {
        const initialPremature = detectPrematureProgressReply(finalOutput, {
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
        });
        if (initialPremature.isPremature) {
          const progressContinuationPrompt = [
            'Your previous response looks like an intermediate progress announcement rather than the final deliverable.',
            'Complete your inspection/analysis now and provide the final conclusion, findings/issues list (with file/line evidence if applicable), and end with `## Summary` and `## Artifacts`.',
          ].join('\n');
          try {
            const contResult = await this.chat.sendMessage({
              ...workerOptions,
              skipEmptyAssistantMessagePersist: true,
              input: progressContinuationPrompt,
            });
            if (options.signal?.aborted) {
              const cur = this.store.getSessionTaskById(started.id);
              if (cur) {
                this.store.updateSessionTask(started.id, {
                  status: 'pending',
                  attempts: priorAttempts,
                  error: null,
                  finishedAt: null,
                });
                this.emitTasksChanged('work_session', session.id);
              }
              throw new Error('Task execution aborted by caller');
            }
            if (contResult.warnings.length > 0) {
              allWarnings.push(...contResult.warnings);
            }
            const contText = contResult.reply.content.trim();
            if (contText.length > 0) {
              finalOutput = contText;
              finalStopReason = contResult.stopReason;
            }
          } catch (contErr) {
            if (isAbortError(contErr, options.signal)) {
              throw contErr;
            }
            // Non-fatal continuation failure; fall through to re-check and warn caller.
          }

          const afterPremature = detectPrematureProgressReply(finalOutput, {
            ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          });
          if (afterPremature.isPremature) {
            prematureProgressWarning =
              `Worker output still appears to be an intermediate progress message after 1 automatic continuation (${afterPremature.reason ?? 'premature_progress_reply'}). Inspect via task_get_output or re-run the task before relying on this result.`;
            allWarnings.push(prematureProgressWarning);
          }
        }
      }

      let summary = extractSummaryFromOutput(finalOutput);
      const artifacts = extractArtifactsFromOutput(finalOutput);
      const checkFilesystem = !(
        effectiveRoleId && STRICT_READONLY_PREFLIGHT_ROLES.has(effectiveRoleId)
      );
      const preflight = runDeliveryPreflightCheck({
        cwd: session.cwd,
        replyText: finalOutput,
        declaredArtifacts: artifacts,
        ...(finalStopReason ? { stopReason: finalStopReason } : {}),
        checkFilesystem,
      });
      const preflightWarnings = prematureProgressWarning
        ? [...preflight.warnings, prematureProgressWarning]
        : preflight.warnings;
      if (preflightWarnings.length > 0) {
        const rawPreflightHint = `[preflight] ${preflightWarnings.join('; ')}`;
        const compactHint =
          rawPreflightHint.length <= 240
            ? rawPreflightHint
            : `${rawPreflightHint.slice(0, 237).trimEnd()}...`;
        summary = summary ? `${summary}\n${compactHint}` : compactHint;
      }

      const completed = this.store.updateSessionTask(started.id, {
        status: 'done',
        summary,
        artifacts,
        finishedAt: new Date().toISOString(),
      });
      const completedKey = started.key ?? started.id;
      const baseHistory = this.stickyWorkerTaskHistory.get(sid) ?? [...reusedFromKeys];
      if (!baseHistory.includes(completedKey)) {
        this.stickyWorkerTaskHistory.set(sid, [...baseHistory, completedKey]);
      } else if (!this.stickyWorkerTaskHistory.has(sid)) {
        this.stickyWorkerTaskHistory.set(sid, baseHistory);
      }
      this.emit({
        kind: 'task_finished',
        workSessionId: session.id,
        sessionCode: session.code,
        task: completed,
        ...(effectiveRoleId ? { effectiveRoleId } : {}),
      });
      this.emitTasksChanged('work_session', session.id);
      options.callbacks?.onTaskFinish?.(completed, allWarnings);
      return {
        task: completed,
        warnings: allWarnings,
        ...(preflightWarnings.length > 0 ? { preflightWarnings } : {}),
        ...(prematureProgressWarning ? { prematureProgressWarning } : {}),
        rawOutput: finalOutput,
        ...(effectiveRoleId ? { effectiveRoleId } : {}),
        agentRef: resolved.agentRef,
        bindingLabel,
      };
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        const cur = this.store.getSessionTaskById(started.id);
        if (cur && (cur.status === 'in_progress' || cur.status === 'waiting_approval')) {
          this.store.updateSessionTask(started.id, {
            status: 'pending',
            attempts: priorAttempts,
            error: null,
            finishedAt: null,
          });
          this.emitTasksChanged('work_session', session.id);
        }
        emitTaskCancelled(err instanceof Error ? err.message : 'Task execution aborted by caller');
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      let failedTask = this.store.getSessionTaskById(started.id) ?? started;
      if (failedTask.status !== 'failed') {
        failedTask = this.store.updateSessionTask(started.id, {
          status: 'failed',
          error: message,
          finishedAt: new Date().toISOString(),
        });
        this.emit({
          kind: 'task_failed',
          workSessionId: session.id,
          sessionCode: session.code,
          task: failedTask,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          error: message,
        });
        this.emitTasksChanged('work_session', session.id);
        options.callbacks?.onTaskError?.(failedTask, message);
      }

      const nextStreak = (this.consecutiveFailuresBySession.get(session.id) ?? 0) + 1;
      this.consecutiveFailuresBySession.set(session.id, nextStreak);
      if (options.enforceRetryLimit && (failedTask.attempts >= maxAttempts || nextStreak >= maxAttempts)) {
        const paused = this.pauseSessionOnRetryExhausted(session, {
          ...(failedTask.key ? { taskKey: failedTask.key } : {}),
          taskTitle: failedTask.title,
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          attempts: Math.max(failedTask.attempts, nextStreak),
          maxAttempts,
          error: message,
        });
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(failedTask.key ? { taskKey: failedTask.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          attempts: failedTask.attempts,
          maxAttempts,
          sessionPaused: true,
          pauseReason: paused.pauseReason,
          lastError: message,
        });
      }
      throw err;
    } finally {
      this.pendingApprovalsByTaskId.delete(started.id);
      options.signal?.removeEventListener('abort', onSignalAbort);
      this.activeWorkerSessionIds.delete(sid);
      if (this.activeTaskByWorkerSession.get(sid) === started.id) {
        this.activeTaskByWorkerSession.delete(sid);
      }
      if (typeof this.bridge?.closeSession === 'function' && started.workerSessionId) {
        const latestTask = this.store.getSessionTaskById(started.id);
        const taskDone = latestTask?.status === 'done';
        const executedCount = this.stickyWorkerTaskHistory.get(sid)?.length ?? 0;
        const autoStickyActive =
          options.stickyWorker === true ||
          (session.worktree?.status === 'active' && options.stickyWorker !== false);
        const startedKeyLower = started.key?.trim().toLowerCase();
        const hasExplicitReuseTarget = this.store
          .listSessionTasks('work_session', session.id)
          .some((t) => {
            if (t.id === started.id) return false;
            if (t.status !== 'pending' && t.status !== 'in_progress') return false;
            const ref = t.reuseWorkerFromTaskKey?.trim();
            if (!ref) return false;
            return (
              ref === started.id ||
              (Boolean(startedKeyLower) && ref.toLowerCase() === startedKeyLower)
            );
          });
        const overAutoReuseBudget =
          this.efficiencyFlags.contextAutoReuseThreshold &&
          !hasExplicitReuseTarget &&
          this.isWorkerOverAutoReuseThreshold(started.workerSessionId);
        const keepWarmForSticky =
          options.retainWorkerSession === true ||
          (options.retainWorkerSession !== false &&
            taskDone &&
            executedCount < MAX_STICKY_WORKER_TASKS &&
            (hasExplicitReuseTarget || (autoStickyActive && !overAutoReuseBudget)));
        if (!keepWarmForSticky) {
          await Promise.resolve(this.bridge.closeSession(started.workerSessionId)).catch(() => {});
        }
      }
    }
  }

  private acquireExclusiveLease(
    session: WorkSession,
    externalLeaseToken?: string,
  ): { readonly release: () => void } {
    if (externalLeaseToken) return { release: () => {} };
    const token = `${this.instanceToken}:${crypto.randomUUID().slice(0, 8)}`;
    const res = this.store.acquireWorkSessionLease(
      session.id,
      process.pid,
      token,
      this.staleLeaseTtlMs,
    );
    if (!res.acquired) {
      throw new WorkSessionLeaseConflictError({
        workSessionId: session.id,
        sessionCode: session.code,
        ...(res.holderPid !== undefined ? { holderPid: res.holderPid } : {}),
        ...(res.holderToken ? { holderToken: res.holderToken } : {}),
        ...(res.heartbeatAt ? { heartbeatAt: res.heartbeatAt } : {}),
      });
    }
    const timer = setInterval(() => {
      try {
        this.store.heartbeatWorkSessionLease(session.id, token);
      } catch {
        // Ignore transient SQLite error during shutdown
      }
    }, LEASE_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    return {
      release: () => {
        clearInterval(timer);
        try {
          this.store.releaseWorkSessionLease(session.id, token);
        } catch {
          // Ignore shutdown release errors
        }
      },
    };
  }

  private async runDirectSession(
    session: WorkSession,
    options: RunSessionTasksOptions,
  ): Promise<RunSessionTasksResult> {
    const active =
      session.status === 'active'
        ? session
        : this.workSessions.transitionWorkSession(session.id, 'active', {
            reason: 'Direct session execution started',
            actor: 'agent',
          }).session;
    options.onDirectStart?.(active);

    const plan = this.store.getSessionPlan(active.id, active.activePlanVersion ?? undefined);
    const briefLines = [
      `# Direct Work Session Execution: ${active.code} — ${active.title}`,
      `Working Directory: ${active.cwd}`,
      ...(active.worktree?.status === 'active'
        ? [
            `Isolated Git Worktree: ${active.worktree.worktreePath} (branch: ${active.worktree.branch}, base: ${active.worktree.baseBranch})`,
          ]
        : []),
      '',
      '## Goal',
      active.goal,
      ...(plan ? ['', `## Plan v${plan.version}`, plan.markdown] : []),
    ];

    try {
      const wsMcp = await this.defaultWorkSessionMcpBridgeProvider?.(active);
      const res = await this.chat.sendMessage({
        sessionId: active.transcriptSessionId,
        workSessionId: active.id,
        sessionCode: active.code,
        ...(this.turnDangerGrants ? { turnDangerGrants: this.turnDangerGrants } : {}),
        input: briefLines.join('\n'),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onDirectEvent
          ? {
              onEvent: async (ev) => {
                await options.onDirectEvent?.(active, ev);
              },
            }
          : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        ...(wsMcp?.mcpServers ? { mcpServers: wsMcp.mcpServers } : {}),
        ...(wsMcp?.extraEnvOverrides ? { extraEnvOverrides: wsMcp.extraEnvOverrides } : {}),
      });

      const empty = detectEmptyOrInterruptedTurn({
        ...(res.stopReason ? { stopReason: res.stopReason } : {}),
        replyContent: res.reply.content,
        ...(res.deniedPermissions ? { deniedPermissions: res.deniedPermissions } : {}),
      });
      if (empty) {
        const failed = this.workSessions.transitionWorkSession(active.id, 'failed', {
          reason: empty.reason,
          actor: 'system',
        }).session;
        return {
          session: failed,
          tasks: this.store.listSessionTasks('work_session', active.id),
          failedKeys: [],
          directError: empty.reason,
          warnings: res.warnings,
        };
      }

      const summary = extractSummaryFromOutput(res.reply.content);
      const artifacts = extractArtifactsFromOutput(res.reply.content);
      const finalSession = options.enterWaiting
        ? this.workSessions.transitionWorkSession(active.id, 'waiting', {
            verificationSummary: summary,
            reason: 'Direct execution finished; awaiting confirmation',
            actor: 'agent',
          }).session
        : this.workSessions.completeWorkSession(active.id, {
            verificationSummary: summary,
            reason: 'Direct execution completed',
            actor: 'agent',
          });
      return {
        session: finalSession,
        tasks: this.store.listSessionTasks('work_session', active.id),
        failedKeys: [],
        directReply: res.reply.content,
        ...(res.reply.thinking ? { directThinking: res.reply.thinking } : {}),
        directUsage: res.usage,
        directAgentRef: res.agentRef,
        ...(res.model ? { directModel: res.model } : {}),
        directWarnings: res.warnings,
        directSummary: summary,
        directArtifacts: artifacts,
        warnings: res.warnings,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const target: WorkSession['status'] = isAbortError(err, options.signal) ? 'paused' : 'failed';
      const updated = this.workSessions.transitionWorkSession(active.id, target, {
        reason: message,
        actor: 'system',
      }).session;
      return {
        session: updated,
        tasks: this.store.listSessionTasks('work_session', active.id),
        failedKeys: [],
        directError: message,
      };
    }
  }

  /**
   * Executes a single supervised wave (or explicit single/batch subset) of Layer 3 tasks
   * and returns structured per-task reports + worker proposals directly to the Layer 2
   * WorkSession Sage WITHOUT mutating the parent WorkSession status.
   */
  async runTaskWave(
    sessionRef: string,
    options: {
      readonly mode: 'next_wave' | 'single' | 'batch';
      readonly taskRef?: string;
      readonly taskKeys?: readonly string[];
      readonly concurrency?: number;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly stickyWorker?: boolean;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<TaskWaveResult> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options.permissionMode,
    );
    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const nonProposalKeyed = allTasks.filter(
      (t) => Boolean(t.key) && t.taskKind !== 'proposal',
    );
    if (session.status === 'paused') {
      const pauseReason =
        this.getLatestPauseReason(session.id) ||
        `会话 ${session.code} 已暂停，等待用户处理问题并执行 $resume 后继续。`;
      const remainingPaused: TaskWaveRemainingTaskSummary[] = nonProposalKeyed
        .filter((t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled')
        .map((t) => ({
          id: t.id,
          key: t.key!,
          title: t.title,
          status: t.status,
          ...(t.roleId ? { roleId: t.roleId } : {}),
          dependsOn: t.dependsOn,
          blockedByFailure:
            t.status === 'pending' && isSessionTaskBlockedByFailure(t, nonProposalKeyed),
        }));
      const failedNow = nonProposalKeyed
        .filter((t) => t.status === 'failed')
        .map((t) => t.key!);
      return {
        mode: options.mode,
        executed: [],
        failedKeys: failedNow,
        blockedKeys: remainingPaused.filter((t) => t.blockedByFailure).map((t) => t.key),
        retryBudgetExhaustedKeys: failedNow,
        sessionPaused: true,
        pauseReason,
        pendingProposals: [],
        nextRunnableKeys: [],
        remainingTasks: remainingPaused,
        remainingCount: remainingPaused.length,
        allDone: false,
        adaptationGuidance: `WorkSession ${session.code} is PAUSED (${pauseReason}). Do NOT retry or dispatch further tasks, and do NOT try other providers/models. Report the pause reason clearly to the user and wait for them to resolve the issue and resume ($resume).`,
      };
    }
    if (nonProposalKeyed.length > 0) {
      const check = validateSessionTaskDag(
        nonProposalKeyed.map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      );
      if (!check.valid) {
        throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
      }
    }

    let targets: SessionTask[] = [];
    const concurrency = Math.max(1, options.concurrency ?? 2);

    if (options.mode === 'single') {
      if (!options.taskRef) throw new Error('mode="single" requires taskRef.');
      const found = this.resolveScopedTask('work_session', session.id, options.taskRef);
      if (!found) throw new Error(`Task '${options.taskRef}' not found in session '${session.code}'.`);
      if (isPendingWorkerProposal(found)) {
        throw new Error(
          `Task '${options.taskRef}' is an unapproved proposal. Call task_adopt_proposal first.`,
        );
      }
      targets = [found];
    } else if (options.mode === 'batch') {
      const refs = (options.taskKeys ?? []).map((k) => k.trim()).filter(Boolean);
      if (refs.length === 0) throw new Error('mode="batch" requires non-empty taskKeys.');
      for (const ref of refs) {
        const found = this.resolveScopedTask('work_session', session.id, ref);
        if (!found) throw new Error(`Task '${ref}' not found in session '${session.code}'.`);
        if (isPendingWorkerProposal(found)) {
          throw new Error(`Task '${ref}' is an unapproved proposal. Adopt it first.`);
        }
        targets.push(found);
      }
    } else {
      const runnable = getRunnableSessionTasks(nonProposalKeyed).filter(
        (t) => !isSessionTaskBlockedByFailure(t, nonProposalKeyed),
      );
      targets = runnable.slice(0, concurrency);
    }

    const executed: TaskWaveTaskReport[] = [];
    const failedKeys: string[] = [];
    const retryBudgetExhaustedKeys: string[] = [];
    let sessionPaused = false;
    let pauseReason: string | undefined;

    if (targets.length > 0) {
      // Execute in chunks of `concurrency`
      const effectiveStickyWorker = options.stickyWorker ?? true;
      for (let i = 0; i < targets.length; i += concurrency) {
        if (sessionPaused) break;
        const chunk = targets.slice(i, i + concurrency);
        const chunkStartedAt = Date.now();
        const settled = await Promise.allSettled(
          chunk.map((t) =>
            this.runTask(session.id, t.key ?? t.id, {
              permissionMode: effectivePermissionMode,
              enforceRetryLimit: true,
              maxRetries: MAX_TASK_RETRIES,
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              stickyWorker: effectiveStickyWorker,
              ...(options.signal ? { signal: options.signal } : {}),
              ...(options.callbacks ? { callbacks: options.callbacks } : {}),
            }),
          ),
        );
        settled.forEach((res, idx) => {
          const orig = chunk[idx]!;
          const fresh = this.store.getSessionTaskById(orig.id) ?? orig;
          const durationMs =
            fresh.startedAt && fresh.finishedAt
              ? Math.max(0, Date.parse(fresh.finishedAt) - Date.parse(fresh.startedAt))
              : Date.now() - chunkStartedAt;
          let rawOutput: string | undefined;
          let preflightWarnings: readonly string[] | undefined;
          let prematureProgressWarning: string | undefined;
          let effectiveRoleId: SpecialistRoleId | undefined = fresh.roleId;
          let agentRef: string | undefined;
          let bindingLabel: string | undefined;
          let exhausted = false;
          if (res.status === 'fulfilled') {
            rawOutput = res.value.rawOutput?.trim();
            preflightWarnings =
              res.value.preflightWarnings && res.value.preflightWarnings.length > 0
                ? res.value.preflightWarnings
                : undefined;
            prematureProgressWarning = res.value.prematureProgressWarning;
            effectiveRoleId = res.value.effectiveRoleId ?? fresh.roleId;
            agentRef = res.value.agentRef;
            bindingLabel = res.value.bindingLabel;
          } else if (!isAbortError(res.reason, options.signal)) {
            const keyOrId = fresh.key ?? fresh.id;
            failedKeys.push(keyOrId);
            if (res.reason instanceof TaskRetryExhaustedError) {
              exhausted = true;
              bindingLabel = res.reason.bindingLabel;
              retryBudgetExhaustedKeys.push(keyOrId);
              if (res.reason.sessionPaused) {
                sessionPaused = true;
                pauseReason = pauseReason ?? res.reason.pauseReason;
              }
            } else if (fresh.attempts >= MAX_TASK_ATTEMPTS) {
              exhausted = true;
              retryBudgetExhaustedKeys.push(keyOrId);
            }
          }
          const remainingRetries = Math.max(0, MAX_TASK_ATTEMPTS - fresh.attempts);
          const outputExcerpt =
            rawOutput && rawOutput.length > 0
              ? rawOutput.length <= 2400
                ? rawOutput
                : `${rawOutput.slice(0, 2397).trimEnd()}...`
              : undefined;
          const taskTokenUsage = this.store.getSessionTaskTokenUsage(fresh.id);
          executed.push({
            id: fresh.id,
            ...(fresh.key ? { key: fresh.key } : {}),
            title: fresh.title,
            status: fresh.status,
            ...(fresh.stepId ? { stepId: fresh.stepId } : {}),
            ...(fresh.origin ? { origin: fresh.origin } : {}),
            ...(fresh.roleId ? { roleId: fresh.roleId } : {}),
            ...(effectiveRoleId ? { effectiveRoleId } : {}),
            ...(agentRef ? { agentRef } : {}),
            ...(bindingLabel ? { bindingLabel } : {}),
            attempts: fresh.attempts,
            maxAttempts: MAX_TASK_ATTEMPTS,
            remainingRetries,
            ...(exhausted ? { retryBudgetExhausted: true } : {}),
            ...(fresh.summary ? { summary: fresh.summary } : {}),
            ...(outputExcerpt ? { outputExcerpt } : {}),
            artifacts: sanitizeArtifacts(fresh.artifacts),
            ...(preflightWarnings ? { preflightWarnings } : {}),
            ...(prematureProgressWarning ? { prematureProgressWarning } : {}),
            ...(fresh.error ? { error: fresh.error } : {}),
            durationMs,
            ...(taskTokenUsage.totalTokens > 0 ? { tokenUsage: taskTokenUsage } : {}),
          });
        });
      }
    }

    const latestWs = this.store.getWorkSessionById(session.id);
    if (latestWs?.status === 'paused') {
      sessionPaused = true;
      pauseReason = pauseReason ?? this.getLatestPauseReason(session.id);
    }

    const latestAll = this.store.listSessionTasks('work_session', session.id);
    const latestKeyed = latestAll.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
    const nextRunnableKeys = sessionPaused
      ? []
      : getRunnableSessionTasks(latestKeyed)
          .filter((t) => !isSessionTaskBlockedByFailure(t, latestKeyed))
          .map((t) => t.key!);
    const blockedKeys = latestKeyed
      .filter(
        (t) =>
          t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed),
      )
      .map((t) => t.key!);
    const remainingTasks: TaskWaveRemainingTaskSummary[] = latestKeyed
      .filter((t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled')
      .map((t) => {
        const pendingApproval =
          t.status === 'waiting_approval' ? this.getPendingApprovalForTask(t.id) : undefined;
        return {
          id: t.id,
          key: t.key!,
          title: t.title,
          status: t.status,
          ...(t.roleId ? { roleId: t.roleId } : {}),
          dependsOn: t.dependsOn,
          blockedByFailure: t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed),
          ...(pendingApproval ? { pendingApproval } : {}),
        };
      });
    const pendingProposals: TaskWaveProposalSummary[] = latestAll
      .filter((t) => isPendingWorkerProposal(t))
      .map((p) => ({
        id: p.id,
        title: p.title,
        objective: p.objective,
        ...(p.stepId ? { stepId: p.stepId } : {}),
        ...(p.proposedByTaskId ? { proposedByTaskId: p.proposedByTaskId } : {}),
        ...(p.note ? { note: p.note } : {}),
      }));
    const remainingCount = remainingTasks.length;
    const allDone =
      latestKeyed.length > 0 && remainingCount === 0 && pendingProposals.length === 0;

    const guidanceParts: string[] = [];
    if (sessionPaused) {
      guidanceParts.push(
        `Retry limit exhausted (${MAX_TASK_RETRIES} retries max) and WorkSession ${session.code} has been AUTOMATICALLY PAUSED${pauseReason ? `: ${pauseReason}` : '.'} STOP retrying, do NOT probe or switch to unconfigured providers/models, and do NOT recreate replacement tasks. Immediately report the failed task, role, configured model, and exact error reason to the user, and inform them they can resume ($resume) after resolving the issue.`,
      );
    } else if (failedKeys.length > 0) {
      const budgetSummary = executed
        .filter((e) => e.status === 'failed')
        .map((e) => `${e.key ?? e.id} (${e.remainingRetries}/${MAX_TASK_RETRIES} retries left)`)
        .join(', ');
      guidanceParts.push(
        `Failed task(s): ${failedKeys.join(', ')}${budgetSummary ? ` [${budgetSummary}]` : ''}.${blockedKeys.length > 0 ? ` Blocked downstream: ${blockedKeys.join(', ')}.` : ''} Strictly keep each role's configured model — NEVER override with arbitrary providers/models. Diagnose the error and retry with task_retry (max ${MAX_TASK_RETRIES} retries total; exhausting retries will automatically pause the session), or use task_insert(taskKind="remediation") / task_replan / task_skip.`,
      );
    }
    const preflightFlagged = executed
      .filter((e) => e.preflightWarnings && e.preflightWarnings.length > 0)
      .map((e) => e.key ?? e.id);
    if (preflightFlagged.length > 0) {
      guidanceParts.push(
        `Delivery preflight flagged warning(s) on ${preflightFlagged.join(', ')}: inspect preflightWarnings and silently arrange rework if artifacts are missing or output is truncated.`,
      );
    }
    if (pendingProposals.length > 0) {
      guidanceParts.push(
        `${pendingProposals.length} worker proposal(s) await review: call task_adopt_proposal (adopt/reject) before running the next wave.`,
      );
    }
    if (!sessionPaused && !allDone && failedKeys.length === 0 && nextRunnableKeys.length > 0) {
      guidanceParts.push(
        `Review wave outputs above; if findings change scope or design, dynamically adapt remaining tasks (task_upsert / task_insert / task_split / task_skip / task_replan) before calling task_run({ mode: "next_wave" }). Next runnable: ${nextRunnableKeys.join(', ')}.`,
      );
    } else if (allDone) {
      guidanceParts.push(
        'All scheduled tasks are complete. Verify acceptance criteria (or add a @reviewer verification task if needed) and proceed to wrap-up.',
      );
    }

    return {
      mode: options.mode,
      executed,
      failedKeys,
      blockedKeys,
      ...(retryBudgetExhaustedKeys.length > 0 ? { retryBudgetExhaustedKeys } : {}),
      ...(sessionPaused ? { sessionPaused: true } : {}),
      ...(pauseReason ? { pauseReason } : {}),
      pendingProposals,
      nextRunnableKeys,
      remainingTasks,
      remainingCount,
      allDone,
      adaptationGuidance: guidanceParts.join(' '),
    };
  }

  async dispatchWave(
    sessionRef: string,
    options: {
      readonly mode: 'next_wave' | 'single' | 'batch' | 'all';
      readonly taskRef?: string;
      readonly taskKeys?: readonly string[];
      readonly concurrency?: number;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly stickyWorker?: boolean;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<TaskDispatchResult> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const nonProposalKeyed = allTasks.filter(
      (t) => Boolean(t.key) && t.taskKind !== 'proposal',
    );
    const remainingCount = nonProposalKeyed.filter(
      (t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled',
    ).length;

    const alreadyRunningKeySet = new Set<string>();
    for (const task of nonProposalKeyed) {
      if (this.dispatchManager.isTaskRunning(task.id) && task.key) {
        alreadyRunningKeySet.add(task.key);
      }
    }

    if (session.status === 'paused') {
      return this.dispatchManager.startDispatch({
        workSessionId: session.id,
        sessionCode: session.code,
        mode: options.mode,
        targetTaskIds: [],
        targetKeys: [],
        alreadyRunningKeys: Array.from(alreadyRunningKeySet),
        remainingCount,
        nextRunnableKeys: [],
        execute: () => this.runTaskWave(session.id, { mode: 'next_wave' }),
      });
    }

    if (nonProposalKeyed.length > 0) {
      const check = validateSessionTaskDag(
        nonProposalKeyed.map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      );
      if (!check.valid) {
        throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
      }
    }

    const concurrency = Math.max(1, options.concurrency ?? 2);
    const candidates: SessionTask[] = [];

    if (options.mode === 'single') {
      if (!options.taskRef) throw new Error('mode="single" requires taskRef.');
      const found = this.resolveScopedTask('work_session', session.id, options.taskRef);
      if (!found) {
        throw new Error(`Task '${options.taskRef}' not found in session '${session.code}'.`);
      }
      if (found.taskKind === 'proposal' && found.status === 'waiting_approval') {
        throw new Error(
          `Task '${options.taskRef}' is an unapproved proposal. Call task_adopt_proposal first.`,
        );
      }
      candidates.push(found);
    } else if (options.mode === 'batch') {
      const refs = (options.taskKeys ?? []).map((k) => k.trim()).filter(Boolean);
      if (refs.length === 0) throw new Error('mode="batch" requires non-empty taskKeys.');
      for (const ref of refs) {
        const found = this.resolveScopedTask('work_session', session.id, ref);
        if (!found) {
          throw new Error(`Task '${ref}' not found in session '${session.code}'.`);
        }
        if (found.taskKind === 'proposal' && found.status === 'waiting_approval') {
          throw new Error(`Task '${ref}' is an unapproved proposal. Adopt it first.`);
        }
        candidates.push(found);
      }
    } else {
      const runnable = getRunnableSessionTasks(nonProposalKeyed).filter(
        (t) =>
          !isSessionTaskBlockedByFailure(t, nonProposalKeyed) &&
          !this.dispatchManager.isTaskRunning(t.id),
      );
      if (options.mode === 'all') {
        candidates.push(...runnable);
      } else {
        candidates.push(...runnable.slice(0, concurrency));
      }
    }

    const targets: SessionTask[] = [];
    const seenTargetIds = new Set<string>();
    for (const task of candidates) {
      if (seenTargetIds.has(task.id)) continue;
      if (this.dispatchManager.isTaskRunning(task.id)) {
        alreadyRunningKeySet.add(task.key ?? task.id);
        continue;
      }
      seenTargetIds.add(task.id);
      targets.push(task);
    }

    const targetTaskIds = targets.map((t) => t.id);
    const targetKeys = targets.map((t) => t.key ?? t.id);
    const nextRunnableKeys = getRunnableSessionTasks(nonProposalKeyed)
      .filter(
        (t) =>
          !isSessionTaskBlockedByFailure(t, nonProposalKeyed) &&
          !this.dispatchManager.isTaskRunning(t.id) &&
          !seenTargetIds.has(t.id),
      )
      .map((t) => t.key!);

    return this.dispatchManager.startDispatch({
      workSessionId: session.id,
      sessionCode: session.code,
      mode: options.mode,
      targetTaskIds,
      targetKeys,
      alreadyRunningKeys: Array.from(alreadyRunningKeySet),
      remainingCount,
      nextRunnableKeys,
      execute: async (sessionSignal, onTaskSettled) => {
        const wrappedCallbacks: TaskRunCallbacks = {
          ...(options.callbacks ?? {}),
          onTaskFinish: (task, warnings) => {
            options.callbacks?.onTaskFinish?.(task, warnings);
            onTaskSettled(task.id, task.key ?? task.id, 'done');
          },
          onTaskError: (task, error) => {
            options.callbacks?.onTaskError?.(task, error);
            onTaskSettled(task.id, task.key ?? task.id, 'failed');
          },
        };
        return this.runTaskWave(session.id, {
          mode: 'batch',
          taskKeys: targetKeys,
          ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
          ...(options.permissionMode !== undefined
            ? { permissionMode: options.permissionMode }
            : {}),
          ...(options.reasoningEffort !== undefined
            ? { reasoningEffort: options.reasoningEffort }
            : {}),
          stickyWorker: options.stickyWorker ?? true,
          signal: sessionSignal,
          callbacks: wrappedCallbacks,
        });
      },
    });
  }

  async waitForDispatch(
    sessionRef: string,
    options: TaskWaitOptions = {},
  ): Promise<TaskWaitResult> {
    const session = this.workSessions.getWorkSession(sessionRef);
    return this.dispatchManager.waitForDispatch({
      workSessionId: session.id,
      sessionCode: session.code,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      ...(options.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : {}),
      ...(options.waitFor !== undefined ? { waitFor: options.waitFor } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      buildSnapshot: (ctx) => {
        const latestAll = this.store.listSessionTasks('work_session', session.id);
        const latestKeyed = latestAll.filter(
          (t) => Boolean(t.key) && t.taskKind !== 'proposal',
        );
        const latestWs = this.store.getWorkSessionById(session.id);
        const sessionPaused = latestWs?.status === 'paused';
        const byId = new Map(latestAll.map((t) => [t.id, t]));

        const completedKeys: string[] = [];
        const runningKeys: string[] = [];
        const failedKeys: string[] = [];
        const seenCompleted = new Set<string>();
        const seenRunning = new Set<string>();
        const seenFailed = new Set<string>();

        for (let i = 0; i < ctx.targetTaskIds.length; i += 1) {
          const taskId = ctx.targetTaskIds[i]!;
          const task = byId.get(taskId);
          const key = task?.key ?? ctx.targetKeys[i] ?? taskId;
          if (
            ctx.runningTaskIds.has(taskId) ||
            task?.status === 'in_progress' ||
            task?.status === 'waiting_approval'
          ) {
            if (!seenRunning.has(key)) {
              seenRunning.add(key);
              runningKeys.push(key);
            }
          } else if (task?.status === 'done') {
            if (!seenCompleted.has(key)) {
              seenCompleted.add(key);
              completedKeys.push(key);
            }
          } else if (task?.status === 'failed') {
            if (!seenFailed.has(key)) {
              seenFailed.add(key);
              failedKeys.push(key);
            }
          }
        }

        for (const key of ctx.settledCompletedKeys) {
          if (!seenCompleted.has(key) && !seenRunning.has(key)) {
            seenCompleted.add(key);
            completedKeys.push(key);
          }
        }
        for (const key of ctx.settledFailedKeys) {
          if (!seenFailed.has(key) && !seenRunning.has(key)) {
            seenFailed.add(key);
            failedKeys.push(key);
          }
        }

        if (ctx.targetTaskIds.length === 0) {
          for (const task of latestKeyed) {
            if (
              ctx.runningTaskIds.has(task.id) ||
              task.status === 'in_progress' ||
              task.status === 'waiting_approval'
            ) {
              const key = task.key!;
              if (!seenRunning.has(key)) {
                seenRunning.add(key);
                runningKeys.push(key);
              }
            }
          }
        }

        const remainingTasks: TaskWaveRemainingTaskSummary[] = latestKeyed
          .filter(
            (t) =>
              t.status !== 'done' &&
              t.status !== 'skipped' &&
              t.status !== 'cancelled',
          )
          .map((t) => {
            const pendingApproval =
              t.status === 'waiting_approval' ? this.getPendingApprovalForTask(t.id) : undefined;
            return {
              id: t.id,
              key: t.key!,
              title: t.title,
              status: t.status,
              ...(t.roleId ? { roleId: t.roleId } : {}),
              dependsOn: t.dependsOn,
              blockedByFailure:
                t.status === 'pending' &&
                isSessionTaskBlockedByFailure(t, latestKeyed),
              ...(pendingApproval ? { pendingApproval } : {}),
            };
          });

        const nextRunnableKeys = sessionPaused
          ? []
          : getRunnableSessionTasks(latestKeyed)
              .filter(
                (t) =>
                  !isSessionTaskBlockedByFailure(t, latestKeyed) &&
                  !this.dispatchManager.isTaskRunning(t.id),
              )
              .map((t) => t.key!);

        return {
          completedKeys,
          runningKeys,
          failedKeys,
          remainingTasks,
          nextRunnableKeys,
        };
      },
    });
  }

  cancelActiveDispatches(sessionRefOrId: string): void {
    let workSessionId = sessionRefOrId;
    let sessionCode = '';
    try {
      const ws = this.workSessions.getWorkSession(sessionRefOrId);
      workSessionId = ws.id;
      sessionCode = ws.code;
    } catch {
      // Allow direct workSessionId cancellation even after session removal
    }
    this.dispatchManager.cancelSession(workSessionId);
    for (const [workerSessionId, taskId] of this.activeTaskByWorkerSession.entries()) {
      const task = this.store.getSessionTaskById(taskId);
      if (task && task.scopeType === 'work_session' && task.scopeId === workSessionId) {
        this.emit({
          kind: 'task_cancelled',
          workSessionId,
          sessionCode: sessionCode || workSessionId,
          task: task.workerSessionId ? task : { ...task, workerSessionId },
          reason: 'Work session active dispatches cancelled',
        });
      }
    }
  }

  setActiveRunnerTurn(workSessionId: string, turnSeq: number): void {
    this.dispatchManager.setActiveRunnerTurn(workSessionId, turnSeq);
  }

  clearActiveRunnerTurn(workSessionId: string, turnSeq?: number): void {
    this.dispatchManager.clearActiveRunnerTurn(workSessionId, turnSeq);
  }

  getActiveRunnerTurn(workSessionId: string): number | undefined {
    return this.dispatchManager.getActiveRunnerTurn(workSessionId);
  }

  registerYieldWait(
    sessionRef: string,
    options: {
      readonly runId?: string;
      readonly waitFor?: 'all' | 'any';
      readonly rejectIfAlreadyCompleted?: boolean;
    },
  ): RegisterYieldWaitResult {
    const session = this.workSessions.getWorkSession(sessionRef);
    return this.dispatchManager.registerYieldWait({
      workSessionId: session.id,
      sessionCode: session.code,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      ...(options.waitFor !== undefined ? { waitFor: options.waitFor } : {}),
      ...(options.rejectIfAlreadyCompleted !== undefined
        ? { rejectIfAlreadyCompleted: options.rejectIfAlreadyCompleted }
        : {}),
    });
  }

  getPendingYieldWait(workSessionId: string, turnSeq?: number): PendingYieldWait | undefined {
    return this.dispatchManager.getPendingYieldWait(workSessionId, turnSeq);
  }

  consumeYieldWait(workSessionId: string, turnSeq?: number): PendingYieldWait | undefined {
    return this.dispatchManager.consumeYieldWait(workSessionId, turnSeq);
  }

  clearYieldWait(workSessionId: string): void {
    this.dispatchManager.clearYieldWait(workSessionId);
  }

  getActiveDispatchCompletionListenerCount(runId: string): number {
    return this.dispatchManager.getActiveCompletionListenerCount(runId);
  }

  formatCompactWaitResult(
    sessionRef: string,
    result: TaskWaitResult,
    options?: { readonly markDeltaReported?: boolean },
  ): CompactTaskWaitResult {
    const session = this.workSessions.getWorkSession(sessionRef);
    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const byKey = new Map(allTasks.filter((t) => Boolean(t.key)).map((t) => [t.key!, t]));
    const executedByKey = new Map(
      (result.waveResult?.executed ?? []).map((item) => [item.key ?? item.id, item]),
    );

    const markDelta = options?.markDeltaReported !== false;
    const reportedSet = result.runId
      ? this.dispatchManager.getReportedCompletedKeys(result.runId)
      : undefined;

    const settledKeys = Array.from(
      new Set([...result.completedKeys, ...result.failedKeys]),
    );
    const completedDelta: CompactTaskCompletedDeltaItem[] = [];
    for (const key of settledKeys) {
      if (reportedSet?.has(key)) continue;
      const execItem = executedByKey.get(key);
      const taskRow = byKey.get(key);
      const status: 'done' | 'failed' =
        result.failedKeys.includes(key) || execItem?.status === 'failed' || taskRow?.status === 'failed'
          ? 'failed'
          : 'done';
      const rawSummary = execItem?.summary ?? taskRow?.summary;
      const summary = rawSummary?.trim()
        ? clipHeadTail(rawSummary.trim(), 240)
        : undefined;
      const artifacts = sanitizeArtifacts(execItem?.artifacts ?? taskRow?.artifacts ?? []);
      const rawError = execItem?.error ?? taskRow?.error;
      const error = rawError?.trim() ? clipHeadTail(rawError.trim(), 240) : undefined;
      const attempts = execItem?.attempts ?? taskRow?.attempts;
      const remainingRetries =
        execItem?.remainingRetries ??
        (status === 'failed' && attempts !== undefined
          ? Math.max(0, MAX_TASK_ATTEMPTS - attempts)
          : undefined);

      completedDelta.push({
        key,
        status,
        ...(summary ? { summary } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(error ? { error } : {}),
        ...(status === 'failed' && attempts !== undefined ? { attempts } : {}),
        ...(status === 'failed' && remainingRetries !== undefined ? { remainingRetries } : {}),
      });
      if (markDelta) {
        reportedSet?.add(key);
      }
    }

    const blockedKeys = result.waveResult?.blockedKeys
      ? [...result.waveResult.blockedKeys]
      : result.remainingTasks
          .filter((t) => t.status === 'blocked' || t.blockedByFailure)
          .map((t) => t.key);

    const pendingProposals = (result.waveResult?.pendingProposals ?? [])
      .slice(0, 5)
      .map((p) => ({ id: p.id, title: p.title }));

    const sessionPaused =
      result.waveResult?.sessionPaused || session.status === 'paused' || undefined;
    const pauseReason =
      result.waveResult?.pauseReason ??
      (sessionPaused ? this.getLatestPauseReason(session.id) : undefined);
    const waitingApprovalTasks = result.remainingTasks
      .filter((t) => t.status === 'waiting_approval')
      .map((t) => ({
        key: t.key,
        title: t.title,
        ...(t.pendingApproval ? { pendingApproval: t.pendingApproval } : {}),
      }));

    return {
      runId: result.runId,
      status: result.status,
      timedOut: result.timedOut,
      ...(result.cancelledWait ? { cancelledWait: true } : {}),
      ...(result.runningKeys.length > 0 ? { runningKeys: result.runningKeys } : {}),
      failedKeys: result.failedKeys,
      blockedKeys,
      completed: completedDelta,
      ...(waitingApprovalTasks.length > 0 ? { waitingApprovalTasks } : {}),
      ...(result.nextRunnableKeys.length > 0 ? { nextRunnableKeys: result.nextRunnableKeys } : {}),
      ...(result.remainingTasks.length > 0 ? { remainingCount: result.remainingTasks.length } : {}),
      ...(sessionPaused ? { sessionPaused: true } : {}),
      ...(pauseReason ? { pauseReason } : {}),
      ...(pendingProposals.length > 0 ? { pendingProposals } : {}),
      ...(result.hint ? { hint: result.hint } : {}),
    };
  }

  async getCompactDispatchSnapshot(
    sessionRef: string,
    runId: string,
  ): Promise<CompactTaskWaitResult | undefined> {
    try {
      const snap = await this.waitForDispatch(sessionRef, {
        runId,
        maxWaitMs: 50,
        signal: AbortSignal.abort(),
      });
      return this.formatCompactWaitResult(sessionRef, snap, { markDeltaReported: true });
    } catch {
      return undefined;
    }
  }

  close(): void {
    this.dispatchManager.close();
  }

  async runSessionTasks(
    sessionRef: string,
    options: RunSessionTasksOptions = {},
  ): Promise<RunSessionTasksResult> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const gate = evaluateWorkSessionTransition(
      session,
      'active',
      this.workSessions.buildTransitionContext(session.id),
    );
    if (!gate.allowed) {
      throw new Error(`Cannot run session '${session.code}': ${gate.reason}`);
    }

    const lease = this.acquireExclusiveLease(session, options.leaseToken);
    try {
      let currentSession = session;
      if (this.worktrees && !currentSession.worktree) {
        const wtRes = await this.worktrees
          .ensureSessionWorktree(currentSession.id)
          .catch(() => undefined);
        if (wtRes?.session) currentSession = wtRes.session;
      }

      const effectivePermissionMode = this.workSessions.resolvePermissionMode(
        currentSession.id,
        options.permissionMode,
      );
      const effectiveOptions: RunSessionTasksOptions = {
        ...options,
        permissionMode: effectivePermissionMode,
      };

      const allTasks = this.store.listSessionTasks('work_session', currentSession.id);
      const executableTasks = allTasks.filter(
        (t) =>
          t.taskKind !== 'proposal' &&
          Boolean(t.key || t.objective.trim() || t.roleId || t.binding),
      );
      if (executableTasks.length === 0) {
        return this.runDirectSession(currentSession, effectiveOptions);
      }

      // Ensure every executable task has a unique key for DAG validation
      const keyedTasks: SessionTask[] = [];
      let autoSeq = 1;
      const usedKeys = new Set(executableTasks.map((t) => t.key).filter(Boolean) as string[]);
      for (const item of executableTasks) {
        if (item.key) {
          keyedTasks.push(item);
        } else {
          while (usedKeys.has(`T${autoSeq}`)) autoSeq += 1;
          const k = `T${autoSeq++}`;
          usedKeys.add(k);
          keyedTasks.push(this.store.updateSessionTask(item.id, { key: k }));
        }
      }

      const dagCheck = validateSessionTaskDag(
        keyedTasks.map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      );
      if (!dagCheck.valid) {
        throw new Error(`Invalid task DAG: ${dagCheck.errors.join('; ')}`);
      }

      const concurrency = Math.max(1, options.concurrency ?? 2);
      const continueOnError = options.continueOnError ?? false;
      const maxTaskRetries = Math.max(0, options.maxTaskRetries ?? MAX_TASK_RETRIES);
      const maxTaskAttempts = 1 + maxTaskRetries;
      if (currentSession.status !== 'active') {
        currentSession = this.workSessions.transitionWorkSession(currentSession.id, 'active', {
          reason: `Task DAG execution started (${keyedTasks.length} task(s))`,
          actor: 'agent',
        }).session;
      }

      const failedKeys: string[] = [];
      let firstExhaustedDetail:
        | {
            readonly taskKey?: string;
            readonly taskTitle?: string;
            readonly roleId?: SpecialistRoleId;
            readonly bindingLabel?: string;
            readonly attempts: number;
            readonly error: string;
          }
        | undefined;

      const executeTaskWithRetries = async (initialTask: SessionTask): Promise<void> => {
        const keyOrId = initialTask.key ?? initialTask.id;
        for (let retryIdx = 0; retryIdx <= maxTaskRetries; retryIdx += 1) {
          if (options.signal?.aborted) {
            throw new Error('Task execution aborted by caller');
          }
          if (retryIdx > 0) {
            const cur = this.store.getSessionTaskById(initialTask.id);
            if (!cur || cur.attempts >= maxTaskAttempts) {
              throw new Error(cur?.error ?? 'Max retry attempts exhausted');
            }
            this.store.updateSessionTask(initialTask.id, {
              status: 'pending',
              error: null,
              finishedAt: null,
            });
            this.emitTasksChanged('work_session', currentSession.id);
          }
          try {
            await this.runTask(currentSession.id, keyOrId, {
              permissionMode: effectivePermissionMode,
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              ...(options.signal ? { signal: options.signal } : {}),
              callbacks: options,
            });
            return;
          } catch (err) {
            if (isAbortError(err, options.signal)) throw err;
            const latestTask = this.store.getSessionTaskById(initialTask.id) ?? initialTask;
            const hasMoreRetries = retryIdx < maxTaskRetries && latestTask.attempts < maxTaskAttempts;
            if (!hasMoreRetries) {
              if (!firstExhaustedDetail) {
                const domain = this.store.getDomainById(currentSession.domainId);
                let resolvedLabel: string | undefined;
                if (domain) {
                  try {
                    const effRole = latestTask.roleId;
                    const resolvedCfg =
                      effRole && this.roles
                        ? this.roles.resolveRoleExecution(effRole, {
                            domain,
                            callerPermissionMode: effectivePermissionMode,
                            ...(latestTask.binding ? { overrideBinding: latestTask.binding } : {}),
                          })
                        : this.agents.resolveBinding({
                            domain,
                            ...(latestTask.binding ? { subtaskBinding: latestTask.binding } : {}),
                            permissionModeOverride: effectivePermissionMode,
                          });
                    resolvedLabel = formatBinding(resolvedCfg.binding);
                  } catch {
                    resolvedLabel = latestTask.binding ? formatBinding(latestTask.binding) : undefined;
                  }
                }
                firstExhaustedDetail = {
                  ...(latestTask.key ? { taskKey: latestTask.key } : {}),
                  taskTitle: latestTask.title,
                  ...(latestTask.roleId ? { roleId: latestTask.roleId } : {}),
                  ...(resolvedLabel ? { bindingLabel: resolvedLabel } : {}),
                  attempts: latestTask.attempts,
                  error: latestTask.error ?? (err instanceof Error ? err.message : String(err)),
                };
              }
              throw err;
            }
          }
        }
      };

      while (true) {
        if (options.signal?.aborted) {
          this.workSessions.transitionWorkSession(currentSession.id, 'paused', {
            reason: 'Task DAG execution interrupted by signal',
            actor: 'system',
          });
          break;
        }

        const current = this.store
          .listSessionTasks('work_session', currentSession.id)
          .filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
        const runnable = getRunnableSessionTasks(current).filter(
          (t) => !isSessionTaskBlockedByFailure(t, current),
        );
        if (runnable.length === 0) break;

        const batch = runnable.slice(0, concurrency);
        const results = await Promise.allSettled(batch.map((t) => executeTaskWithRetries(t)));

        let batchHadFailure = false;
        results.forEach((res, idx) => {
          if (res.status === 'rejected') {
            if (isAbortError(res.reason, options.signal)) return;
            batchHadFailure = true;
            failedKeys.push(batch[idx]!.key ?? batch[idx]!.id);
          }
        });

        if (options.signal?.aborted) break;
        if (batchHadFailure && !continueOnError) break;
      }

      if (!this.store.getWorkSessionById(currentSession.id)) {
        return { session: currentSession, tasks: [], failedKeys };
      }

      const allFinalNonProposals = this.store
        .listSessionTasks('work_session', currentSession.id)
        .filter((t) => t.taskKind !== 'proposal');
      const finalTasks = allFinalNonProposals.filter((t) => Boolean(t.key));
      const allDone = finalTasks.every((t) => t.status === 'done' || t.status === 'skipped');
      const anyFailed = finalTasks.some((t) => t.status === 'failed');
      const dagSummary = summarizeSessionTasks(allFinalNonProposals);
      const dagProgress =
        dagSummary.skipped > 0
          ? `${dagSummary.done}/${dagSummary.total} task(s) (${dagSummary.skipped} skipped)`
          : `${dagSummary.done}/${dagSummary.total} task(s)`;

      let updatedSession: WorkSession;
      let pausedByRetryExhaustion = false;
      let pauseReason: string | undefined;
      if (options.signal?.aborted) {
        updatedSession = this.workSessions.transitionWorkSession(currentSession.id, 'paused', {
          reason: 'Task DAG paused after abort signal',
          actor: 'system',
        }).session;
      } else if (allDone) {
        const verificationSummary = `All ${dagProgress} completed cleanly.`;
        updatedSession = options.enterWaiting
          ? this.workSessions.transitionWorkSession(currentSession.id, 'waiting', {
              verificationSummary,
              reason: 'All tasks completed; awaiting verification',
              actor: 'agent',
            }).session
          : this.workSessions.completeWorkSession(currentSession.id, {
              verificationSummary,
              reason: 'All DAG tasks completed and verified',
              actor: 'agent',
            });
      } else if (anyFailed && maxTaskRetries > 0) {
        const fallbackFailed = finalTasks.find((t) => t.status === 'failed');
        const detail = firstExhaustedDetail ?? {
          ...(fallbackFailed?.key ? { taskKey: fallbackFailed.key } : {}),
          taskTitle: fallbackFailed?.title ?? '任务',
          ...(fallbackFailed?.roleId ? { roleId: fallbackFailed.roleId } : {}),
          attempts: fallbackFailed?.attempts ?? maxTaskAttempts,
          error: fallbackFailed?.error ?? `Task(s) failed: ${failedKeys.join(', ')}`,
        };
        const paused = this.pauseSessionOnRetryExhausted(currentSession, {
          ...detail,
          maxAttempts: maxTaskAttempts,
        });
        updatedSession = paused.session;
        pausedByRetryExhaustion = true;
        pauseReason = paused.pauseReason;
      } else if (anyFailed) {
        const allFailedKeys =
          failedKeys.length > 0
            ? failedKeys
            : finalTasks.filter((t) => t.status === 'failed').map((t) => t.key ?? t.id);
        updatedSession = this.workSessions.transitionWorkSession(currentSession.id, 'failed', {
          reason: `Task(s) failed: ${allFailedKeys.join(', ')}`,
          actor: 'system',
        }).session;
      } else {
        updatedSession = this.workSessions.transitionWorkSession(currentSession.id, 'paused', {
          reason: `Task DAG paused with ${dagProgress} done`,
          actor: 'system',
        }).session;
      }

      if (this.checkpoints && !pausedByRetryExhaustion) {
        const latest = this.store.getLatestSessionCheckpoint(currentSession.id);
        const nextAction =
          updatedSession.status === 'done'
            ? 'All tasks done; summarize delivery.'
            : updatedSession.status === 'waiting'
              ? 'Verify acceptance criteria and complete session.'
              : updatedSession.status === 'failed'
                ? `Inspect failed task(s): ${failedKeys.join(', ')} and retry or reassign worker.`
                : 'Resume remaining tasks from breakpoint.';
        this.checkpoints.saveCheckpoint(currentSession.id, {
          stage: updatedSession.status,
          ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
          ...(latest?.criterion ? { criterion: latest.criterion } : {}),
          decisions: latest?.decisions ?? [],
          blockers: failedKeys.map((k) => {
            const t = finalTasks.find((item) => item.key === k || item.id === k);
            return `[${k}] ${t?.error ?? 'failed'}`;
          }),
          nextAction,
          contextSummary: `Task DAG finished (${updatedSession.status}): ${dagProgress} done.`,
        });
      }

      return {
        session: updatedSession,
        tasks: this.store.listSessionTasks('work_session', currentSession.id),
        failedKeys,
        ...(pausedByRetryExhaustion ? { pausedByRetryExhaustion: true } : {}),
        ...(pauseReason ? { pauseReason } : {}),
      };
    } finally {
      lease.release();
    }
  }

  async retryTask(
    sessionRef: string,
    taskRef: string,
    options?: {
      readonly newBinding?: AgentBinding | null;
      readonly roleId?: SpecialistRoleId | null;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly note?: string | null;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly enforceRetryLimit?: boolean;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<{ readonly task: SessionTask; readonly warnings: readonly string[] }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);

    if (options?.enforceRetryLimit) {
      if (session.status === 'paused') {
        const pauseReason =
          this.getLatestPauseReason(session.id) ||
          `会话 ${session.code} 已暂停，等待用户处理问题并执行 $resume 后继续。`;
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(task.roleId ? { roleId: task.roleId } : {}),
          attempts: task.attempts,
          maxAttempts: MAX_TASK_ATTEMPTS,
          sessionPaused: true,
          pauseReason,
          ...(task.error ? { lastError: task.error } : {}),
        });
      }
      if (task.attempts >= MAX_TASK_ATTEMPTS) {
        const paused = this.pauseSessionOnRetryExhausted(session, {
          ...(task.key ? { taskKey: task.key } : {}),
          taskTitle: task.title,
          ...(task.roleId ? { roleId: task.roleId } : {}),
          attempts: task.attempts,
          maxAttempts: MAX_TASK_ATTEMPTS,
          error: task.error || '已达最大重试次数',
        });
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(task.roleId ? { roleId: task.roleId } : {}),
          attempts: task.attempts,
          maxAttempts: MAX_TASK_ATTEMPTS,
          sessionPaused: true,
          pauseReason: paused.pauseReason,
          ...(task.error ? { lastError: task.error } : {}),
        });
      }
    } else if (
      task.attempts >= MAX_TASK_ATTEMPTS ||
      session.status === 'paused' ||
      session.status === 'failed'
    ) {
      this.resetSessionFailureStreak(session.id);
    }

    const shouldResetUserAttempts =
      !options?.enforceRetryLimit && task.attempts >= MAX_TASK_ATTEMPTS;

    this.store.updateSessionTask(task.id, {
      status: 'pending',
      error: null,
      finishedAt: null,
      ...(shouldResetUserAttempts ? { attempts: 0 } : {}),
      ...(options?.newBinding !== undefined ? { binding: options.newBinding } : {}),
      ...(options?.roleId !== undefined ? { roleId: options.roleId } : {}),
      ...(options?.objective !== undefined && options.objective.trim()
        ? { objective: options.objective.trim() }
        : {}),
      ...(options?.acceptance !== undefined ? { acceptance: options.acceptance.trim() } : {}),
      ...(options?.note !== undefined
        ? { note: options.note === null ? null : options.note.trim() }
        : {}),
    });
    this.emitTasksChanged('work_session', session.id);
    const res = await this.runTask(session.id, task.id, {
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options?.enforceRetryLimit ? { enforceRetryLimit: true, maxRetries: MAX_TASK_RETRIES } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.callbacks ? { callbacks: options.callbacks } : {}),
    });
    const freshSession = this.store.getWorkSessionById(session.id);
    if (
      freshSession &&
      (freshSession.status === 'failed' || freshSession.status === 'paused') &&
      res.task.status === 'done'
    ) {
      const all = this.store.listSessionTasks('work_session', session.id);
      const executable = all.filter((t) => Boolean(t.key || t.objective.trim() || t.roleId || t.binding));
      const hasFailed = executable.some((t) => t.status === 'failed');
      if (!hasFailed) {
        const allDone =
          executable.length > 0 && executable.every((t) => t.status === 'done' || t.status === 'skipped');
        if (allDone) {
          const summary = executable
            .map((t) => `${t.key ?? t.id}: ${t.summary || 'done'}`)
            .join('; ')
            .slice(0, 500);
          if (freshSession.status === 'failed' || freshSession.status === 'paused') {
            this.workSessions.transitionWorkSession(session.id, 'active', {
              reason: `Task ${res.task.key ?? res.task.id} retry succeeded`,
              actor: 'system',
            });
          }
          const latestWs = this.store.getWorkSessionById(session.id) ?? freshSession;
          if (latestWs.policy.verificationMode === 'strict') {
            this.workSessions.transitionWorkSession(session.id, 'waiting', {
              verificationSummary: summary,
              reason: `Task ${res.task.key ?? res.task.id} retry succeeded; awaiting strict verification`,
              actor: 'system',
            });
          } else {
            this.workSessions.completeWorkSession(session.id, {
              verificationSummary: summary,
              reason: `All tasks done after retrying ${res.task.key ?? res.task.id}`,
              actor: 'system',
            });
          }
        } else {
          this.workSessions.transitionWorkSession(session.id, 'active', {
            reason: `Task ${res.task.key ?? res.task.id} retry succeeded`,
            actor: 'system',
          });
        }
      }
    }
    return res;
  }

  async chatWithTaskWorker(
    sessionRef: string,
    taskRef: string,
    input: string,
    options?: {
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
      readonly onAskPermission?: InteractivePermissionPrompt;
    },
  ): Promise<{ readonly task: SessionTask; readonly reply: StoredMessage; readonly warnings: readonly string[] }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const found = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!found) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const task = this.ensureWorkerSession(session, found).task;
    const taskMcp = await this.defaultTaskMcpBridgeProvider?.(session, task);
    const effectiveOnAskPermission =
      this.defaultTaskAskPermissionProvider?.(session, task) ?? options?.onAskPermission;
    const workerSid = task.workerSessionId!;
    let emittedCancel = false;
    const emitTaskCancelled = (reason?: string): void => {
      if (emittedCancel) return;
      emittedCancel = true;
      const latestTask = this.store.getSessionTaskById(task.id) ?? task;
      this.emit({
        kind: 'task_cancelled',
        workSessionId: session.id,
        sessionCode: session.code,
        task: latestTask.workerSessionId ? latestTask : { ...latestTask, workerSessionId: workerSid },
        ...(reason ? { reason } : {}),
      });
    };
    const onSignalAbort = (): void => {
      emitTaskCancelled('Task worker chat aborted by caller');
    };
    options?.signal?.addEventListener('abort', onSignalAbort, { once: true });
    try {
      const res = await this.chat.sendMessage({
        sessionId: workerSid,
        workSessionId: session.id,
        sessionTaskId: task.id,
        sessionCode: session.code,
        ...(task.key ? { taskKey: task.key } : {}),
        agentMode: 'task_worker',
        ...(this.turnDangerGrants ? { turnDangerGrants: this.turnDangerGrants } : {}),
        input,
        ...(task.binding ? { overrideBinding: task.binding } : {}),
        ...(taskMcp?.mcpServers ? { mcpServers: taskMcp.mcpServers } : {}),
        ...(taskMcp?.extraEnvOverrides ? { extraEnvOverrides: taskMcp.extraEnvOverrides } : {}),
        ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onEvent ? { onEvent: options.onEvent } : {}),
        ...(effectiveOnAskPermission ? { onAskPermission: effectiveOnAskPermission } : {}),
      });
      if (options?.signal?.aborted) {
        emitTaskCancelled('Task worker chat aborted by caller');
      }
      return { task: this.store.getSessionTaskById(task.id) ?? task, reply: res.reply, warnings: res.warnings };
    } catch (err) {
      if (isAbortError(err, options?.signal)) {
        emitTaskCancelled(err instanceof Error ? err.message : 'Task worker chat aborted by caller');
      }
      throw err;
    } finally {
      options?.signal?.removeEventListener('abort', onSignalAbort);
    }
  }

  completeTask(sessionRef: string, taskRef: string, summary?: string): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const updated = this.store.updateSessionTask(task.id, {
      status: 'done',
      ...(summary?.trim() ? { summary: summary.trim() } : {}),
      error: null,
      finishedAt: new Date().toISOString(),
    });
    this.emitTasksChanged('work_session', session.id);
    return updated;
  }

  pauseSession(sessionRef: string, reason?: string): WorkSession {
    const session = this.workSessions.getWorkSession(sessionRef);
    const updated = this.workSessions.transitionWorkSession(session.id, 'paused', {
      reason: reason?.trim() || 'Paused by user',
      actor: 'user',
    }).session;
    if (this.checkpoints) {
      const latest = this.store.getLatestSessionCheckpoint(session.id);
      this.checkpoints.saveCheckpoint(session.id, {
        stage: 'paused',
        ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
        ...(latest?.criterion ? { criterion: latest.criterion } : {}),
        decisions: latest?.decisions ?? [],
        blockers: reason?.trim() ? [reason.trim()] : latest?.blockers ?? [],
        nextAction: latest?.nextAction || 'Resume work session from breakpoint.',
        contextSummary: reason?.trim() || 'Paused by user',
      });
    }
    return updated;
  }

  listWorkers(options?: {
    readonly domainSlug?: string;
    readonly sessionRef?: string;
  }): WorkerEntry[] {
    const entries: WorkerEntry[] = [];
    const sessions = options?.sessionRef
      ? [this.workSessions.getWorkSession(options.sessionRef)]
      : this.workSessions.listWorkSessions(options?.domainSlug);

    for (const session of sessions) {
      const tasks = this.store.listSessionTasks('work_session', session.id);
      for (const task of tasks) {
        if (task.taskKind === 'proposal') continue;
        if (!task.workerSessionId && !task.roleId && !task.binding && !task.key) continue;
        entries.push({
          id: task.id,
          role: 'task',
          ...(task.roleId ? { specialistRole: task.roleId } : {}),
          domainId: session.domainId,
          workSessionId: session.id,
          sessionCode: session.code,
          sessionTitle: session.title,
          sessionStatus: session.status,
          taskId: task.id,
          taskKey: task.key ?? task.id,
          taskTitle: task.title,
          status: task.status,
          dependsOn: task.dependsOn,
          ...(task.binding ? { binding: task.binding } : {}),
          effectiveAgentLabel: formatBinding(task.binding),
          attempts: task.attempts,
          ...(task.startedAt ? { startedAt: task.startedAt } : {}),
          ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
          ...(task.summary ? { summary: task.summary } : {}),
          ...(task.error ? { error: task.error } : {}),
        });
      }
    }

    if (this.delegations && !options?.sessionRef) {
      const delegs = this.delegations.listDelegations({
        ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
        limit: 30,
      });
      for (const d of delegs) {
        const ws = d.workSessionId ? this.store.getWorkSessionById(d.workSessionId) : undefined;
        entries.push({
          id: d.id,
          role: 'delegation',
          specialistRole: d.roleId,
          delegationId: d.id,
          delegationMode: d.mode,
          domainId: d.domainId,
          ...(d.workSessionId ? { workSessionId: d.workSessionId } : {}),
          sessionCode: ws?.code ?? 'MAIN',
          sessionTitle: ws?.title ?? 'Main',
          sessionStatus: ws?.status ?? 'active',
          taskTitle: d.prompt.replace(/\s+/gu, ' ').trim().slice(0, 72),
          status: d.status,
          dependsOn: [],
          effectiveAgentLabel: d.bindingLabel,
          attempts: 1,
          startedAt: d.startedAt,
          ...(d.finishedAt ? { finishedAt: d.finishedAt } : {}),
          ...(d.resultSummary ? { summary: d.resultSummary } : {}),
          ...(d.error ? { error: d.error } : {}),
        });
      }
    }

    return entries;
  }
}

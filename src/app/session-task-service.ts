import crypto from 'node:crypto';
import path from 'node:path';
import type { HarnessEvent, HarnessUsage } from 'harnix';
import { z } from 'zod';
import type { AgentExecutionPort, InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import { isWorkSessionWriteGatedForStore } from '../adapters/ipc/ipc-scope-policy.js';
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
  captureTaskHandoffEvidence,
  evaluateUpstreamHandoffs,
  formatUpstreamHandoffLines,
  isIndependentReviewTask,
  type CapturedTaskHandoff,
  type EvaluatedUpstreamHandoff,
} from '../domain/artifact-handoff.js';
import {
  compareContextReuseStrategies,
  extractContextFilePathsFromTask,
  selectWorkerContextStrategy,
  type ContextReuseCandidateInput,
  type ContextReuseDecision,
  type ContextReuseMode,
  type ContextReuseStrategyComparison,
  type RankedContextCandidate,
} from '../domain/context-reuse-selector.js';
import {
  DEFAULT_EFFICIENCY_FLAGS,
  resolveArtifactHandoffEnabled,
  resolveAsyncRetryEnabled,
  resolveCompactToolsEnabled,
  resolveContextBudgetEnabled,
  resolveDynamicBackfillEnabled,
  resolvePromptSlimEnabled,
  resolveShortTaskFastPathEnabled,
  resolveSmartContextReuseEnabled,
  resolveToolSchemaSlimEnabled,
  type EfficiencyFlags,
} from '../domain/efficiency-flags.js';
import { isReadOnlyRole } from '../domain/roles.js';
import { inspectWorkspaceFileVersion } from '../domain/symbol-reader.js';
import {
  evaluateWorkerOutcome,
  extractReviewVerdictAndFindings,
  isMutatingDeniedPermission,
  type ReviewVerdict,
  type WorkerOutcomeDecision,
  type WorkerOutcomeErrorCategory,
  type WorkerToolExecutionRecord,
} from '../domain/task-outcome-evaluator.js';
import { buildTestWritingContextBlock } from '../domain/test-writing-brief.js';
import {
  detectExternalSideEffect,
  extractStructuredFailureEvidence,
  formatFailureEvidenceForBrief,
  formatToolCompletedOutput,
  type StructuredFailureEvidence,
} from '../domain/tool-error-summary.js';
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
  isClosedWorkSessionStatus,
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
import { sliceScopedTaskAssistantOutput } from '../domain/verification-gate.js';
import type { AgentService } from './agent-service.js';
import { isReadOnlyGateDenialReason, type ChatService, type SendMessageOptions } from './chat-service.js';
import type { CheckpointService } from './checkpoint-service.js';
import type { DelegationService } from './delegation-service.js';
import type { RuntimeErrorLogger } from './issue-log-service.js';
import type { KnowledgeRetrievalService } from './knowledge-retrieval-service.js';
import { runChatWithPermissionRecovery } from './permission-recovery.js';
import type { RoleService } from './role-service.js';
import {
  parseStandardCheckFromTask,
  PartialRerunSideEffectBlockedError,
  StandardCheckExecutor,
  type PartialRerunExecutionResult,
  type PartialRerunPlan,
  type StandardCheckExecutionResult,
  type StandardCheckProcessRunner,
  type StandardCheckSpec,
} from './standard-check-executor.js';
import {
  TaskDispatchManager,
  type CompactTaskCompletedDeltaItem,
  type CompactTaskWaitResult,
  type DynamicDispatchControls,
  type PendingYieldWait,
  type RegisterYieldWaitResult,
  type RetryIdempotencyRecord,
  type TaskDispatchResult,
  type TaskRetryDispatchResult,
  type TaskWaitOptions,
  type TaskWaitResult,
  type YieldWaitAcceptedResult,
} from './task-dispatch-manager.js';
import {
  applyUsageToLiveStream,
  type WorkSessionLiveStream,
  type WorkSessionLiveTool,
} from './work-session-runner.js';
import { VerificationGateError, type WorkSessionService } from './work-session-service.js';
import type { WorktreeService } from './worktree-service.js';

export {
  compareContextReuseStrategies,
  PartialRerunSideEffectBlockedError,
  selectWorkerContextStrategy,
};

export type {
  CapturedTaskHandoff,
  CompactTaskCompletedDeltaItem,
  CompactTaskWaitResult,
  ContextReuseCandidateInput,
  ContextReuseDecision,
  ContextReuseMode,
  ContextReuseStrategyComparison,
  EvaluatedUpstreamHandoff,
  PartialRerunExecutionResult,
  PartialRerunPlan,
  PendingYieldWait,
  RankedContextCandidate,
  RegisterYieldWaitResult,
  RetryIdempotencyRecord,
  StandardCheckExecutionResult,
  StandardCheckProcessRunner,
  StandardCheckSpec,
  StructuredFailureEvidence,
  TaskDispatchResult,
  TaskRetryDispatchResult,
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
const WORKER_BRIEF_GOAL_MAX_CHARS_BUDGETED = 600;
const WORKER_BRIEF_PLAN_MAX_CHARS_BUDGETED = 900;
const WORKER_BRIEF_KNOWLEDGE_MAX_CHARS_BUDGETED = 450;
const WORKER_BRIEF_SUPPLEMENTAL_MAX_CHARS_BUDGETED = 1400;
export const WORKER_BRIEF_CONTEXT_BUDGET_CHARS = 3600;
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

export class WorkerOutcomeFailureError extends Error {
  readonly code = 'WORKER_OUTCOME_FAILED';
  readonly errorCategory: WorkerOutcomeErrorCategory;
  readonly taskKey: string;
  readonly hasExternalSideEffect: boolean;
  readonly sideEffectReason?: string;

  constructor(info: {
    readonly message: string;
    readonly errorCategory: WorkerOutcomeErrorCategory;
    readonly taskKey: string;
    readonly hasExternalSideEffect: boolean;
    readonly sideEffectReason?: string;
  }) {
    super(info.message);
    this.name = 'WorkerOutcomeFailureError';
    this.errorCategory = info.errorCategory;
    this.taskKey = info.taskKey;
    this.hasExternalSideEffect = info.hasExternalSideEffect;
    if (info.sideEffectReason) this.sideEffectReason = info.sideEffectReason;
  }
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

export class TaskRetryConflictError extends Error {
  readonly code = 'TASK_RETRY_CONFLICT';
  readonly sessionCode: string;
  readonly taskKey?: string;
  readonly requestId?: string;
  readonly activeRunId?: string;

  constructor(info: {
    readonly sessionCode: string;
    readonly taskKey?: string;
    readonly requestId?: string;
    readonly activeRunId?: string;
    readonly message: string;
  }) {
    super(info.message);
    this.name = 'TaskRetryConflictError';
    this.sessionCode = info.sessionCode;
    if (info.taskKey) this.taskKey = info.taskKey;
    if (info.requestId) this.requestId = info.requestId;
    if (info.activeRunId) this.activeRunId = info.activeRunId;
  }
}

export interface DispatchRetryTaskOptions {
  readonly requestId?: string;
  readonly newBinding?: AgentBinding | null;
  readonly roleId?: SpecialistRoleId | null;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly note?: string | null;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly enforceRetryLimit?: boolean;
  readonly relatedFiles?: readonly string[];
  readonly allowSideEffectReplay?: boolean;
  readonly callbacks?: TaskRunCallbacks;
}

function buildRetryRequestFingerprint(options?: DispatchRetryTaskOptions): string {
  const normalizedObjective =
    options?.objective !== undefined && options.objective.trim()
      ? options.objective.trim()
      : undefined;
  const normalizedAcceptance =
    options?.acceptance !== undefined ? options.acceptance.trim() : undefined;
  const normalizedNote =
    options?.note === undefined
      ? undefined
      : options.note === null
        ? null
        : options.note.trim();
  const normalizedBinding =
    options?.newBinding === undefined
      ? undefined
      : options.newBinding === null
        ? null
        : bindingFingerprint(options.newBinding);
  return JSON.stringify({
    roleId: options?.roleId,
    newBinding: normalizedBinding,
    objective: normalizedObjective,
    acceptance: normalizedAcceptance,
    note: normalizedNote,
    permissionMode: options?.permissionMode,
    reasoningEffort: options?.reasoningEffort,
  });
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
  /** Phase 5 Q1 (P1-5): explicit user opt-in to supersede & replay a side-effecting failed/blocked task. */
  readonly allowSideEffectReplay?: boolean;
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
  /** Phase 5 Q1 (P1-5): explicit user opt-in to supersede & replay a side-effecting failed/blocked task. */
  readonly allowSideEffectReplay?: boolean;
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
      readonly kind: 'task_blocked';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly reason: string;
      readonly errorCategory?: WorkerOutcomeErrorCategory;
    }
  | {
      readonly kind: 'task_cancelled';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly reason?: string;
      /** False when emitted eagerly on AbortSignal before ChatService settles and persists partial progress. */
      readonly settled?: boolean;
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

export interface TaskLiveView {
  readonly taskId: string;
  readonly taskKey?: string;
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly workerSessionId: string;
  readonly userInput: string;
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly activeToolName?: string;
  readonly waitingApproval: boolean;
  readonly stream: WorkSessionLiveStream;
}

interface ActiveTaskLiveState {
  readonly view: {
    readonly taskId: string;
    readonly taskKey?: string;
    readonly workSessionId: string;
    readonly sessionCode: string;
    readonly workerSessionId: string;
    readonly userInput: string;
    readonly startedAt: number;
    lastActivityAt: number;
    activeToolName?: string;
    waitingApproval: boolean;
    readonly stream: WorkSessionLiveStream;
  };
  readonly toolById: Map<string, WorkSessionLiveTool>;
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
  readonly error?: string;
  readonly errorCategory?: WorkerOutcomeErrorCategory;
  readonly missingItems?: readonly string[];
  readonly reviewVerdict?: ReviewVerdict;
  readonly blockingFindings?: readonly string[];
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
  readonly errorCategory?: WorkerOutcomeErrorCategory;
  readonly missingItems?: readonly string[];
  readonly reviewVerdict?: ReviewVerdict;
  readonly blockingFindings?: readonly string[];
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
  /** Phase 3 B6: indicates dynamic backfill scheduling was active for this wave. */
  readonly dynamicBackfillUsed?: boolean;
  /** Phase 3 B6: task keys started via dynamic slot backfill while peer task(s) were still running. */
  readonly backfilledKeys?: readonly string[];
  /** Phase 3 B6: reason dynamic backfill stopped early (task failure, session pause, or cancel). */
  readonly backfillStoppedReason?: 'task_failed' | 'session_paused' | 'cancelled';
}

export type TaskWaveRunResult = TaskWaveResult;

export interface TaskRunCallbacks {
  readonly onDirectStart?: (session: WorkSession) => void;
  readonly onDirectEvent?: (session: WorkSession, event: HarnessEvent) => void | Promise<void>;
  readonly onTaskStart?: (task: SessionTask, agentRef: string, model?: string) => void;
  readonly onTaskEvent?: (task: SessionTask, event: HarnessEvent) => void | Promise<void>;
  readonly onTaskFinish?: (task: SessionTask, warnings: readonly string[]) => void;
  readonly onTaskBlocked?: (task: SessionTask, reason: string) => void;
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

export interface ContextReuseModeObservationBucket {
  readonly runs: number;
  readonly measuredRuns: number;
  readonly unmeasuredRuns: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly readFileToolCalls: number;
}

export interface ContextReuseStats {
  readonly totalDecisions: number;
  readonly continueCount: number;
  readonly compactHandoffCount: number;
  readonly freshCount: number;
  readonly explicitReuseCount: number;
  readonly missingMetricsFallbackCount: number;
  readonly reorderedOverMruCount: number;
  readonly staleArtifactAvoidedCount: number;
  readonly crossBatchThresholdRotatedCount: number;
  readonly estimatedColdStartTokensTotal: number;
  readonly estimatedWarmCacheReadTokensTotal: number;
  readonly observedByMode: Readonly<Record<ContextReuseMode, ContextReuseModeObservationBucket>>;
}

export const DEFAULT_TASK_PREFLIGHT_TIMEOUT_MS = 1200;

export interface SessionTaskServiceOptions {
  readonly instanceToken?: string;
  readonly staleLeaseTtlMs?: number;
  readonly worktrees?: WorktreeService;
  readonly bridge?: AgentExecutionPort;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly knowledgeRetrieval?: KnowledgeRetrievalService;
  readonly efficiencyFlags?: EfficiencyFlags;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly asyncRetryEnabled?: boolean;
  readonly compactToolsEnabled?: boolean;
  readonly artifactHandoffEnabled?: boolean;
  readonly standardCheckEnabled?: boolean;
  readonly incrementalVerifyEnabled?: boolean;
  readonly partialRerunEnabled?: boolean;
  readonly dynamicBackfillEnabled?: boolean;
  readonly smartContextReuseEnabled?: boolean;
  readonly shortTaskFastPathEnabled?: boolean;
  readonly preflightTimeoutMs?: number;
  readonly standardCheckProcessRunner?: StandardCheckProcessRunner;
  readonly issueLog?: RuntimeErrorLogger;
}

export interface TaskConcurrencyProfile {
  readonly isReadOnly: boolean;
  readonly unclearScope: boolean;
  readonly touchedPaths: readonly string[];
  readonly writePaths: readonly string[];
}

const UNCLEAR_SCOPE_RE =
  /\b(?:unknown\s+scope|unclear\s+scope|tbd|to\s+be\s+determined|whole\s+repo(?:sitory)?|entire\s+codebase)\b|范围不明|范围未定|待定|全仓改动/iu;

const TASK_SCOPE_PATH_RE =
  /(?:^|[\s"'`(\[,;:])(\.?\/?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._*-]*|[A-Za-z0-9._-]+\.(?:[cm]?[jt]sx?|json|ya?ml|md|go|py|rs|css|scss|html|sql|sh|toml))(?=$|[\s"'`)\],;:])/gu;

function extractTaskScopePaths(
  task: Pick<SessionTask, 'title' | 'objective' | 'acceptance' | 'note'>,
): string[] {
  const text = [task.objective, task.acceptance, task.note ?? '', task.title]
    .filter(Boolean)
    .join('\n');
  // Strip URLs so host/path segments aren't misread as workspace paths
  const withoutUrls = text.replace(/https?:\/\/[^\s"'`)\]]+/giu, ' ');
  const found = new Set<string>();
  TASK_SCOPE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TASK_SCOPE_PATH_RE.exec(withoutUrls)) !== null) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (/^v?\d+(?:\.\d+)+$/iu.test(raw)) continue;
    const normalized = raw
      .replace(/\\/gu, '/')
      .replace(/^\.\//u, '')
      .replace(/\/+$/u, '');
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
      continue;
    }
    found.add(normalized);
  }
  return Array.from(found).sort();
}

function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Classifies a SessionTask's concurrency & dynamic-backfill safety profile (Phase 3 B6):
 * - Identifies whether the task is strictly read-only.
 * - Extracts referenced workspace paths for write-conflict detection.
 * - Flags unclear scope (empty/TBD/unknown-scope objective or write-capable task with no target paths).
 */
export function classifyTaskForDynamicBackfill(
  task: Pick<SessionTask, 'title' | 'objective' | 'acceptance' | 'note' | 'roleId' | 'binding' | 'taskKind' | 'stepId'>,
): TaskConcurrencyProfile {
  const effectiveRoleId: SpecialistRoleId | undefined =
    task.roleId ??
    (!task.binding
      ? inferDefaultSpecialistRole({
          title: task.title,
          objective: task.objective,
          ...(task.taskKind ? { taskKind: task.taskKind } : {}),
          ...(task.stepId ? { stepId: task.stepId } : {}),
        })
      : undefined);

  const isReadOnly = Boolean(
    (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
      task.binding?.permissionMode === 'readonly' ||
      parseStandardCheckFromTask(task).kind === 'matched',
  );

  const touchedPaths = extractTaskScopePaths(task);
  const scopeText = `${task.title ?? ''} ${task.objective ?? ''} ${task.note ?? ''}`;
  const hasExplicitUnclearMarker = !task.objective.trim() || UNCLEAR_SCOPE_RE.test(scopeText);
  const unclearScope = hasExplicitUnclearMarker || (!isReadOnly && touchedPaths.length === 0);

  return {
    isReadOnly,
    unclearScope,
    touchedPaths,
    writePaths: isReadOnly ? [] : touchedPaths,
  };
}

/**
 * Returns true if starting `candidate` while `activeProfiles` are owned/in-flight would violate
 * B6 concurrency safety invariants (shared write path or unclear scope serialization).
 */
export function hasConcurrencyConflictWithActive(
  candidate: TaskConcurrencyProfile,
  activeProfiles: readonly TaskConcurrencyProfile[],
): boolean {
  if (activeProfiles.length === 0) return false;
  if (candidate.unclearScope) return true;
  for (const active of activeProfiles) {
    if (active.unclearScope) return true;
    if (!candidate.isReadOnly) {
      // Candidate writes: conflict if active touches overlapping path or active has unknown read/write scope
      if (active.touchedPaths.length === 0) return true;
      for (const wp of candidate.writePaths) {
        if (active.touchedPaths.some((ap) => pathsOverlap(wp, ap))) {
          return true;
        }
      }
    } else if (!active.isReadOnly) {
      // Active writes while candidate reads: conflict if candidate paths are unspecified or overlap active write paths
      if (candidate.touchedPaths.length === 0) return true;
      for (const ap of active.writePaths) {
        if (candidate.touchedPaths.some((cp) => pathsOverlap(ap, cp))) {
          return true;
        }
      }
    }
  }
  return false;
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
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;
  private readonly asyncRetryEnabledOverride: boolean | undefined;
  private readonly compactToolsEnabledOverride: boolean | undefined;
  private readonly artifactHandoffEnabledOverride: boolean | undefined;
  private readonly dynamicBackfillEnabledOverride: boolean | undefined;
  private readonly smartContextReuseEnabledOverride: boolean | undefined;
  private readonly shortTaskFastPathEnabledOverride: boolean | undefined;
  private readonly preflightTimeoutMs: number;
  private checkpoints: CheckpointService | undefined;
  private defaultTaskMcpBridgeProvider: TaskMcpBridgeProvider | undefined;
  private defaultWorkSessionMcpBridgeProvider: WorkSessionMcpBridgeProvider | undefined;
  private defaultTaskAskPermissionProvider: TaskAskPermissionProvider | undefined;
  private readonly listeners = new Set<(event: SessionTaskServiceEvent) => void>();
  private readonly consecutiveFailuresBySession = new Map<string, number>();
  private readonly dispatchManager = new TaskDispatchManager();
  private readonly activeWorkerSessionIds = new Set<string>();
  private readonly activeTaskByWorkerSession = new Map<string, string>();
  private readonly activeTaskLiveByTaskId = new Map<string, ActiveTaskLiveState>();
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
  private readonly workerSessionWorktreeById = new Map<string, string>();
  private readonly workerSessionRoleById = new Map<string, SpecialistRoleId | undefined>();
  private readonly workerSessionBatchIdById = new Map<string, string>();
  private readonly lastContextReuseDecisionByTaskId = new Map<string, ContextReuseDecision>();
  private readonly taskHandoffEvidenceByTaskId = new Map<string, CapturedTaskHandoff>();
  private readonly taskFailureEvidenceByTaskId = new Map<string, StructuredFailureEvidence>();
  private readonly taskOutcomeByTaskId = new Map<string, WorkerOutcomeDecision>();
  private readonly issueLog: RuntimeErrorLogger | undefined;
  private readonly standardCheckExecutor: StandardCheckExecutor;
  private readonly autoReuseStats = {
    checked: 0,
    skippedOverThreshold: 0,
    fallbackMissingContextTokens: 0,
    rotatedToNewWorker: 0,
    reusedAlternateCandidate: 0,
  };
  private readonly contextReuseStats = {
    totalDecisions: 0,
    continueCount: 0,
    compactHandoffCount: 0,
    freshCount: 0,
    explicitReuseCount: 0,
    missingMetricsFallbackCount: 0,
    reorderedOverMruCount: 0,
    staleArtifactAvoidedCount: 0,
    crossBatchThresholdRotatedCount: 0,
    estimatedColdStartTokensTotal: 0,
    estimatedWarmCacheReadTokensTotal: 0,
    observedByMode: {
      continue: {
        runs: 0,
        measuredRuns: 0,
        unmeasuredRuns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        readFileToolCalls: 0,
      },
      compact_handoff: {
        runs: 0,
        measuredRuns: 0,
        unmeasuredRuns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        readFileToolCalls: 0,
      },
      fresh: {
        runs: 0,
        measuredRuns: 0,
        unmeasuredRuns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        readFileToolCalls: 0,
      },
    },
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
    this.envOverride = options.env;
    this.asyncRetryEnabledOverride = options.asyncRetryEnabled;
    this.compactToolsEnabledOverride = options.compactToolsEnabled;
    this.artifactHandoffEnabledOverride = options.artifactHandoffEnabled;
    this.dynamicBackfillEnabledOverride = options.dynamicBackfillEnabled;
    this.smartContextReuseEnabledOverride = options.smartContextReuseEnabled;
    this.shortTaskFastPathEnabledOverride = options.shortTaskFastPathEnabled;
    this.preflightTimeoutMs =
      options.preflightTimeoutMs !== undefined
        ? Math.max(10, Math.trunc(options.preflightTimeoutMs))
        : DEFAULT_TASK_PREFLIGHT_TIMEOUT_MS;
    this.issueLog = options.issueLog;
    this.standardCheckExecutor = new StandardCheckExecutor({
      ...(options.env ? { env: options.env } : {}),
      ...(options.standardCheckEnabled !== undefined
        ? { standardCheckEnabled: options.standardCheckEnabled }
        : {}),
      ...(options.incrementalVerifyEnabled !== undefined
        ? { incrementalVerifyEnabled: options.incrementalVerifyEnabled }
        : {}),
      ...(options.partialRerunEnabled !== undefined
        ? { partialRerunEnabled: options.partialRerunEnabled }
        : {}),
      ...(options.standardCheckProcessRunner
        ? { processRunner: options.standardCheckProcessRunner }
        : {}),
      ...(options.issueLog ? { issueLog: options.issueLog } : {}),
    });
  }

  getEfficiencyFlags(): EfficiencyFlags {
    return this.efficiencyFlags;
  }

  isAsyncRetryEnabled(): boolean {
    return resolveAsyncRetryEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.asyncRetryEnabledOverride !== undefined
        ? { override: this.asyncRetryEnabledOverride }
        : {}),
    });
  }

  isCompactToolsEnabled(): boolean {
    return resolveCompactToolsEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.compactToolsEnabledOverride !== undefined
        ? { override: this.compactToolsEnabledOverride }
        : {}),
    });
  }

  isPromptSlimEnabled(): boolean {
    return resolvePromptSlimEnabled(this.envOverride ? { env: this.envOverride } : undefined);
  }

  isContextBudgetEnabled(): boolean {
    return resolveContextBudgetEnabled(this.envOverride ? { env: this.envOverride } : undefined);
  }

  isShortTaskFastPathEnabled(): boolean {
    return resolveShortTaskFastPathEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.shortTaskFastPathEnabledOverride !== undefined
        ? { override: this.shortTaskFastPathEnabledOverride }
        : {}),
    });
  }

  private async resolveOptionalBridgeWithBudget<T>(
    provider: (() => Promise<T | undefined> | T | undefined) | undefined,
    requireBridge: boolean,
  ): Promise<T | undefined> {
    if (!provider) return undefined;
    const raw = provider();
    if (!raw || typeof (raw as PromiseLike<T | undefined>).then !== 'function') {
      return raw as T | undefined;
    }
    if (requireBridge || !this.isShortTaskFastPathEnabled()) {
      return await raw;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve(raw).catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), this.preflightTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  isToolSchemaSlimEnabled(): boolean {
    return resolveToolSchemaSlimEnabled(this.envOverride ? { env: this.envOverride } : undefined);
  }

  isArtifactHandoffEnabled(): boolean {
    return resolveArtifactHandoffEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.artifactHandoffEnabledOverride !== undefined
        ? { override: this.artifactHandoffEnabledOverride }
        : {}),
    });
  }

  isStandardCheckEnabled(): boolean {
    return this.standardCheckExecutor.isStandardCheckEnabled();
  }

  isIncrementalVerifyEnabled(): boolean {
    return this.standardCheckExecutor.isIncrementalVerifyEnabled();
  }

  isPartialRerunEnabled(): boolean {
    return this.standardCheckExecutor.isPartialRerunEnabled();
  }

  isDynamicBackfillEnabled(): boolean {
    return resolveDynamicBackfillEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.dynamicBackfillEnabledOverride !== undefined
        ? { override: this.dynamicBackfillEnabledOverride }
        : {}),
    });
  }

  isSmartContextReuseEnabled(): boolean {
    return resolveSmartContextReuseEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.smartContextReuseEnabledOverride !== undefined
        ? { override: this.smartContextReuseEnabledOverride }
        : {}),
    });
  }

  getStandardCheckExecutor(): StandardCheckExecutor {
    return this.standardCheckExecutor;
  }

  getTaskFailureEvidence(
    sessionRef: string,
    taskRef: string,
  ): StructuredFailureEvidence | undefined {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) return undefined;
    return this.taskFailureEvidenceByTaskId.get(task.id);
  }

  async executePartialRerun(
    sessionRef: string,
    options: {
      readonly originalSpec: StandardCheckSpec;
      readonly failureOutput?: string;
      readonly failureEvidence?: StructuredFailureEvidence;
      readonly originalCommand?: string;
      readonly taskObjective?: string;
      readonly relatedFiles?: readonly string[];
      readonly diffFiles?: readonly string[];
      readonly logRefId?: string;
      readonly logPath?: string;
      readonly partialRerunEnabled?: boolean;
      readonly permissionMode?: PermissionMode;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly onAskPermission?: InteractivePermissionPrompt;
      readonly signal?: AbortSignal;
      readonly toolVersionOverride?: string;
    },
  ): Promise<PartialRerunExecutionResult> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const effectiveWorkspaceRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options.permissionMode,
    );
    return this.standardCheckExecutor.executePartialRerun(
      {
        originalSpec: options.originalSpec,
        ...(options.failureOutput !== undefined ? { failureOutput: options.failureOutput } : {}),
        ...(options.failureEvidence ? { failureEvidence: options.failureEvidence } : {}),
        ...(options.originalCommand ? { originalCommand: options.originalCommand } : {}),
        ...(options.taskObjective ? { taskObjective: options.taskObjective } : {}),
        ...(options.relatedFiles ? { relatedFiles: options.relatedFiles } : {}),
        ...(options.diffFiles ? { diffFiles: options.diffFiles } : {}),
        ...(options.logRefId ? { logRefId: options.logRefId } : {}),
        ...(options.logPath ? { logPath: options.logPath } : {}),
        ...(options.partialRerunEnabled !== undefined
          ? { partialRerunEnabled: options.partialRerunEnabled }
          : {}),
      },
      {
        workSessionId: session.id,
        domainId: session.domainId,
        workspaceRoot: effectiveWorkspaceRoot,
        permissionMode: effectivePermissionMode,
        ...(options.effectiveRoleId ? { effectiveRoleId: options.effectiveRoleId } : {}),
        isWorkspaceReadOnly: isWorkSessionWriteGatedForStore(this.store, session.id),
        ...(this.turnDangerGrants ? { turnDangerGrants: this.turnDangerGrants } : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.toolVersionOverride
          ? { toolVersionOverride: options.toolVersionOverride }
          : {}),
      },
    );
  }

  async executeStandardCheck(
    sessionRef: string,
    spec: StandardCheckSpec,
    options: {
      readonly permissionMode?: PermissionMode;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly onAskPermission?: InteractivePermissionPrompt;
      readonly signal?: AbortSignal;
      readonly toolVersionOverride?: string;
    } = {},
  ): Promise<StandardCheckExecutionResult> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const effectiveWorkspaceRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options.permissionMode,
    );
    return this.standardCheckExecutor.execute(spec, {
      workSessionId: session.id,
      domainId: session.domainId,
      workspaceRoot: effectiveWorkspaceRoot,
      permissionMode: effectivePermissionMode,
      ...(options.effectiveRoleId ? { effectiveRoleId: options.effectiveRoleId } : {}),
      isWorkspaceReadOnly: isWorkSessionWriteGatedForStore(this.store, session.id),
      ...(this.turnDangerGrants ? { turnDangerGrants: this.turnDangerGrants } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.toolVersionOverride ? { toolVersionOverride: options.toolVersionOverride } : {}),
    });
  }

  getTaskOutcomeDecision(taskId: string): WorkerOutcomeDecision | undefined {
    return this.taskOutcomeByTaskId.get(taskId);
  }

  getCapturedTaskHandoff(
    taskId: string,
    expected?: { readonly workSessionId?: string; readonly domainId?: string },
  ): CapturedTaskHandoff | undefined {
    const rec = this.taskHandoffEvidenceByTaskId.get(taskId);
    if (!rec) return undefined;
    if (expected?.domainId && rec.domainId !== expected.domainId) return undefined;
    if (expected?.workSessionId && rec.workSessionId !== expected.workSessionId) return undefined;
    return rec;
  }

  getAutoReuseThresholdStats(): AutoReuseThresholdStats {
    return { ...this.autoReuseStats };
  }

  getContextReuseStats(): ContextReuseStats {
    return {
      ...this.contextReuseStats,
      observedByMode: {
        continue: { ...this.contextReuseStats.observedByMode.continue },
        compact_handoff: { ...this.contextReuseStats.observedByMode.compact_handoff },
        fresh: { ...this.contextReuseStats.observedByMode.fresh },
      },
    };
  }

  getLastContextReuseDecision(taskId: string): ContextReuseDecision | undefined {
    return this.lastContextReuseDecisionByTaskId.get(taskId);
  }

  /**
   * Returns the latest completed non-externalContext run's explicit `contextTokens` and
   * `contextWindow` for a worker session. Never infers or falls back to cumulative `totalTokens`
   * or `inputTokens + outputTokens`.
   */
  getLatestTrustedContextMetrics(workerSessionId: string): {
    readonly contextTokens?: number;
    readonly contextWindow?: number;
  } {
    const runs = this.store.listRunsBySession(workerSessionId, 20);
    for (const run of runs) {
      if (run.status !== 'completed') continue;
      if (run.agentRef.startsWith('council:')) continue;
      if (run.usage?.externalContext === true) continue;
      const ctx = run.usage?.contextTokens;
      const win = run.usage?.contextWindow;
      const contextTokens =
        typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0 ? Math.round(ctx) : undefined;
      const contextWindow =
        typeof win === 'number' && Number.isFinite(win) && win > 0 ? Math.round(win) : undefined;
      return {
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
    }
    return {};
  }

  /**
   * Returns the latest completed non-externalContext run's explicit `contextTokens` for a worker
   * session. Never infers or falls back to cumulative `totalTokens` or `inputTokens + outputTokens`.
   */
  getLatestTrustedContextTokens(workerSessionId: string): number | undefined {
    return this.getLatestTrustedContextMetrics(workerSessionId).contextTokens;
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

  isTaskRunning(taskId: string): boolean {
    if (this.activeTaskLiveByTaskId.has(taskId)) return true;
    for (const activeTaskId of this.activeTaskByWorkerSession.values()) {
      if (activeTaskId === taskId) return true;
    }
    return false;
  }

  getTaskLiveView(taskId: string): TaskLiveView | undefined {
    const active = this.activeTaskLiveByTaskId.get(taskId);
    if (!active) return undefined;
    return {
      taskId: active.view.taskId,
      ...(active.view.taskKey ? { taskKey: active.view.taskKey } : {}),
      workSessionId: active.view.workSessionId,
      sessionCode: active.view.sessionCode,
      workerSessionId: active.view.workerSessionId,
      userInput: active.view.userInput,
      startedAt: active.view.startedAt,
      lastActivityAt: active.view.lastActivityAt,
      ...(active.view.activeToolName ? { activeToolName: active.view.activeToolName } : {}),
      waitingApproval: active.view.waitingApproval,
      stream: active.view.stream,
    };
  }

  private applyTaskLiveEvent(taskId: string, event: HarnessEvent): void {
    const active = this.activeTaskLiveByTaskId.get(taskId);
    if (!active) return;
    const { view } = active;
    const { stream } = view;
    view.lastActivityAt = Date.now();

    if (event.type === 'text.delta') {
      stream.text += event.text;
      stream.suspectedStuck = false;
      stream.livenessNote = undefined;
      return;
    }

    if (event.type === 'thought.delta') {
      stream.thinking += event.text;
      stream.suspectedStuck = false;
      stream.livenessNote = undefined;
      return;
    }

    if (event.type === 'tool.started') {
      const tool: WorkSessionLiveTool = {
        id: event.toolCallId,
        name: event.toolName,
        ...(event.title ? { title: event.title } : {}),
        ...(event.input !== undefined ? { input: event.input } : {}),
        status: 'running',
        startedAt: Date.now(),
      };
      active.toolById.set(event.toolCallId, tool);
      stream.tools.push(tool);
      view.activeToolName = event.title ? `${event.toolName}(${event.title})` : event.toolName;
      stream.suspectedStuck = false;
      stream.livenessNote = undefined;
      return;
    }

    if (event.type === 'tool.updated') {
      const tool = active.toolById.get(event.toolCallId);
      if (tool) {
        if (event.title) tool.title = event.title;
        if (event.output !== undefined) {
          const outText =
            typeof event.output === 'string' ? event.output : JSON.stringify(event.output);
          if (outText) {
            tool.output = `${tool.output ?? ''}${outText}`.slice(-1200);
          }
        }
      }
      return;
    }

    if (event.type === 'tool.completed') {
      const tool = active.toolById.get(event.toolCallId);
      if (tool) {
        tool.status = event.isError ? 'error' : 'ok';
        tool.durationMs = Date.now() - tool.startedAt;
        if (event.content) {
          tool.output = formatToolCompletedOutput(event.content, {
            isError: event.isError,
            toolName: tool.name,
          });
        }
      }
      const stillRunning = [...active.toolById.values()].filter((t) => t.status === 'running');
      const tail = stillRunning[stillRunning.length - 1];
      if (tail) {
        view.activeToolName = tail.title ? `${tail.name}(${tail.title})` : tail.name;
      } else {
        delete view.activeToolName;
      }
      return;
    }

    if (event.type === 'usage.updated') {
      applyUsageToLiveStream(stream, event.usage);
      return;
    }

    if (event.type === 'permission.requested') {
      view.waitingApproval = true;
      return;
    }

    if (event.type === 'permission.resolved') {
      view.waitingApproval = false;
      if (event.decision.outcome === 'deny') {
        const matched =
          active.toolById.get(event.requestId) ??
          [...active.toolById.values()]
            .reverse()
            .find((t) => t.status === 'running' || !t.deniedReason);
        if (matched) {
          matched.deniedReason = event.decision.reason ?? 'denied';
          matched.status = 'error';
        }
      }
      return;
    }

    if (event.type === 'plan.updated') {
      stream.planEntries = event.entries;
      return;
    }

    if (event.type === 'agent.liveness') {
      const suspicious =
        event.liveness.status === 'suspected_stuck' || Boolean(event.liveness.waitingForInput);
      stream.livenessNote =
        event.liveness.status === 'active'
          ? undefined
          : (event.liveness.message ?? 'ACP agent active');
      stream.suspectedStuck = suspicious ? true : false;
      return;
    }

    if (event.type === 'run.started') {
      stream.livenessNote = undefined;
      stream.suspectedStuck = false;
      return;
    }

    if (event.type === 'run.completed') {
      stream.livenessNote = undefined;
      stream.suspectedStuck = false;
      if (event.result.usage) {
        applyUsageToLiveStream(stream, event.result.usage);
      }
      return;
    }

    if (event.type === 'run.failed') {
      stream.livenessNote = undefined;
      stream.suspectedStuck = false;
      stream.status = 'error';
      stream.errorMessage = event.error.message;
      return;
    }

    const raw = event as {
      readonly type?: string;
      readonly text?: unknown;
      readonly message?: unknown;
    };
    if (raw.type === 'thinking.delta' && typeof raw.text === 'string') {
      stream.thinking += raw.text;
      stream.suspectedStuck = false;
      stream.livenessNote = undefined;
    } else if (raw.type === 'warning' && typeof raw.message === 'string' && raw.message.trim()) {
      if (!stream.warnings.includes(raw.message)) {
        stream.warnings.push(raw.message);
      }
    }
  }

  private finalizeTaskLiveView(
    taskId: string,
    status: 'done' | 'cancelled' | 'error',
    options?: { readonly errorMessage?: string; readonly warnings?: readonly string[] },
  ): void {
    const active = this.activeTaskLiveByTaskId.get(taskId);
    if (!active) return;
    this.activeTaskLiveByTaskId.delete(taskId);
    const { view } = active;
    const { stream } = view;
    view.waitingApproval = false;
    delete view.activeToolName;
    stream.livenessNote = undefined;
    stream.suspectedStuck = false;
    stream.durationMs = Date.now() - view.startedAt;
    if (options?.warnings) {
      for (const warning of options.warnings) {
        if (warning && !stream.warnings.includes(warning)) {
          stream.warnings.push(warning);
        }
      }
    }
    if (status === 'error' && options?.errorMessage) {
      stream.errorMessage = options.errorMessage;
    }
    stream.status = status;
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
    const cachedOutcome = this.taskOutcomeByTaskId.get(task.id);
    const fallbackReview =
      !cachedOutcome && task.roleId === 'reviewer' && fullOutput.trim()
        ? extractReviewVerdictAndFindings(fullOutput)
        : undefined;
    const reviewVerdict = cachedOutcome?.reviewVerdict ?? fallbackReview?.reviewVerdict;
    const blockingFindings =
      cachedOutcome?.blockingFindings ??
      (fallbackReview && fallbackReview.blockingFindings.length > 0
        ? fallbackReview.blockingFindings
        : undefined);
    return {
      sessionCode: session.code,
      taskKey: task.key ?? task.id,
      taskId: task.id,
      status: task.status,
      ...(task.error ? { error: task.error } : {}),
      ...(cachedOutcome?.errorCategory ? { errorCategory: cachedOutcome.errorCategory } : {}),
      ...(cachedOutcome?.missingItems && cachedOutcome.missingItems.length > 0
        ? { missingItems: cachedOutcome.missingItems }
        : {}),
      ...(reviewVerdict ? { reviewVerdict } : {}),
      ...(blockingFindings && blockingFindings.length > 0 ? { blockingFindings } : {}),
      totalChars,
      offset,
      returnedChars: output.length,
      truncated,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      output,
    };
  }

  getTaskAssistantOutputForVerification(
    session: WorkSession,
    task: SessionTask,
  ): string | undefined {
    const text = this.resolveTaskFullAssistantOutput(session, task).trim();
    return text || undefined;
  }

  private resolveTaskFullAssistantOutput(session: WorkSession, task: SessionTask): string {
    if (!task.workerSessionId) {
      return task.summary ?? '';
    }
    const messages = this.store.listMessages(task.workerSessionId);
    if (messages.length === 0) {
      return task.summary ?? '';
    }
    const allSessionTasks = this.store.listSessionTasks('work_session', session.id);
    return sliceScopedTaskAssistantOutput({
      sessionCode: session.code,
      task,
      allSessionTasks,
      messages,
    });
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
   * Returns true if a failed/blocked task carries external side-effect risk (from in-memory
   * failure/outcome evidence, persisted error category, or objective/error heuristics) and
   * therefore MUST NOT be silently auto-replayed or reset on `$resume` / `task_insert` / `task_retry`.
   */
  private detectTaskSideEffectReplayBlock(
    task: SessionTask,
    options?: { readonly objectiveOverride?: string; readonly isReadOnly?: boolean },
  ): { readonly blocked: boolean; readonly reason?: string } {
    const priorFailure = this.taskFailureEvidenceByTaskId.get(task.id);
    if (priorFailure?.hasExternalSideEffect) {
      return {
        blocked: true,
        reason:
          priorFailure.sideEffectReason ??
          `Task '${task.key ?? task.id}' recorded external side effects; refusing automatic replay.`,
      };
    }
    const priorOutcome = this.taskOutcomeByTaskId.get(task.id);
    if (priorOutcome?.hasExternalSideEffect) {
      return {
        blocked: true,
        reason:
          priorOutcome.sideEffectReason ??
          priorOutcome.reason ??
          `Task '${task.key ?? task.id}' recorded external side effects (${priorOutcome.errorCategory ?? 'side_effect'}); refusing automatic replay.`,
      };
    }
    if (
      task.error &&
      /\[(?:permission_denied|git_push_rejected|remote_mismatch)\]/iu.test(task.error)
    ) {
      return {
        blocked: true,
        reason: `Task '${task.key ?? task.id}' failed/blocked with non-replayable side-effect category (${task.error.slice(0, 160)}).`,
      };
    }
    const isReadOnly =
      options?.isReadOnly ??
      Boolean(task.roleId && isReadOnlyRole(task.roleId));
    const heuristic = detectExternalSideEffect({
      taskObjective: options?.objectiveOverride?.trim() || task.objective,
      isReadOnly,
      ...(task.error ? { rawOutput: task.error } : {}),
    });
    if (heuristic.hasSideEffect) {
      return {
        blocked: true,
        ...(heuristic.reason ? { reason: heuristic.reason } : {}),
      };
    }
    return { blocked: false };
  }

  /**
   * Resets interrupted/failed tasks (including exhausted retry attempts) when the user explicitly
   * resumes a paused/failed/blocked WorkSession after resolving the underlying issue.
   * Already completed (`done`/`skipped`) tasks are preserved untouched.
   *
   * Phase 5 Q1 (P1-5): NEVER silently resets `failed`/`blocked` tasks that carry external
   * side effects (`permission_denied`, `git_push_rejected`, `remote_mismatch`, or recorded
   * `hasExternalSideEffect`) unless `allowSideEffectReplay: true` is explicitly passed.
   */
  resetTasksForUserResume(
    workSessionId: string,
    options?: {
      readonly resetFailed?: boolean;
      readonly allowSideEffectReplay?: boolean;
    },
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
        if (!options?.allowSideEffectReplay) {
          const guard = this.detectTaskSideEffectReplayBlock(task);
          if (guard.blocked) {
            // Preserve failed/blocked status and original attempts — require explicit inspection/re-authorization
            continue;
          }
        }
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
    this.clearYieldWait(session.id);
    this.cancelActiveDispatches(session.id);

    const domainSlug = this.store.getDomainById(current.domainId)?.slug;
    this.issueLog?.recordRuntimeError({
      level: 'error',
      source: 'session_task',
      code: 'TASK_RETRY_EXHAUSTED',
      message: pauseReason,
      ...(domainSlug ? { domainSlug } : {}),
      workSessionId: current.id,
      workSessionCode: current.code,
      ...(details.taskKey ? { taskKey: details.taskKey } : {}),
      ...(details.bindingLabel ? { agentRef: details.bindingLabel } : {}),
      dedupeKey: `retry_exhausted:${current.id}:${details.taskKey ?? details.taskTitle ?? ''}`,
      metadata: {
        ...(details.roleId ? { roleId: details.roleId } : {}),
        attempts: details.attempts,
        maxAttempts: details.maxAttempts,
        error: errText,
      },
    });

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
    // When inserting a remediation task after a failed/blocked task, automatically supersede the failed/blocked node
    // so the remediation task inherits its attempts and upstream prerequisites without bypassing the retry cap.
    if (input.taskKind === 'remediation') {
      for (const afterKey of rawAfter) {
        const node = byUpperKey.get(afterKey);
        if (node && (node.status === 'failed' || node.status === 'blocked')) {
          supersededSet.add(afterKey);
        }
      }
    }
    if (input.note?.trim()) {
      for (const match of input.note.matchAll(/(?:supersedes|replaces|replaces_failed):([A-Za-z0-9_-]+)/giu)) {
        const refKey = match[1]?.trim().toUpperCase();
        if (!refKey) continue;
        const node = byUpperKey.get(refKey);
        if (node && (node.status === 'failed' || node.status === 'blocked')) {
          supersededSet.add(refKey);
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

    // Phase 5 Q1 (P1-5): Block automatic superseding/replaying of failed/blocked tasks with external side effects
    if (supersededTasks.length > 0 && !input.allowSideEffectReplay) {
      for (const supTask of supersededTasks) {
        if (supTask.status === 'failed' || supTask.status === 'blocked') {
          const guard = this.detectTaskSideEffectReplayBlock(supTask);
          if (guard.blocked) {
            throw new PartialRerunSideEffectBlockedError(
              guard.reason ??
                `Task '${supTask.key ?? supTask.id}' has external side effects and cannot be automatically superseded/replayed without explicit user re-authorization.`,
            );
          }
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
      const proposer = proposal.proposedByTaskId
        ? this.resolveScopedTask('work_session', session.id, proposal.proposedByTaskId)
        : undefined;
      const isReviewRemediationProposal = Boolean(
        proposer?.roleId === 'reviewer' || proposer?.stepId?.trim().toLowerCase() === 'review',
      );
      if (isReviewRemediationProposal && !decision.note?.trim()) {
        throw new Error(
          `Rejecting reviewer remediation proposal '${proposal.id}' requires a non-empty note with concrete reason and verifiable alternative evidence.`,
        );
      }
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
    const splitDomainSlug = this.store.getDomainById(session.domainId)?.slug;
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
      {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(this.issueLog ? { issueLog: this.issueLog } : {}),
        ...(splitDomainSlug ? { domainSlug: splitDomainSlug } : {}),
      },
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
    options?: { readonly ignoreTaskCap?: boolean; readonly excludeTaskIdFromActiveCheck?: string },
  ): boolean {
    const sid = candidate.workerSessionId;
    if (!sid) return false;
    if (candidate.scopeType !== 'work_session' || candidate.scopeId !== session.id) return false;
    if (this.activeWorkerSessionIds.has(sid)) return false;
    if (
      allTasks?.some(
        (t) =>
          t.id !== options?.excludeTaskIdFromActiveCheck &&
          t.workerSessionId === sid &&
          (t.status === 'in_progress' || t.status === 'waiting_approval'),
      )
    ) {
      return false;
    }
    const sess = this.store.getSession(sid);
    if (!sess) return false;
    if (sess.domainId !== session.domainId) return false;
    if (sess.workSessionId && sess.workSessionId !== session.id) return false;
    const effectiveWorktreeRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
    if (path.resolve(sess.cwd) !== path.resolve(effectiveWorktreeRoot)) return false;
    const recordedWorktree = this.workerSessionWorktreeById.get(sid);
    if (
      recordedWorktree !== undefined &&
      path.resolve(recordedWorktree) !== path.resolve(effectiveWorktreeRoot)
    ) {
      return false;
    }
    const capturedHandoff = this.taskHandoffEvidenceByTaskId.get(candidate.id);
    if (
      capturedHandoff &&
      (capturedHandoff.domainId !== session.domainId ||
        capturedHandoff.workSessionId !== session.id ||
        path.resolve(capturedHandoff.workspaceRoot) !== path.resolve(effectiveWorktreeRoot))
    ) {
      return false;
    }
    const recordedRole = this.workerSessionRoleById.has(sid)
      ? this.workerSessionRoleById.get(sid)
      : candidate.roleId;
    if (recordedRole !== effectiveRoleId) return false;
    if (candidate.roleId !== effectiveRoleId) return false;
    const candidateBinding = sess.binding ?? candidate.binding;
    if (
      candidateBinding &&
      binding &&
      bindingFingerprint(candidateBinding) !== bindingFingerprint(binding)
    ) {
      return false;
    }
    if (!options?.ignoreTaskCap) {
      const executedCount = this.stickyWorkerTaskHistory.get(sid)?.length ?? 1;
      if (executedCount >= MAX_STICKY_WORKER_TASKS) return false;
    }
    return true;
  }

  private recordContextReuseDecision(taskId: string, decision: ContextReuseDecision): void {
    this.lastContextReuseDecisionByTaskId.set(taskId, decision);
    this.contextReuseStats.totalDecisions += 1;
    if (decision.mode === 'continue') {
      this.contextReuseStats.continueCount += 1;
    } else if (decision.mode === 'compact_handoff') {
      this.contextReuseStats.compactHandoffCount += 1;
    } else {
      this.contextReuseStats.freshCount += 1;
    }
    if (decision.basis === 'explicit_reuse') {
      this.contextReuseStats.explicitReuseCount += 1;
    }
    if (decision.metricsMissing) {
      this.contextReuseStats.missingMetricsFallbackCount += 1;
    }
    if (decision.reorderedOverMru) {
      this.contextReuseStats.reorderedOverMruCount += 1;
    }
    if (decision.staleArtifactAvoided) {
      this.contextReuseStats.staleArtifactAvoidedCount += 1;
    }
    if (decision.crossBatchThresholdTriggered) {
      this.contextReuseStats.crossBatchThresholdRotatedCount += 1;
    }
    this.contextReuseStats.estimatedColdStartTokensTotal += decision.estimatedColdStartCostTokens;
    this.contextReuseStats.estimatedWarmCacheReadTokensTotal +=
      decision.estimatedWarmCacheReadTokens;
  }

  private buildContextReuseCandidates(
    doneCandidates: readonly SessionTask[],
    allTasks: readonly SessionTask[],
    effectiveWorktreeRoot: string,
  ): ContextReuseCandidateInput[] {
    const bySid = new Map<
      string,
      {
        rep: SessionTask;
        readonly tasks: SessionTask[];
        lastFinishedAtMs: number;
        lastPosition: number;
      }
    >();

    for (const cand of doneCandidates) {
      const sid = cand.workerSessionId;
      if (!sid) continue;
      const finishedMs = cand.finishedAt ? Date.parse(cand.finishedAt) || 0 : 0;
      const existing = bySid.get(sid);
      if (!existing) {
        bySid.set(sid, {
          rep: cand,
          tasks: [cand],
          lastFinishedAtMs: finishedMs,
          lastPosition: cand.position,
        });
      } else {
        existing.tasks.push(cand);
        if (
          finishedMs > existing.lastFinishedAtMs ||
          (finishedMs === existing.lastFinishedAtMs && cand.position > existing.lastPosition)
        ) {
          existing.rep = cand;
          existing.lastFinishedAtMs = finishedMs;
          existing.lastPosition = cand.position;
        }
      }
    }

    const out: ContextReuseCandidateInput[] = [];
    for (const [sid, group] of bySid.entries()) {
      const historyKeys = new Set<string>(this.stickyWorkerTaskHistory.get(sid) ?? []);
      const touchedFiles = new Set<string>();
      const staleArtifactFiles = new Set<string>();
      for (const t of allTasks) {
        if (t.workerSessionId !== sid || t.status !== 'done') continue;
        historyKeys.add(t.key ?? t.id);
        for (const p of extractContextFilePathsFromTask(t)) {
          touchedFiles.add(p);
        }
        const handoff = this.taskHandoffEvidenceByTaskId.get(t.id);
        if (handoff) {
          for (const f of handoff.files) {
            touchedFiles.add(f.relativePath);
            // Only flag files that existed at capture time (`capturedVersion` recorded)
            // and have since been modified or deleted on disk.
            if (f.capturedVersion) {
              const live = inspectWorkspaceFileVersion(effectiveWorktreeRoot, f.relativePath);
              if (!live.exists || live.contentVersion !== f.capturedVersion) {
                staleArtifactFiles.add(f.relativePath);
              }
            }
          }
        }
      }
      const metrics = this.getLatestTrustedContextMetrics(sid);
      const batchId = this.workerSessionBatchIdById.get(sid);
      out.push({
        workerSessionId: sid,
        representativeTask: group.rep,
        historyTaskKeys: Array.from(historyKeys),
        touchedFiles: Array.from(touchedFiles).sort(),
        ...(metrics.contextTokens !== undefined
          ? { trustedContextTokens: metrics.contextTokens }
          : {}),
        ...(metrics.contextWindow !== undefined ? { contextWindow: metrics.contextWindow } : {}),
        ...(batchId ? { batchId } : {}),
        ...(group.rep.stepId ? { stepId: group.rep.stepId } : {}),
        ...(staleArtifactFiles.size > 0
          ? { staleArtifactFiles: Array.from(staleArtifactFiles).sort() }
          : {}),
        lastFinishedAtMs: group.lastFinishedAtMs,
        lastPosition: group.lastPosition,
      });
    }
    return out;
  }

  private ensureWorkerSession(
    session: WorkSession,
    task: SessionTask,
    stickyOpts?: {
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly binding?: AgentBinding;
      readonly allTasks?: readonly SessionTask[];
      readonly stickyWorker?: boolean;
      readonly batchId?: string;
    },
  ): {
    readonly task: SessionTask;
    readonly reusedFromKeys: readonly string[];
    readonly contextReuseDecision?: ContextReuseDecision;
  } {
    const effectiveWorktreeRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
    const existingSessionValid =
      Boolean(task.workerSessionId) && Boolean(this.store.getSession(task.workerSessionId!));
    const candidatesPool = stickyOpts
      ? (stickyOpts.allTasks ?? this.store.listSessionTasks('work_session', session.id))
      : undefined;

    if (!stickyOpts) {
      if (existingSessionValid) {
        return { task, reusedFromKeys: [] };
      }
    } else if (
      existingSessionValid &&
      task.attempts > 0 &&
      this.canReuseWorkerSession(
        task,
        session,
        stickyOpts.effectiveRoleId,
        stickyOpts.binding,
        candidatesPool,
        { ignoreTaskCap: true, excludeTaskIdFromActiveCheck: task.id },
      )
    ) {
      // Same-task retry retains priority once domain/worktree/role/binding/active isolation passes
      // and NEVER force-rotates on auto-reuse threshold or C1 selector.
      const history = this.stickyWorkerTaskHistory.get(task.workerSessionId!) ?? [];
      const selfKey = task.key ?? task.id;
      const reusedFromKeys = history.filter((k) => k !== selfKey);
      const metrics = this.getLatestTrustedContextMetrics(task.workerSessionId!);
      const decision: ContextReuseDecision = {
        mode: 'continue',
        basis: 'same_task_retry',
        selectedWorkerSessionId: task.workerSessionId!,
        reusedFromKeys,
        useCompactHandoff: false,
        rankedCandidates: [],
        metricsMissing: metrics.contextTokens === undefined,
        reorderedOverMru: false,
        estimatedColdStartCostTokens: 0,
        estimatedWarmCacheReadTokens: metrics.contextTokens ?? 0,
        reason: 'Same-task retry retains its existing isolated worker session.',
      };
      this.recordContextReuseDecision(task.id, decision);
      return { task, reusedFromKeys, contextReuseDecision: decision };
    }

    let c1Decision: ContextReuseDecision | undefined;

    if (stickyOpts && candidatesPool) {
      let reusedCandidate: SessionTask | undefined;
      let reusedSidOverride: string | undefined;
      let reusedFromKeysOverride: readonly string[] | undefined;

      const explicitKey = task.reuseWorkerFromTaskKey?.trim();
      if (explicitKey) {
        const explicitKeyLower = explicitKey.toLowerCase();
        // Legal explicit reuseWorkerFromTaskKey ALWAYS wins once isolation checks pass,
        // and NEVER force-rotates on threshold/C1.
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
          const sid = explicit.workerSessionId!;
          const history = this.stickyWorkerTaskHistory.get(sid);
          const reusedFromKeys =
            history && history.length > 0 ? [...history] : [explicit.key ?? explicit.id];
          const metrics = this.getLatestTrustedContextMetrics(sid);
          c1Decision = {
            mode: 'continue',
            basis: 'explicit_reuse',
            selectedWorkerSessionId: sid,
            selectedFromTaskKey: explicit.key ?? explicit.id,
            reusedFromKeys,
            useCompactHandoff: false,
            rankedCandidates: [],
            metricsMissing: metrics.contextTokens === undefined,
            reorderedOverMru: false,
            estimatedColdStartCostTokens: 0,
            estimatedWarmCacheReadTokens: metrics.contextTokens ?? 0,
            reason: `Explicit reuseWorkerFromTaskKey='${explicitKey}' selected worker session ${sid}.`,
          };
          this.recordContextReuseDecision(task.id, c1Decision);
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

        if (this.isSmartContextReuseEnabled()) {
          const groupedCandidates = this.buildContextReuseCandidates(
            doneCandidates,
            candidatesPool,
            effectiveWorktreeRoot,
          );
          const hasStructuredUpstreamHandoff =
            this.isArtifactHandoffEnabled() &&
            task.dependsOn.some((depKey) => {
              const dep = candidatesPool.find((t) => t.key === depKey);
              return Boolean(dep && this.taskHandoffEvidenceByTaskId.has(dep.id));
            });

          const decision = selectWorkerContextStrategy({
            task,
            candidates: groupedCandidates,
            phase2ThresholdEnabled: this.efficiencyFlags.contextAutoReuseThreshold,
            phase2ThresholdTokens: this.efficiencyFlags.contextAutoReuseThresholdTokens,
            hasStructuredUpstreamHandoff,
            ...(stickyOpts.batchId ? { currentBatchId: stickyOpts.batchId } : {}),
            ...(task.stepId ? { currentStepId: task.stepId } : {}),
          });
          c1Decision = decision;
          this.recordContextReuseDecision(task.id, decision);

          // Maintain Phase 2 autoReuseStats telemetry parity when contextAutoReuseThreshold is enabled
          if (this.efficiencyFlags.contextAutoReuseThreshold && decision.rankedCandidates.length > 0) {
            let skippedAnyOverThreshold = false;
            for (const rc of decision.rankedCandidates) {
              this.autoReuseStats.checked += 1;
              if (rc.trustedContextTokens === undefined) {
                this.autoReuseStats.fallbackMissingContextTokens += 1;
                if (decision.selectedWorkerSessionId === rc.workerSessionId) break;
                continue;
              }
              if (rc.windowPressure === 'over_threshold') {
                this.autoReuseStats.skippedOverThreshold += 1;
                skippedAnyOverThreshold = true;
                continue;
              }
              if (decision.selectedWorkerSessionId === rc.workerSessionId) {
                break;
              }
            }
            if (skippedAnyOverThreshold) {
              if (decision.mode === 'continue' && decision.selectedWorkerSessionId) {
                this.autoReuseStats.reusedAlternateCandidate += 1;
              } else {
                this.autoReuseStats.rotatedToNewWorker += 1;
              }
            }
          }

          if (decision.mode === 'continue' && decision.selectedWorkerSessionId) {
            reusedSidOverride = decision.selectedWorkerSessionId;
            reusedFromKeysOverride = decision.reusedFromKeys;
          }
        } else if (this.efficiencyFlags.contextAutoReuseThreshold) {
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

      const targetSid = reusedSidOverride ?? reusedCandidate?.workerSessionId;
      if (targetSid) {
        const history = this.stickyWorkerTaskHistory.get(targetSid);
        const reusedFromKeys =
          reusedFromKeysOverride ??
          (history && history.length > 0
            ? [...history]
            : [reusedCandidate?.key ?? reusedCandidate?.id ?? targetSid]);
        const updated =
          task.workerSessionId === targetSid
            ? task
            : this.store.updateSessionTask(task.id, { workerSessionId: targetSid });
        return {
          task: updated,
          reusedFromKeys,
          ...(c1Decision ? { contextReuseDecision: c1Decision } : {}),
        };
      }

      if (
        existingSessionValid &&
        this.canReuseWorkerSession(
          task,
          session,
          stickyOpts.effectiveRoleId,
          stickyOpts.binding,
          candidatesPool,
          { ignoreTaskCap: true, excludeTaskIdFromActiveCheck: task.id },
        )
      ) {
        return {
          task,
          reusedFromKeys: [],
          ...(c1Decision ? { contextReuseDecision: c1Decision } : {}),
        };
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
      cwd: effectiveWorktreeRoot,
    });
    this.workerSessionWorktreeById.set(workerSession.id, effectiveWorktreeRoot);
    this.workerSessionRoleById.set(workerSession.id, stickyOpts?.effectiveRoleId ?? task.roleId);
    const updated = this.store.updateSessionTask(task.id, { workerSessionId: workerSession.id });
    return {
      task: updated,
      reusedFromKeys: [],
      ...(c1Decision ? { contextReuseDecision: c1Decision } : {}),
    };
  }

  private collectStaleArtifactsForWorkerSession(
    workerSessionId: string | undefined,
    allTasks: readonly SessionTask[],
    effectiveWorkspaceRoot: string,
  ): string[] {
    if (!workerSessionId) return [];
    const stale = new Set<string>();
    for (const t of allTasks) {
      if (t.workerSessionId !== workerSessionId) continue;
      const handoff = this.taskHandoffEvidenceByTaskId.get(t.id);
      if (!handoff) continue;
      for (const f of handoff.files) {
        if (!f.capturedVersion) continue;
        const live = inspectWorkspaceFileVersion(effectiveWorkspaceRoot, f.relativePath);
        if (!live.exists || live.contentVersion !== f.capturedVersion) {
          stale.add(f.relativePath);
        }
      }
    }
    return Array.from(stale).sort();
  }

  private recordObservedContextReuseMetrics(
    mode: ContextReuseMode,
    usages: readonly (HarnessUsage | undefined)[],
    toolExecutions: readonly { readonly toolName: string }[],
  ): void {
    const bucket = this.contextReuseStats.observedByMode[mode];
    bucket.runs += 1;

    const isReadFileTool = (rawName: string): boolean => {
      const leaf = rawName.trim().split(/[/:.]/u).pop()?.toLowerCase() ?? '';
      return (
        leaf === 'read_file' ||
        leaf === 'read' ||
        leaf === 'view_file' ||
        leaf === 'code_outline' ||
        leaf === 'read_symbol' ||
        leaf === 'grep' ||
        leaf === 'rg' ||
        leaf === 'find_by_name' ||
        leaf === 'list_dir' ||
        leaf === 'glob' ||
        leaf === 'cat' ||
        leaf === 'ls'
      );
    };
    let readFileCalls = 0;
    for (const te of toolExecutions) {
      if (isReadFileTool(te.toolName)) readFileCalls += 1;
    }
    bucket.readFileToolCalls += readFileCalls;

    let anyMeasured = false;
    let totalInput = 0;
    let totalCacheRead = 0;
    let totalOutput = 0;
    for (const u of usages) {
      if (!u) continue;
      const hasInput = typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens);
      const hasOutput = typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens);
      const hasCacheRead =
        typeof u.cacheReadTokens === 'number' && Number.isFinite(u.cacheReadTokens);
      if (hasInput || hasOutput || hasCacheRead) {
        anyMeasured = true;
        if (hasInput) totalInput += u.inputTokens!;
        if (hasCacheRead) totalCacheRead += u.cacheReadTokens!;
        if (hasOutput) totalOutput += u.outputTokens!;
      }
    }
    if (anyMeasured) {
      bucket.measuredRuns += 1;
      bucket.inputTokens += totalInput;
      bucket.cacheReadTokens += totalCacheRead;
      bucket.outputTokens += totalOutput;
    } else {
      bucket.unmeasuredRuns += 1;
    }
  }

  private buildWorkerBrief(
    session: WorkSession,
    plan: SessionPlan | undefined,
    task: SessionTask,
    allTasks: readonly SessionTask[],
    reusedFromKeys: readonly string[] = [],
    effectiveRoleId?: SpecialistRoleId,
    contextReuseMode?: ContextReuseMode,
    contextReuseBasis?: ContextReuseDecision['basis'],
  ): string {
    const byKey = new Map(allTasks.filter((t) => t.key).map((t) => [t.key!, t]));
    const effectiveWorkspaceRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
    const artifactHandoffEnabled = this.isArtifactHandoffEnabled();
    const contextBudgetEnabled = this.isContextBudgetEnabled();
    const independentReview = isIndependentReviewTask(task, effectiveRoleId);
    const isCompactHandoff = contextReuseMode === 'compact_handoff' && reusedFromKeys.length === 0;
    const latestCheckpoint = this.store.getLatestSessionCheckpoint(session.id);

    const evaluatedCompactHandoffs =
      isCompactHandoff && !independentReview && task.dependsOn.length > 0
        ? evaluateUpstreamHandoffs({
            workSessionId: session.id,
            domainId: session.domainId,
            workspaceRoot: effectiveWorkspaceRoot,
            task,
            allTasks,
            capturedByTaskId: this.taskHandoffEvidenceByTaskId,
          })
        : [];

    const buildCompactHandoffLines = (): string[] => {
      const lines: string[] = [
        '',
        '## Compact Handoff Context',
        '- Allocated a fresh worker context (cross-batch threshold, tight window, or stale captured artifacts); originals remain preserved via `task_get_output`.',
        `- Goal: ${clipHeadTail(task.objective || task.title, 220)}`,
      ];
      const constraintParts: string[] = [];
      if (latestCheckpoint?.confirmedIntent?.trim()) {
        constraintParts.push(`intent=${clipHeadTail(latestCheckpoint.confirmedIntent.trim(), 120)}`);
      }
      if (latestCheckpoint?.blockers && latestCheckpoint.blockers.length > 0) {
        constraintParts.push(
          `blockers=${latestCheckpoint.blockers
            .map((b) => clipHeadTail(b.trim(), 100))
            .filter(Boolean)
            .slice(0, 4)
            .join('; ')}`,
        );
      }
      if (constraintParts.length > 0) {
        lines.push(`- Constraints: ${constraintParts.join(' | ')}`);
      }
      const unresolvedItems: string[] = [];
      const fileVersionRefs: string[] = [];
      const staleFiles: string[] = [];
      const verificationResults: string[] = [];
      const originalRefs: string[] = [];
      for (const h of evaluatedCompactHandoffs) {
        originalRefs.push(`\`task_get_output({ taskRef: "${h.taskKey}" })\``);
        for (const item of h.unresolvedItems) {
          unresolvedItems.push(`[${h.taskKey}] ${item}`);
        }
        const upTask = byKey.get(h.taskKey);
        const upOutcome = upTask ? this.taskOutcomeByTaskId.get(upTask.id) : undefined;
        if (upOutcome?.blockingFindings && upOutcome.blockingFindings.length > 0) {
          for (const bf of upOutcome.blockingFindings.slice(0, 3)) {
            unresolvedItems.push(`[${h.taskKey} finding] ${clipHeadTail(bf, 120)}`);
          }
        }
        for (const f of h.files) {
          const verTag = f.stale
            ? `v=${f.capturedVersion ?? 'unknown'}->${f.currentVersion ?? (f.staleReason ?? 'changed')}, stale=true`
            : `v=${f.currentVersion ?? f.capturedVersion ?? 'unknown'}, stale=false`;
          fileVersionRefs.push(`${f.relativePath} [${verTag}]`);
          if (f.stale) staleFiles.push(f.relativePath);
        }
        for (const ev of h.evidenceRefs) {
          verificationResults.push(`[${h.taskKey}] ${ev}`);
        }
      }
      if (unresolvedItems.length > 0) {
        lines.push(`- Unresolved Findings: ${Array.from(new Set(unresolvedItems)).slice(0, 5).join(' | ')}`);
      }
      if (fileVersionRefs.length > 0) {
        lines.push(`- Files & Versions: ${Array.from(new Set(fileVersionRefs)).slice(0, 8).join('; ')}`);
      }
      if (staleFiles.length > 0) {
        lines.push(
          `- Stale Handoff Invalidation: ${Array.from(new Set(staleFiles)).join(', ')} changed/deleted on disk since capture — do NOT trust prior summary claims; re-read live source.`,
        );
      }
      if (verificationResults.length > 0) {
        lines.push(
          `- Verification Results: ${Array.from(new Set(verificationResults)).slice(0, 4).join(' | ')}`,
        );
      }
      const nextStepParts: string[] = [];
      if (task.acceptance?.trim()) {
        nextStepParts.push(clipHeadTail(task.acceptance.trim(), 160));
      } else if (latestCheckpoint?.nextAction?.trim()) {
        nextStepParts.push(clipHeadTail(latestCheckpoint.nextAction.trim(), 160));
      } else {
        nextStepParts.push('Start directly from the structured `## Upstream Results` file/line pointers below.');
      }
      if (originalRefs.length > 0) {
        nextStepParts.push(`Originals preserved: ${originalRefs.slice(0, 4).join(', ')}`);
      }
      lines.push(`- Next Step: ${nextStepParts.join(' | ')}`);
      return lines;
    };

    const isSameTaskRetry = contextReuseBasis === 'same_task_retry';
    const reusedSessionStaleFiles =
      reusedFromKeys.length > 0 || isSameTaskRetry
        ? this.collectStaleArtifactsForWorkerSession(
            task.workerSessionId,
            allTasks,
            effectiveWorkspaceRoot,
          )
        : [];
    const staleReusedWarningLines =
      reusedSessionStaleFiles.length > 0
        ? [
            `- Stale Handoff Invalidation: ${reusedSessionStaleFiles.join(', ')} changed/deleted on disk since this worker last read them — do NOT rely on cached memory; re-read live source before editing or verifying.`,
          ]
        : [];

    const headerLines: string[] = [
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
            ...staleReusedWarningLines,
          ]
        : isSameTaskRetry && staleReusedWarningLines.length > 0
          ? [
              '',
              '## Sticky Worker Continuation',
              '- Retrying in existing worker session.',
              ...staleReusedWarningLines,
            ]
          : isCompactHandoff
            ? buildCompactHandoffLines()
            : []),
      '',
      '## Objective',
      task.objective || task.title,
    ];
    if (task.acceptance) {
      headerLines.push('', '## Acceptance Criteria', task.acceptance);
    }
    if (task.note?.trim()) {
      headerLines.push('', '## Orchestrator Guidance', task.note.trim());
    }

    const originalGoal = session.goal?.trim();
    const normalizedObjective = (task.objective || task.title).replace(/\s+/gu, ' ').trim();
    const skipRedundantGoal =
      contextBudgetEnabled &&
      originalGoal !== undefined &&
      originalGoal.replace(/\s+/gu, ' ').trim() === normalizedObjective;
    let userGoalSection: string | undefined =
      originalGoal && !skipRedundantGoal
        ? `## User Original Request (Verbatim)\n${clipHeadTail(originalGoal, WORKER_BRIEF_GOAL_MAX_CHARS)}`
        : undefined;

    // Build checkpoint constraints & upstream results.
    // Blockers (including permission/phaseGate blocks) are NEVER dropped or truncated away.
    let constraintsSection: string | undefined;
    let protectedBlockersBlock: string | undefined;
    let upstreamSection: string | undefined;
    let combinedAutoReuseSection: string | undefined;

    const buildUpstreamLines = (compactFlag: boolean, deduplicate: boolean): string[] => {
      if (task.dependsOn.length === 0) return [];
      if (artifactHandoffEnabled) {
        const handoffs = evaluateUpstreamHandoffs({
          workSessionId: session.id,
          domainId: session.domainId,
          workspaceRoot: effectiveWorkspaceRoot,
          task,
          allTasks,
          capturedByTaskId: this.taskHandoffEvidenceByTaskId,
        });
        return [...formatUpstreamHandoffLines(handoffs, { independentReview, compact: compactFlag })];
      }
      const upstreamLines: string[] = [];
      const seenDeps = new Set<string>();
      for (const depKey of task.dependsOn) {
        if (deduplicate && seenDeps.has(depKey)) continue;
        seenDeps.add(depKey);
        const up = byKey.get(depKey);
        if (!up) continue;
        const cleanArtifacts = sanitizeArtifacts(up.artifacts);
        const summaryText = deduplicate
          ? up.summary?.trim()
            ? clipHeadTail(up.summary.trim(), 280)
            : ''
          : (up.summary ?? '');
        upstreamLines.push(
          `- [${up.key}] ${up.title} (${up.status})${summaryText ? `: ${summaryText}` : ''}${cleanArtifacts.length > 0 ? ` | artifacts: ${cleanArtifacts.join(', ')}` : ''}`,
        );
      }
      return upstreamLines;
    };

    const capWithSummaryPointer = (text: string, maxChars: number, pointer: string): string => {
      if (text.length <= maxChars) return text;
      const bodyBudget = Math.max(200, maxChars - pointer.length - 1);
      return `${clipHeadTail(text, bodyBudget)}\n${pointer}`;
    };

    if (this.efficiencyFlags.contextAutoReuseThreshold) {
      const seenNormalized = new Set<string>();
      const pushUnique = (target: string[], rawLine: string): void => {
        const norm = rawLine.replace(/\s+/gu, ' ').trim().toLowerCase();
        if (!norm || seenNormalized.has(norm)) return;
        seenNormalized.add(norm);
        target.push(rawLine);
      };

      const intentClip = contextBudgetEnabled ? 220 : 320;
      const decisionClip = contextBudgetEnabled ? 140 : 200;
      const blockerClip = contextBudgetEnabled ? 240 : 200;

      const constraintHeaderAndDecisions: string[] = [];
      const uniqueBlockers: string[] = [];

      if (latestCheckpoint) {
        if (latestCheckpoint.confirmedIntent?.trim()) {
          pushUnique(
            constraintHeaderAndDecisions,
            `- Confirmed Intent: ${clipHeadTail(latestCheckpoint.confirmedIntent.trim(), intentClip)}`,
          );
        }
        if (latestCheckpoint.criterion?.trim()) {
          pushUnique(
            constraintHeaderAndDecisions,
            `- Acceptance Criterion: ${clipHeadTail(latestCheckpoint.criterion.trim(), intentClip)}`,
          );
        }
        const uniqueDecisions: string[] = [];
        for (const decision of latestCheckpoint.decisions
          .map((d) => d.trim())
          .filter(Boolean)
          .slice(-10)) {
          pushUnique(uniqueDecisions, `  - ${clipHeadTail(decision, decisionClip)}`);
        }
        if (uniqueDecisions.length > 0) {
          constraintHeaderAndDecisions.push('- Confirmed Decisions:', ...uniqueDecisions);
        }
        // Preserve ALL unique blockers when contextBudgetEnabled (never drop 6->4 or permission/gate blockers)
        const rawBlockers = latestCheckpoint.blockers.map((b) => b.trim()).filter(Boolean);
        const blockerCandidates = contextBudgetEnabled ? rawBlockers : rawBlockers.slice(-6);
        for (const blocker of blockerCandidates) {
          pushUnique(uniqueBlockers, `  - ${clipHeadTail(blocker, blockerClip)}`);
        }
      }

      const upstreamLines = buildUpstreamLines(!independentReview, !independentReview);
      const rawUpstreamSection =
        upstreamLines.length > 0 ? ['## Upstream Results', ...upstreamLines].join('\n') : undefined;

      if (contextBudgetEnabled && !independentReview) {
        const blockersLines =
          uniqueBlockers.length > 0
            ? ['- Known Blockers / Constraints:', ...uniqueBlockers]
            : [];
        if (blockersLines.length > 0) {
          protectedBlockersBlock = blockersLines.join('\n');
        }
        const supplementalBudget = WORKER_BRIEF_SUPPLEMENTAL_MAX_CHARS_BUDGETED;
        const rawConstraintsText =
          constraintHeaderAndDecisions.length > 0
            ? ['## Confirmed Constraints & Decisions', ...constraintHeaderAndDecisions].join('\n')
            : undefined;
        const foldableSupplemental = [rawConstraintsText, rawUpstreamSection]
          .filter((s): s is string => Boolean(s))
          .join('\n\n');
        if (foldableSupplemental || protectedBlockersBlock) {
          const blockersOverhead = protectedBlockersBlock ? protectedBlockersBlock.length + 2 : 0;
          const foldableBudget = Math.max(300, supplementalBudget - blockersOverhead);
          const pointer =
            '- *(Supplemental constraints/upstream trimmed to budget; call `task_list` or `session_get` for full details.)*';
          const cappedFoldable = foldableSupplemental
            ? capWithSummaryPointer(foldableSupplemental, foldableBudget, pointer)
            : '';
          if (protectedBlockersBlock) {
            if (cappedFoldable.includes('## Confirmed Constraints & Decisions')) {
              const upIdx = cappedFoldable.indexOf('\n\n## Upstream Results');
              if (upIdx >= 0) {
                combinedAutoReuseSection = `${cappedFoldable.slice(0, upIdx)}\n${protectedBlockersBlock}${cappedFoldable.slice(upIdx)}`;
              } else {
                combinedAutoReuseSection = `${cappedFoldable}\n${protectedBlockersBlock}`;
              }
            } else {
              combinedAutoReuseSection = [
                `## Confirmed Constraints & Decisions\n${protectedBlockersBlock}`,
                cappedFoldable,
              ]
                .filter(Boolean)
                .join('\n\n');
            }
          } else {
            combinedAutoReuseSection = cappedFoldable;
          }
        }
      } else {
        const supplementalSections: string[] = [];
        const allConstraintLines = [
          ...constraintHeaderAndDecisions,
          ...(uniqueBlockers.length > 0
            ? ['- Known Blockers / Constraints:', ...uniqueBlockers]
            : []),
        ];
        if (allConstraintLines.length > 0) {
          supplementalSections.push(
            ['## Confirmed Constraints & Decisions', ...allConstraintLines].join('\n'),
          );
        }
        if (rawUpstreamSection) {
          supplementalSections.push(rawUpstreamSection);
        }
        if (supplementalSections.length > 0) {
          const combinedSupplemental = supplementalSections.join('\n\n');
          combinedAutoReuseSection =
            independentReview ||
            combinedSupplemental.length <= WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS
              ? combinedSupplemental
              : clipHeadTail(combinedSupplemental, WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS);
        }
      }
    } else {
      const intentClip = contextBudgetEnabled ? 260 : 400;
      const decisionLimit = contextBudgetEnabled ? 8 : 10;
      const decisionClip = contextBudgetEnabled ? 180 : 240;
      const blockerClip = 240;
      if (latestCheckpoint) {
        const constraintLines: string[] = [];
        if (latestCheckpoint.confirmedIntent?.trim()) {
          constraintLines.push(
            `- Confirmed Intent: ${clipHeadTail(latestCheckpoint.confirmedIntent.trim(), intentClip)}`,
          );
        }
        if (latestCheckpoint.criterion?.trim()) {
          constraintLines.push(
            `- Acceptance Criterion: ${clipHeadTail(latestCheckpoint.criterion.trim(), intentClip)}`,
          );
        }
        const decisions = latestCheckpoint.decisions.map((d) => d.trim()).filter(Boolean);
        if (decisions.length > 0) {
          constraintLines.push('- Confirmed Decisions:');
          for (const decision of decisions.slice(-decisionLimit)) {
            constraintLines.push(`  - ${clipHeadTail(decision, decisionClip)}`);
          }
        }
        const rawBlockers = latestCheckpoint.blockers.map((b) => b.trim()).filter(Boolean);
        // Preserve ALL blockers when contextBudgetEnabled (never drop 6->4 or permission/gate blockers)
        const visibleBlockers = contextBudgetEnabled ? rawBlockers : rawBlockers.slice(-6);
        if (visibleBlockers.length > 0) {
          const blockerLines = [
            '- Known Blockers / Constraints:',
            ...visibleBlockers.map((blocker) => `  - ${clipHeadTail(blocker, blockerClip)}`),
          ];
          protectedBlockersBlock = blockerLines.join('\n');
          constraintLines.push(...blockerLines);
        }
        if (constraintLines.length > 0) {
          constraintsSection = ['## Confirmed Constraints & Decisions', ...constraintLines].join(
            '\n',
          );
        }
      }

      const upstreamLines = buildUpstreamLines(
        !independentReview && (isCompactHandoff || contextBudgetEnabled),
        false,
      );
      if (upstreamLines.length > 0) {
        const rawUpstream = ['## Upstream Results', ...upstreamLines].join('\n');
        // Phase 5 W2: Independent reviewer tasks MUST NOT have upstream evidence trimmed.
        upstreamSection =
          contextBudgetEnabled && !independentReview
            ? capWithSummaryPointer(
                rawUpstream,
                WORKER_BRIEF_SUPPLEMENTAL_MAX_CHARS_BUDGETED,
                '- *(Upstream results trimmed to budget; call `task_list` or inspect listed artifact files.)*',
              )
            : rawUpstream;
      }
    }

    let planSection: string | undefined;
    if (plan) {
      const planExcerpt =
        contextBudgetEnabled && !independentReview
          ? clipHeadTail(plan.markdown, WORKER_BRIEF_PLAN_MAX_CHARS_BUDGETED)
          : plan.markdown.slice(0, 2000);
      planSection = `## Session Plan (v${plan.version})\n${planExcerpt}`;
    }

    let knowledgeSection: string | undefined;
    const sessionDomainSlug = this.store
      .getDomainById(session.domainId)
      ?.slug?.trim()
      .toLowerCase();
    const snap = session.knowledgeRetrieval;
    const snapDomainSlug = snap?.domainSlug?.trim().toLowerCase();
    if (
      snap &&
      (!snapDomainSlug || snapDomainSlug === sessionDomainSlug) &&
      (snap.wrapupHits.length > 0 || snap.kbHits.length > 0)
    ) {
      const configuredWorkerBriefChars =
        this.knowledgeRetrieval?.getConfig().maxWorkerBriefChars ??
        DEFAULT_KNOWLEDGE_RETRIEVAL_CONFIG.maxWorkerBriefChars;
      const maxWorkerBriefChars = contextBudgetEnabled
        ? Math.min(configuredWorkerBriefChars, WORKER_BRIEF_KNOWLEDGE_MAX_CHARS_BUDGETED)
        : configuredWorkerBriefChars;
      if (maxWorkerBriefChars > 0) {
        const knowledgeBlock = formatKnowledgeRetrievalWorkerBriefBlock(
          snap,
          maxWorkerBriefChars,
        );
        if (knowledgeBlock) {
          knowledgeSection = `## Relevant Knowledge & Prior Experience (Reference Only)\n${knowledgeBlock}`;
        }
      }
    }

    const tailSections: string[] = [];
    // Phase 5 W2 (G5): For non-reviewer test-writing tasks, inject known adjacent test paths,
    // real exported function signatures from disk, and upstream evidence refs.
    let testWritingSection = !independentReview
      ? buildTestWritingContextBlock({
          workspaceRoot: effectiveWorkspaceRoot,
          task,
          allTasks,
        })
      : undefined;
    if (this.efficiencyFlags.contextScopedReadHint && !independentReview) {
      if (contextBudgetEnabled) {
        tailSections.push(
          [
            '## Scoped Reading Guidance',
            '- Locate target symbols/lines first (`code_outline`/`rg`) and read bounded ranges (<= 8 KiB or 160 lines); expand to full-file reads for reviews, edits, or unclear scope.',
          ].join('\n'),
        );
      } else {
        tailSections.push(
          [
            '## Scoped Reading Guidance',
            '- For known file paths, locate target symbols/lines first (`rg`/`grep`) and read bounded ranges (suggested initial read <= 8 KiB or 160 lines) rather than dumping entire large files by default.',
            '- Expand to wider or full-file reads whenever needed for full-file verification, independent review, unknown scope, or files you change.',
          ].join('\n'),
        );
      }
    }
    if (this.isPartialRerunEnabled()) {
      const priorFailure = this.taskFailureEvidenceByTaskId.get(task.id);
      if (priorFailure) {
        tailSections.push(
          [
            '## Prior Failure Evidence (Targeted Rerun Context)',
            formatFailureEvidenceForBrief(priorFailure),
          ].join('\n'),
        );
      }
    }
    if (contextBudgetEnabled) {
      // Dynamic Discovery & Scope Discipline is already declared in the task_worker system prompt (deduplicated).
      tailSections.push(
        [
          '## Output Format',
          'End with `## Summary` (changes & verification) and `## Artifacts` (`- path/to/changed-file`).',
        ].join('\n'),
      );
    } else {
      tailSections.push(
        [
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
        ].join('\n'),
      );
    }

    const assembleBrief = (): string =>
      [
        headerLines.join('\n'),
        userGoalSection,
        combinedAutoReuseSection,
        constraintsSection,
        upstreamSection,
        planSection,
        knowledgeSection,
        testWritingSection,
        ...tailSections,
      ]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n\n');

    // Enforce WORKER_BRIEF_CONTEXT_BUDGET_CHARS across supplemental sections in strict priority order:
    // Knowledge -> Plan -> Upstream Results -> Decisions (preserving Objective, Acceptance, Blockers, and Goal up to 1200 chars until lower-priority context is folded).
    // Independent reviewer briefs are never budget-folded so review evidence remains complete.
    if (contextBudgetEnabled && !independentReview) {
      let current = assembleBrief();
      if (current.length > WORKER_BRIEF_CONTEXT_BUDGET_CHARS && knowledgeSection) {
        const overflow = current.length - WORKER_BRIEF_CONTEXT_BUDGET_CHARS;
        const targetLen = knowledgeSection.length - overflow;
        const pointer =
          '## Relevant Knowledge & Prior Experience (Reference Only)\n- *(Knowledge snippets folded to fit brief budget; call `kb_search`/`kb_read` if needed.)*';
        knowledgeSection =
          targetLen > pointer.length + 80
            ? capWithSummaryPointer(
                knowledgeSection,
                targetLen,
                '- *(Additional knowledge folded; call `kb_search`/`kb_read` if needed.)*',
              )
            : pointer;
        current = assembleBrief();
      }
      if (current.length > WORKER_BRIEF_CONTEXT_BUDGET_CHARS && planSection && plan) {
        const overflow = current.length - WORKER_BRIEF_CONTEXT_BUDGET_CHARS;
        const targetLen = planSection.length - overflow;
        const pointer = `## Session Plan (v${plan.version})\n- *(Plan folded to fit brief budget; call \`session_get\` for full plan.)*`;
        planSection =
          targetLen > pointer.length + 120
            ? capWithSummaryPointer(
                planSection,
                targetLen,
                '- *(Plan excerpt trimmed; call `session_get` for full plan.)*',
              )
            : pointer;
        current = assembleBrief();
      }
      if (current.length > WORKER_BRIEF_CONTEXT_BUDGET_CHARS && upstreamSection) {
        const overflow = current.length - WORKER_BRIEF_CONTEXT_BUDGET_CHARS;
        const targetLen = upstreamSection.length - overflow;
        const upstreamHeaderAndPointers = upstreamSection
          .split('\n')
          .filter(
            (line) =>
              line.startsWith('## Upstream Results') ||
              line.startsWith('- Independent Review Isolation') ||
              line.includes('files:') ||
              line.startsWith('- ['),
          )
          .slice(0, 6)
          .join('\n');
        const pointer =
          '- *(Upstream details folded to fit brief budget; call `task_list` or inspect listed artifact files.)*';
        upstreamSection =
          targetLen > pointer.length + 160
            ? capWithSummaryPointer(upstreamSection, targetLen, pointer)
            : `${upstreamHeaderAndPointers || '## Upstream Results'}\n${pointer}`;
        current = assembleBrief();
      }
      if (current.length > WORKER_BRIEF_CONTEXT_BUDGET_CHARS && constraintsSection) {
        // Fold Confirmed Decisions only; keep Confirmed Intent, Criterion, and ALL Known Blockers intact
        const keptLines = constraintsSection
          .split('\n')
          .filter(
            (line) =>
              line.startsWith('## Confirmed Constraints & Decisions') ||
              line.startsWith('- Confirmed Intent:') ||
              line.startsWith('- Acceptance Criterion:'),
          );
        const overflow = current.length - WORKER_BRIEF_CONTEXT_BUDGET_CHARS;
        const decisionLines = constraintsSection
          .split('\n')
          .filter((line) => line.startsWith('  - ') && !(protectedBlockersBlock && protectedBlockersBlock.includes(line)));
        const maxKeptDecisions = Math.max(0, decisionLines.length - Math.ceil(overflow / 120) - 1);
        const foldedConstraints: string[] = [...keptLines];
        if (decisionLines.length > 0) {
          foldedConstraints.push('- Confirmed Decisions:');
          for (const d of decisionLines.slice(-maxKeptDecisions)) {
            foldedConstraints.push(d);
          }
          if (maxKeptDecisions < decisionLines.length) {
            foldedConstraints.push(
              `  - *(${decisionLines.length - maxKeptDecisions} earlier decision(s) folded to fit brief budget; call \`session_get\` for full checkpoint.)*`,
            );
          }
        }
        if (protectedBlockersBlock) {
          foldedConstraints.push(protectedBlockersBlock);
        }
        constraintsSection = foldedConstraints.join('\n');
        current = assembleBrief();
      }
      if (
        current.length > WORKER_BRIEF_CONTEXT_BUDGET_CHARS &&
        userGoalSection &&
        originalGoal &&
        originalGoal.length > WORKER_BRIEF_GOAL_MAX_CHARS_BUDGETED
      ) {
        const overflow = current.length - WORKER_BRIEF_CONTEXT_BUDGET_CHARS;
        const goalBudget = Math.max(
          WORKER_BRIEF_GOAL_MAX_CHARS_BUDGETED,
          WORKER_BRIEF_GOAL_MAX_CHARS - overflow,
        );
        userGoalSection = `## User Original Request (Verbatim)\n${clipHeadTail(originalGoal, goalBudget)}`;
        current = assembleBrief();
      }
      if (current.length > WORKER_BRIEF_CONTEXT_BUDGET_CHARS && testWritingSection) {
        const overflow = current.length - WORKER_BRIEF_CONTEXT_BUDGET_CHARS;
        const targetLen = testWritingSection.length - overflow;
        const pointer =
          '## Test-Writing Reference (Adjacent Tests & Real Signatures)\n- *(Trimmed to fit brief budget; call `code_outline` / `task_get_output` if needed.)*';
        testWritingSection =
          targetLen > pointer.length + 80
            ? capWithSummaryPointer(
                testWritingSection,
                targetLen,
                '- *(Additional test references trimmed to fit brief budget.)*',
              )
            : targetLen >= pointer.length
              ? pointer
              : undefined;
        current = assembleBrief();
      }
      return current;
    }

    return assembleBrief();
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
      /** Phase 3 B3: optional explicit standard check spec for controlled direct execution. */
      readonly standardCheck?: StandardCheckSpec;
      /** Phase 3 B4: force full verification without skipping assertions or using session cache. */
      readonly forceFullVerify?: boolean;
      /** Phase 3 B5: optional related files/packages for targeted -> related -> full partial rerun. */
      readonly relatedFiles?: readonly string[];
      /** Phase 3 B5: optional explicit prior failure evidence to drive targeted partial rerun. */
      readonly priorFailureEvidence?: StructuredFailureEvidence;
      /** Phase 3 B5: explicit user opt-in to replay an operation flagged with external side effects. */
      readonly allowSideEffectReplay?: boolean;
      /** Phase 5 C1: optional dispatch batch/wave id for same-batch vs cross-batch context reuse decisions. */
      readonly batchId?: string;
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
    readonly standardCheckResult?: StandardCheckExecutionResult;
    readonly partialRerunResult?: PartialRerunExecutionResult;
    readonly failureEvidence?: StructuredFailureEvidence;
    readonly contextReuseDecision?: ContextReuseDecision;
    readonly outcomeDecision?: WorkerOutcomeDecision;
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
    const maxRetries = options.enforceRetryLimit
      ? Math.min(Math.max(0, options.maxRetries ?? MAX_TASK_RETRIES), MAX_TASK_RETRIES)
      : Math.max(0, options.maxRetries ?? MAX_TASK_RETRIES);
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

    // Phase 3 B3 + B4: Controlled direct execution for explicitly whitelisted read-only standard checks.
    // Unknown tasks fall straight through to normal LLM model workers; denied/rejected stop immediately with zero side effects.
    if (this.isStandardCheckEnabled()) {
      const parsedCheck = options.standardCheck
        ? ({ kind: 'matched', spec: options.standardCheck } as const)
        : parseStandardCheckFromTask(found);

      if (parsedCheck.kind === 'rejected') {
        const domainSlug = this.store.getDomainById(session.domainId)?.slug;
        const rejectErr = new Error(parsedCheck.reason);
        this.issueLog?.recordRuntimeError({
          level: 'warn',
          source: 'check',
          code: 'CHECK_DENIED',
          error: rejectErr,
          message: parsedCheck.reason,
          ...(domainSlug ? { domainSlug } : {}),
          workSessionId: session.id,
          workSessionCode: session.code,
          ...(found.key ? { taskKey: found.key } : {}),
          metadata: { taskId: found.id, reason: parsedCheck.reason },
        });
        const failed = this.store.updateSessionTask(found.id, {
          status: 'failed',
          error: parsedCheck.reason,
          finishedAt: new Date().toISOString(),
        });
        this.emit({
          kind: 'task_failed',
          workSessionId: session.id,
          sessionCode: session.code,
          task: failed,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          error: parsedCheck.reason,
        });
        this.emitTasksChanged('work_session', session.id);
        options.callbacks?.onTaskError?.(failed, parsedCheck.reason);
        throw rejectErr;
      }

      if (parsedCheck.kind === 'matched') {
        const effectiveWorkspaceRoot =
          session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
        const effectiveSpec: StandardCheckSpec = {
          ...parsedCheck.spec,
          ...(options.forceFullVerify ||
          parsedCheck.spec.forceFullVerify ||
          parsedCheck.spec.isFinalVerification ||
          found.stepId === 'verify'
            ? { forceFullVerify: true }
            : {}),
        };
        const upstreamDiffFiles = Array.from(
          new Set(
            allTasks
              .filter((t) => t.status === 'done' && t.artifacts.length > 0)
              .flatMap((t) => t.artifacts)
              .map((a) => a.trim())
              .filter(Boolean),
          ),
        );
        const priorEvidence =
          options.priorFailureEvidence ?? this.taskFailureEvidenceByTaskId.get(found.id);
        const shouldRunPartialRerun = Boolean(
          priorEvidence && (found.attempts > 0 || options.priorFailureEvidence !== undefined),
        );

        // Phase 5 Q1/W2: Unconditional external side-effect anti-replay gate BEFORE mutating attempts.
        if (shouldRunPartialRerun && priorEvidence && !options.allowSideEffectReplay) {
          const isTaskReadOnly = Boolean(
            (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
              resolved.binding.permissionMode === 'readonly',
          );
          const seCheck = detectExternalSideEffect({
            command: `${effectiveSpec.templateId} ${(effectiveSpec.args ?? []).join(' ')}`.trim(),
            taskObjective: found.objective,
            isReadOnly: isTaskReadOnly,
          });
          if (priorEvidence.hasExternalSideEffect || seCheck.hasSideEffect) {
            throw new PartialRerunSideEffectBlockedError(
              priorEvidence.sideEffectReason ??
                seCheck.reason ??
                'Operation has external side effects and cannot be automatically replayed.',
            );
          }
        }

        const checkStartedAtMs = Date.now();
        const priorAttempts = found.attempts;
        const startedCheck = this.store.updateSessionTask(found.id, {
          status: 'in_progress',
          attempts: priorAttempts + 1,
          error: null,
          startedAt: new Date(checkStartedAtMs).toISOString(),
          finishedAt: null,
          ...(!found.roleId && effectiveRoleId ? { roleId: effectiveRoleId } : {}),
        });
        this.taskHandoffEvidenceByTaskId.delete(startedCheck.id);
        this.emit({
          kind: 'task_started',
          workSessionId: session.id,
          sessionCode: session.code,
          task: startedCheck,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          agentRef: 'standard-check',
          startedAt: checkStartedAtMs,
        });
        this.emitTasksChanged('work_session', session.id);
        options.callbacks?.onTaskStart?.(startedCheck, 'standard-check');

        const execCtx = {
          workSessionId: session.id,
          domainId: session.domainId,
          workspaceRoot: effectiveWorkspaceRoot,
          permissionMode: resolved.binding.permissionMode ?? effectivePermissionMode,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          isWorkspaceReadOnly: isWorkSessionWriteGatedForStore(this.store, session.id),
          ...(this.turnDangerGrants ? { turnDangerGrants: this.turnDangerGrants } : {}),
          ...(options.callbacks?.onAskPermission
            ? { onAskPermission: options.callbacks.onAskPermission }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        };

        let checkRes: StandardCheckExecutionResult;
        let partialRerunResult: PartialRerunExecutionResult | undefined;

        if (shouldRunPartialRerun && priorEvidence) {
          partialRerunResult = await this.standardCheckExecutor.executePartialRerun(
            {
              originalSpec: effectiveSpec,
              failureEvidence: priorEvidence,
              taskObjective: found.objective,
              ...(options.relatedFiles ? { relatedFiles: options.relatedFiles } : {}),
              ...(upstreamDiffFiles.length > 0 ? { diffFiles: upstreamDiffFiles } : {}),
              logRefId: `${session.code}:${startedCheck.key ?? startedCheck.id}:attempt-${startedCheck.attempts}`,
            },
            execCtx,
          );
          if (partialRerunResult.status === 'blocked_side_effect') {
            const blockReason =
              partialRerunResult.reason ??
              'External side effects detected; refusing automatic replay.';
            const failedTask = this.store.updateSessionTask(startedCheck.id, {
              status: 'failed',
              error: blockReason,
              finishedAt: new Date().toISOString(),
            });
            this.emit({
              kind: 'task_failed',
              workSessionId: session.id,
              sessionCode: session.code,
              task: failedTask,
              ...(effectiveRoleId ? { effectiveRoleId } : {}),
              error: blockReason,
            });
            this.emitTasksChanged('work_session', session.id);
            options.callbacks?.onTaskError?.(failedTask, blockReason);
            throw new PartialRerunSideEffectBlockedError(blockReason);
          }
          const lastStage = partialRerunResult.stages[partialRerunResult.stages.length - 1];
          checkRes =
            lastStage?.result ?? {
              status: 'failed',
              executed: false,
              templateId: effectiveSpec.templateId,
              exitCode: null,
              timedOut: false,
              durationMs: 0,
              resourceBounds: {
                timeoutMs: effectiveSpec.timeoutMs ?? 60_000,
                maxOutputBytes: effectiveSpec.maxOutputBytes ?? 64 * 1024,
              },
              redactedLog: '',
              reason: partialRerunResult.reason ?? 'Partial rerun produced no executed stages.',
              cacheHit: false,
              dedupedInFlight: false,
              forcedFullVerify: false,
            };
        } else {
          checkRes = await this.standardCheckExecutor.execute(effectiveSpec, execCtx);
        }

        if (checkRes.status === 'passed') {
          const stageSeq = partialRerunResult
            ? `partial-rerun:${partialRerunResult.plan.mode}(${partialRerunResult.stages.map((s) => s.kind).join('->')})`
            : checkRes.forcedFullVerify
              ? 'forced-full-verify'
              : checkRes.cacheHit
                ? 'session-cache-hit'
                : checkRes.dedupedInFlight
                  ? 'in-flight-deduped'
                  : 'executed';
          const summary = [
            `[standard-check:${stageSeq}] \`${checkRes.command ?? effectiveSpec.templateId}\` exited 0 (${checkRes.durationMs}ms).`,
            checkRes.redactedLog ? checkRes.redactedLog.slice(0, 320) : '',
          ]
            .filter(Boolean)
            .join('\n');
          const rawOutput = [
            '## Summary',
            summary,
            '',
            '## Evidence',
            `- command: ${checkRes.command ?? effectiveSpec.templateId}`,
            `- exitCode: 0 (${stageSeq}, timeoutMs=${checkRes.resourceBounds.timeoutMs}, maxOutputBytes=${checkRes.resourceBounds.maxOutputBytes})`,
            ...(checkRes.fingerprint
              ? [
                  `- fingerprint: ${checkRes.fingerprint.fingerprint} (proofComplete=${checkRes.fingerprint.proofComplete})`,
                ]
              : []),
            ...(checkRes.redactedLog ? ['', '## Log (Redacted)', checkRes.redactedLog] : []),
          ].join('\n');

          this.consecutiveFailuresBySession.set(session.id, 0);
          this.taskFailureEvidenceByTaskId.delete(startedCheck.id);
          const completed = this.store.updateSessionTask(startedCheck.id, {
            status: 'done',
            summary,
            artifacts: [],
            finishedAt: new Date().toISOString(),
          });
          if (this.isArtifactHandoffEnabled()) {
            this.taskHandoffEvidenceByTaskId.set(
              completed.id,
              captureTaskHandoffEvidence({
                workSessionId: session.id,
                domainId: session.domainId,
                workspaceRoot: effectiveWorkspaceRoot,
                task: completed,
                rawOutput,
              }),
            );
          }
          this.emit({
            kind: 'task_finished',
            workSessionId: session.id,
            sessionCode: session.code,
            task: completed,
            ...(effectiveRoleId ? { effectiveRoleId } : {}),
          });
          this.emitTasksChanged('work_session', session.id);
          options.callbacks?.onTaskFinish?.(completed, []);
          return {
            task: completed,
            warnings: [],
            rawOutput,
            ...(effectiveRoleId ? { effectiveRoleId } : {}),
            agentRef: 'standard-check',
            bindingLabel: 'standard-check',
            standardCheckResult: checkRes,
            ...(partialRerunResult ? { partialRerunResult } : {}),
          };
        }

        // Denied or failed -> capture structured failure evidence, stop immediately, zero model fallback
        const failureMsg =
          partialRerunResult?.reason ??
          checkRes.reason ??
          (checkRes.status === 'denied'
            ? 'Standard check denied by permission policy.'
            : `Standard check failed with exit code ${checkRes.exitCode ?? 'null'}.`);
        const detailError = checkRes.redactedLog
          ? `${failureMsg}\n${checkRes.redactedLog.slice(0, 600)}`
          : failureMsg;
        if (checkRes.status !== 'denied') {
          const isTaskReadOnly = Boolean(
            (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
              resolved.binding.permissionMode === 'readonly',
          );
          const capturedFailure =
            partialRerunResult?.latestFailureEvidence ??
            (checkRes.redactedLog
              ? extractStructuredFailureEvidence(checkRes.redactedLog, {
                  ...(checkRes.command ? { command: checkRes.command } : {}),
                  taskObjective: found.objective,
                  isReadOnly: isTaskReadOnly,
                  workspaceRoot: effectiveWorkspaceRoot,
                  ...(upstreamDiffFiles.length > 0 ? { diffFiles: upstreamDiffFiles } : {}),
                  logRefId: `${session.code}:${startedCheck.key ?? startedCheck.id}:attempt-${startedCheck.attempts}`,
                })
              : checkRes.failureEvidence);
          if (capturedFailure) {
            this.taskFailureEvidenceByTaskId.set(startedCheck.id, capturedFailure);
          }
        }
        const failedTask = this.store.updateSessionTask(startedCheck.id, {
          status: 'failed',
          error: detailError,
          finishedAt: new Date().toISOString(),
        });
        this.emit({
          kind: 'task_failed',
          workSessionId: session.id,
          sessionCode: session.code,
          task: failedTask,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          error: detailError,
        });
        this.emitTasksChanged('work_session', session.id);
        options.callbacks?.onTaskError?.(failedTask, detailError);

        if (options.enforceRetryLimit && checkRes.status !== 'denied') {
          const nextStreak = (this.consecutiveFailuresBySession.get(session.id) ?? 0) + 1;
          this.consecutiveFailuresBySession.set(session.id, nextStreak);
          if (failedTask.attempts >= maxAttempts || nextStreak >= maxAttempts) {
            const paused = this.pauseSessionOnRetryExhausted(session, {
              ...(failedTask.key ? { taskKey: failedTask.key } : {}),
              taskTitle: failedTask.title,
              ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
              bindingLabel: 'standard-check',
              attempts: Math.max(failedTask.attempts, nextStreak),
              maxAttempts,
              error: detailError,
            });
            throw new TaskRetryExhaustedError({
              sessionCode: session.code,
              ...(failedTask.key ? { taskKey: failedTask.key } : {}),
              ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
              bindingLabel: 'standard-check',
              attempts: failedTask.attempts,
              maxAttempts,
              sessionPaused: true,
              pauseReason: paused.pauseReason,
              lastError: detailError,
            });
          }
        }
        throw new Error(detailError);
      }
    }

    const effectiveBatchId = options.batchId ?? `batch_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const { task, reusedFromKeys, contextReuseDecision } = this.ensureWorkerSession(session, found, {
      ...(effectiveRoleId ? { effectiveRoleId } : {}),
      binding: resolved.binding,
      allTasks,
      ...(options.stickyWorker !== undefined ? { stickyWorker: options.stickyWorker } : {}),
      batchId: effectiveBatchId,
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
    this.workerSessionRoleById.set(sid, effectiveRoleId ?? started.roleId);
    this.workerSessionBatchIdById.set(sid, effectiveBatchId);
    this.activeWorkerSessionIds.add(sid);
    this.activeTaskByWorkerSession.set(sid, started.id);
    this.taskHandoffEvidenceByTaskId.delete(started.id);
    const brief = this.buildWorkerBrief(
      session,
      plan,
      started,
      allTasks,
      reusedFromKeys,
      effectiveRoleId,
      contextReuseDecision?.mode,
      contextReuseDecision?.basis,
    );
    const liveAgentLabel = effectiveRoleId
      ? `@${effectiveRoleId} · ${bindingLabel}`
      : resolved.agentRef;
    this.activeTaskLiveByTaskId.set(started.id, {
      view: {
        taskId: started.id,
        ...(started.key ? { taskKey: started.key } : {}),
        workSessionId: session.id,
        sessionCode: session.code,
        workerSessionId: sid,
        userInput: brief,
        startedAt: startedAtMs,
        lastActivityAt: startedAtMs,
        waitingApproval: false,
        stream: {
          agentLabel: liveAgentLabel,
          thinking: '',
          text: '',
          tools: [],
          planEntries: [],
          warnings: [],
          status: 'streaming',
        },
      },
      toolById: new Map(),
    });
    let emittedEarlyCancel = false;
    let emittedSettledCancel = false;
    const emitTaskCancelled = (
      reason?: string,
      opts?: { readonly settled?: boolean },
    ): void => {
      const settled = opts?.settled !== false;
      if (settled) {
        if (emittedSettledCancel) return;
        emittedSettledCancel = true;
        emittedEarlyCancel = true;
        this.finalizeTaskLiveView(started.id, 'cancelled');
      } else {
        if (emittedEarlyCancel || emittedSettledCancel) return;
        emittedEarlyCancel = true;
      }
      const latestTask = this.store.getSessionTaskById(started.id) ?? started;
      this.emit({
        kind: 'task_cancelled',
        workSessionId: session.id,
        sessionCode: session.code,
        task: latestTask.workerSessionId ? latestTask : { ...latestTask, workerSessionId: sid },
        ...(effectiveRoleId ? { effectiveRoleId } : {}),
        ...(reason ? { reason } : {}),
        settled,
      });
    };
    const onSignalAbort = (): void => {
      emitTaskCancelled('Task execution aborted by caller', { settled: false });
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
      const taskMcp = await this.resolveOptionalBridgeWithBudget(
        this.defaultTaskMcpBridgeProvider
          ? () => this.defaultTaskMcpBridgeProvider!(session, started)
          : undefined,
        resolved.binding.harnessKind === 'acp',
      );
      const effectiveOnAskPermission =
        this.defaultTaskAskPermissionProvider?.(session, started) ??
        options.callbacks?.onAskPermission;
      const observedDeniedPermissions: Array<{
        readonly requestId?: string;
        readonly toolName?: string;
        readonly title?: string;
        readonly commandSummary?: string;
        readonly reason?: string;
      }> = [];
      const seenDeniedKeys = new Set<string>();
      const buildDeniedDedupeKey = (item: {
        readonly requestId?: string;
        readonly toolName?: string;
        readonly title?: string;
        readonly commandSummary?: string;
        readonly reason?: string;
      }): string =>
        item.requestId?.trim()
          ? `req:${item.requestId.trim()}`
          : `sig:${(item.toolName ?? '').toLowerCase()}|${(item.commandSummary ?? item.title ?? '').toLowerCase()}|${(item.reason ?? '').toLowerCase()}`;
      const recordDeniedPermission = (item: {
        readonly requestId?: string;
        readonly toolName?: string;
        readonly title?: string;
        readonly commandSummary?: string;
        readonly reason?: string;
      }): void => {
        const dedupeKey = buildDeniedDedupeKey(item);
        if (seenDeniedKeys.has(dedupeKey)) return;
        seenDeniedKeys.add(dedupeKey);
        observedDeniedPermissions.push(item);
      };
      const isTaskReadOnlyForRecovery = Boolean(
        (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
          resolved.binding.permissionMode === 'readonly',
      );
      const isAutoReadOnlyGateDenialReason = (reason?: string): boolean => {
        const trimmed = reason?.trim();
        if (!trimmed) return false;
        const lower = trimmed.toLowerCase();
        if (
          lower.startsWith('user_denied') ||
          lower === 'approval_wait_timeout' ||
          lower === 'non_interactive_ask_denied'
        ) {
          return false;
        }
        return (
          lower === 'readonly' ||
          lower === 'acp_readonly_only_enforced' ||
          lower === 'plugin_denied_in_readonly' ||
          isReadOnlyGateDenialReason(trimmed)
        );
      };
      const resetSupersededReadOnlyDeniedPermissions = (): void => {
        if (!isTaskReadOnlyForRecovery) return;
        const retained = observedDeniedPermissions.filter(
          (d) => !isAutoReadOnlyGateDenialReason(d.reason) || isMutatingDeniedPermission(d),
        );
        observedDeniedPermissions.length = 0;
        seenDeniedKeys.clear();
        for (const item of retained) {
          recordDeniedPermission(item);
        }
      };
      const observedToolExecutions: Array<{
        toolCallId?: string;
        toolName: string;
        title?: string;
        command?: string;
        started: boolean;
        completed: boolean;
        isError?: boolean;
        exitCode?: number | null;
        output?: string;
      }> = [];
      const observedToolById = new Map<string, (typeof observedToolExecutions)[number]>();
      const pendingRequestedPermMetaById = new Map<
        string,
        { readonly toolName?: string; readonly title?: string; readonly commandSummary?: string }
      >();
      const recordToolEvent = (ev: HarnessEvent): void => {
        if (ev.type === 'tool.started') {
          let cmd: string | undefined;
          if (ev.input && typeof ev.input === 'object' && !Array.isArray(ev.input)) {
            const rec = ev.input as Record<string, unknown>;
            const rawCmd = rec['command'] ?? rec['cmd'] ?? rec['CommandLine'];
            if (typeof rawCmd === 'string' && rawCmd.trim()) {
              cmd = rawCmd.trim();
            }
          }
          const entry: (typeof observedToolExecutions)[number] = {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            ...(ev.title ? { title: ev.title } : {}),
            ...(cmd ? { command: cmd } : {}),
            started: true,
            completed: false,
          };
          observedToolExecutions.push(entry);
          observedToolById.set(ev.toolCallId, entry);
        } else if (ev.type === 'tool.completed') {
          let entry = observedToolById.get(ev.toolCallId);
          if (!entry) {
            entry = {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              started: true,
              completed: true,
            };
            observedToolExecutions.push(entry);
            observedToolById.set(ev.toolCallId, entry);
          } else {
            entry.completed = true;
          }
          entry.isError = Boolean(ev.isError);
          if (typeof ev.content === 'string' && ev.content.length > 0) {
            entry.output = ev.content.slice(0, 4000);
            // Phase 5 Q1 (P2-2): parse both plain text exit codes and JSON exit_code/exitCode/status payloads
            const trimmedContent = ev.content.trim();
            let parsedExitCode: number | undefined;
            if (trimmedContent.startsWith('{') && trimmedContent.endsWith('}')) {
              try {
                const parsedJson = JSON.parse(trimmedContent) as Record<string, unknown>;
                const rawJsonCode = parsedJson['exit_code'] ?? parsedJson['exitCode'] ?? parsedJson['code'];
                if (typeof rawJsonCode === 'number' && Number.isFinite(rawJsonCode)) {
                  parsedExitCode = rawJsonCode;
                } else if (typeof rawJsonCode === 'string' && /^-?\d+$/u.test(rawJsonCode.trim())) {
                  parsedExitCode = Number.parseInt(rawJsonCode.trim(), 10);
                }
                const jsonStatus =
                  typeof parsedJson['status'] === 'string'
                    ? parsedJson['status'].trim().toLowerCase()
                    : undefined;
                if (
                  (jsonStatus === 'failed' || jsonStatus === 'error') &&
                  parsedExitCode === undefined
                ) {
                  entry.isError = true;
                }
              } catch {
                // Not valid JSON; fall through to regex parsing
              }
            }
            if (parsedExitCode === undefined) {
              const exitMatch =
                /(?:exit(?:ed)?\s+(?:with\s+)?code\s*[:=]?\s*(-?\d+)|["']?(?:exit_code|exitCode)["']?\s*[:=]\s*(-?\d+))/iu.exec(
                  ev.content,
                );
              const rawCode = exitMatch?.[1] ?? exitMatch?.[2];
              if (rawCode !== undefined) {
                const parsed = Number.parseInt(rawCode, 10);
                if (Number.isFinite(parsed)) parsedExitCode = parsed;
              }
            }
            if (parsedExitCode !== undefined) {
              entry.exitCode = parsedExitCode;
              if (parsedExitCode !== 0) entry.isError = true;
            }
          }
        }
      };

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
          recordToolEvent(ev);
          this.applyTaskLiveEvent(started.id, ev);
          if (ev.type === 'permission.requested') {
            const redacted = buildRedactedPermissionRequestedPayload(ev.request);
            pendingRequestedPermMetaById.set(ev.request.requestId, {
              ...(redacted.toolName ? { toolName: redacted.toolName } : {}),
              ...(redacted.title ? { title: redacted.title } : {}),
              ...(redacted.commandSummary ? { commandSummary: redacted.commandSummary } : {}),
            });
          } else if (ev.type === 'permission.resolved') {
            const requestedMeta = pendingRequestedPermMetaById.get(ev.requestId);
            pendingRequestedPermMetaById.delete(ev.requestId);
            if (ev.decision.outcome === 'deny') {
              const pending = this.pendingApprovalsByTaskId.get(started.id);
              const linkedTool = observedToolById.get(ev.requestId);
              const resolvedToolName =
                pending?.toolName ?? requestedMeta?.toolName ?? linkedTool?.toolName;
              const resolvedTitle = requestedMeta?.title ?? linkedTool?.title;
              const resolvedCommandSummary =
                pending?.commandSummary ??
                requestedMeta?.commandSummary ??
                requestedMeta?.title ??
                linkedTool?.command ??
                linkedTool?.title;
              recordDeniedPermission({
                requestId: ev.requestId,
                ...(resolvedToolName ? { toolName: resolvedToolName } : {}),
                ...(resolvedTitle ? { title: resolvedTitle } : {}),
                ...(resolvedCommandSummary ? { commandSummary: resolvedCommandSummary } : {}),
                ...(ev.decision.reason
                  ? { reason: ev.decision.reason }
                  : pending?.reason
                    ? { reason: pending.reason }
                    : {}),
              });
            }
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
                const activeLive = this.activeTaskLiveByTaskId.get(started.id);
                if (activeLive) {
                  activeLive.view.waitingApproval = true;
                  activeLive.view.lastActivityAt = nowMs;
                }
                this.store.updateSessionTask(started.id, { status: 'waiting_approval' });
                this.emitTasksChanged('work_session', session.id);
                try {
                  const decision = await effectiveOnAskPermission(req, kind, meta);
                  if (decision === 'deny') {
                    recordDeniedPermission({
                      requestId: req.requestId,
                      toolName: req.toolName,
                      ...(req.title ? { title: req.title } : {}),
                      ...(commandSummary ? { commandSummary } : {}),
                      ...(reason ? { reason } : { reason: 'Permission denied' }),
                    });
                  }
                  return decision;
                } finally {
                  this.pendingApprovalsByTaskId.delete(started.id);
                  const liveAfter = this.activeTaskLiveByTaskId.get(started.id);
                  if (liveAfter) {
                    liveAfter.view.waitingApproval = false;
                    liveAfter.view.lastActivityAt = Date.now();
                  }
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

      const taskDomainSlug = this.store.getDomainById(session.domainId)?.slug;
      let recoveryTurnIndex = 0;
      const recovered = await runChatWithPermissionRecovery(
        (opts) => {
          if (recoveryTurnIndex > 0) {
            // Strict read-only whitelist: only clear superseded automatic read-only gate denials
            // on read-only tasks when non-mutating. Never clear user_denied*, approval_wait_timeout,
            // non_interactive_ask_denied, non-read-only tasks, or mutating commands.
            resetSupersededReadOnlyDeniedPermissions();
          }
          recoveryTurnIndex += 1;
          return this.chat.sendMessage(opts);
        },
        workerOptions,
        {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(this.issueLog ? { issueLog: this.issueLog } : {}),
          ...(taskDomainSlug ? { domainSlug: taskDomainSlug } : {}),
        },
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
        emitTaskCancelled('Task execution aborted by caller', { settled: true });
        throw new Error('Task execution aborted by caller');
      }

      if (emptyOrInterrupted) {
        const reason = recovered.failureReason ?? emptyOrInterrupted.reason;
        const effectiveWorkspaceRoot =
          session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
        const isTaskReadOnly = Boolean(
          (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
            resolved.binding.permissionMode === 'readonly',
        );
        this.taskFailureEvidenceByTaskId.set(
          started.id,
          extractStructuredFailureEvidence(reason, {
            taskObjective: started.objective,
            isReadOnly: isTaskReadOnly,
            workspaceRoot: effectiveWorkspaceRoot,
            logRefId: `${session.code}:${started.key ?? started.id}:attempt-${started.attempts}`,
          }),
        );
        const failed = this.store.updateSessionTask(started.id, {
          status: 'failed',
          error: reason,
          finishedAt: new Date().toISOString(),
        });
        this.finalizeTaskLiveView(started.id, 'error', { errorMessage: reason });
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

      let finalOutput = result.reply.content;
      let finalStopReason = result.stopReason;
      const observedRunUsages: Array<HarnessUsage | undefined> = [result.usage];
      let observedMetricsRecorded = false;
      const recordReuseObservationOnce = (): void => {
        if (observedMetricsRecorded) return;
        observedMetricsRecorded = true;
        const effectiveObservedMode: ContextReuseMode =
          contextReuseDecision?.mode ?? (reusedFromKeys.length > 0 ? 'continue' : 'fresh');
        this.recordObservedContextReuseMetrics(
          effectiveObservedMode,
          observedRunUsages,
          observedToolExecutions,
        );
      };
      const allWarnings: string[] = [...result.warnings];
      for (const denied of result.deniedPermissions ?? []) {
        recordDeniedPermission({
          ...(denied.requestId ? { requestId: denied.requestId } : {}),
          ...(denied.toolName ? { toolName: denied.toolName } : {}),
          ...(denied.toolTitle ? { title: denied.toolTitle } : {}),
          ...(denied.commandSummary ? { commandSummary: denied.commandSummary } : {}),
          ...(denied.reason ? { reason: denied.reason } : {}),
        });
      }
      const allDeniedPermissions = [...observedDeniedPermissions];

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
          observedRunUsages.push(contResult.usage);
          if (contResult.deniedPermissions && contResult.deniedPermissions.length > 0) {
            allDeniedPermissions.push(...contResult.deniedPermissions);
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

      // Phase 5 Q1: Unified Worker outcome evaluation before writing terminal state.
      // Distinguishes model turn completion, task success/failure/blocked, pending approvals,
      // and reviewer FAIL findings; permits at most 1 read-only continuation for progress-only replies.
      const taskKeyOrId = started.key ?? started.id;
      const checkPendingApproval = (): boolean =>
        this.pendingApprovalsByTaskId.has(started.id) ||
        this.store.getSessionTaskById(started.id)?.status === 'waiting_approval';

      let prematureProgressWarning: string | undefined;
      let prematureContinuationAttempted = false;
      const evaluateCurrentOutcome = (): WorkerOutcomeDecision =>
        evaluateWorkerOutcome({
          taskKey: taskKeyOrId,
          taskTitle: started.title,
          taskObjective: started.objective,
          ...(started.acceptance ? { taskAcceptance: started.acceptance } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          replyText: finalOutput,
          ...(finalStopReason ? { stopReason: finalStopReason } : {}),
          toolExecutions: observedToolExecutions as readonly WorkerToolExecutionRecord[],
          deniedPermissions: allDeniedPermissions,
          hasPendingApproval: checkPendingApproval(),
          prematureProgressContinuationAttempted: prematureContinuationAttempted,
          declaredArtifacts: extractArtifactsFromOutput(finalOutput),
        });

      let outcomeDecision = evaluateCurrentOutcome();
      const shouldRunReadOnlyProgressContinuation =
        outcomeDecision.outcome === 'blocked' &&
        outcomeDecision.eligibleForReadOnlyContinuation === true &&
        !options.signal?.aborted &&
        started.attempts <= maxAttempts &&
        (!effectiveRoleId || PREMATURE_PROGRESS_GUARD_ROLES.has(effectiveRoleId));

      if (shouldRunReadOnlyProgressContinuation) {
        prematureContinuationAttempted = true;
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
          observedRunUsages.push(contResult.usage);
          if (contResult.deniedPermissions && contResult.deniedPermissions.length > 0) {
            allDeniedPermissions.push(...contResult.deniedPermissions);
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
          // Non-fatal continuation failure; fall through to re-evaluate final outcome.
        }

        outcomeDecision = evaluateCurrentOutcome();
        if (
          outcomeDecision.outcome === 'blocked' &&
          outcomeDecision.errorCategory === 'premature_progress'
        ) {
          prematureProgressWarning =
            `Worker output still appears to be an intermediate progress message after 1 read-only continuation (premature_progress). Task marked blocked; inspect via task_get_output or verify artifacts before continuing.`;
          allWarnings.push(prematureProgressWarning);
        }
      }

      if (outcomeDecision.outcome === 'waiting_approval') {
        recordReuseObservationOnce();
        this.taskOutcomeByTaskId.set(started.id, outcomeDecision);
        this.taskHandoffEvidenceByTaskId.delete(started.id);
        const waitingTask =
          this.store.getSessionTaskById(started.id)?.status === 'waiting_approval'
            ? this.store.getSessionTaskById(started.id)!
            : this.store.updateSessionTask(started.id, { status: 'waiting_approval' });
        this.emitTasksChanged('work_session', session.id);
        return {
          task: waitingTask,
          warnings: allWarnings,
          rawOutput: finalOutput,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          agentRef: resolved.agentRef,
          bindingLabel,
          ...(contextReuseDecision ? { contextReuseDecision } : {}),
          outcomeDecision,
        };
      }

      if (outcomeDecision.outcome === 'failed') {
        recordReuseObservationOnce();
        this.taskOutcomeByTaskId.set(started.id, outcomeDecision);
        this.taskHandoffEvidenceByTaskId.delete(started.id);
        throw new WorkerOutcomeFailureError({
          message:
            outcomeDecision.reason ??
            `[${outcomeDecision.errorCategory ?? 'provider_error_envelope'}] Task '${taskKeyOrId}' failed outcome validation.`,
          errorCategory: outcomeDecision.errorCategory ?? 'provider_error_envelope',
          taskKey: taskKeyOrId,
          hasExternalSideEffect: outcomeDecision.hasExternalSideEffect,
          ...(outcomeDecision.sideEffectReason
            ? { sideEffectReason: outcomeDecision.sideEffectReason }
            : {}),
        });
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

      if (outcomeDecision.outcome === 'blocked') {
        recordReuseObservationOnce();
        const blockReason =
          outcomeDecision.reason ??
          `[${outcomeDecision.errorCategory ?? 'premature_progress'}] Task '${taskKeyOrId}' blocked without terminal verification result.`;
        this.taskOutcomeByTaskId.set(started.id, outcomeDecision);
        this.taskHandoffEvidenceByTaskId.delete(started.id);
        if (outcomeDecision.hasExternalSideEffect) {
          const effectiveWorkspaceRoot =
            session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
          const isTaskReadOnly = Boolean(
            (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
              resolved.binding.permissionMode === 'readonly',
          );
          const extracted = extractStructuredFailureEvidence(blockReason, {
            taskObjective: started.objective,
            isReadOnly: isTaskReadOnly,
            workspaceRoot: effectiveWorkspaceRoot,
            logRefId: `${session.code}:${taskKeyOrId}:attempt-${started.attempts}`,
          });
          this.taskFailureEvidenceByTaskId.set(started.id, {
            ...extracted,
            hasExternalSideEffect: true,
            ...(outcomeDecision.sideEffectReason
              ? { sideEffectReason: outcomeDecision.sideEffectReason }
              : extracted.sideEffectReason
                ? { sideEffectReason: extracted.sideEffectReason }
                : {}),
          });
        }
        const blockedTask = this.store.updateSessionTask(started.id, {
          status: 'blocked',
          summary: summary || clipHeadTail(finalOutput, 240),
          artifacts,
          error: blockReason,
          finishedAt: new Date().toISOString(),
        });
        this.finalizeTaskLiveView(started.id, 'error', {
          errorMessage: blockReason,
          warnings: allWarnings,
        });
        this.emit({
          kind: 'task_blocked',
          workSessionId: session.id,
          sessionCode: session.code,
          task: blockedTask,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          reason: blockReason,
          ...(outcomeDecision.errorCategory
            ? { errorCategory: outcomeDecision.errorCategory }
            : {}),
        });
        this.emitTasksChanged('work_session', session.id);
        options.callbacks?.onTaskBlocked?.(blockedTask, blockReason);
        return {
          task: blockedTask,
          warnings: allWarnings,
          ...(preflightWarnings.length > 0 ? { preflightWarnings } : {}),
          ...(prematureProgressWarning ? { prematureProgressWarning } : {}),
          rawOutput: finalOutput,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          agentRef: resolved.agentRef,
          bindingLabel,
          ...(contextReuseDecision ? { contextReuseDecision } : {}),
          outcomeDecision,
        };
      }

      recordReuseObservationOnce();
      this.consecutiveFailuresBySession.set(session.id, 0);
      this.taskFailureEvidenceByTaskId.delete(started.id);
      this.taskOutcomeByTaskId.set(started.id, outcomeDecision);

      const completed = this.store.updateSessionTask(started.id, {
        status: 'done',
        summary,
        artifacts,
        finishedAt: new Date().toISOString(),
      });
      if (this.isArtifactHandoffEnabled()) {
        const effectiveWorkspaceRoot =
          session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
        this.taskHandoffEvidenceByTaskId.set(
          completed.id,
          captureTaskHandoffEvidence({
            workSessionId: session.id,
            domainId: session.domainId,
            workspaceRoot: effectiveWorkspaceRoot,
            task: completed,
            rawOutput: finalOutput,
            preflightWarnings,
            ...(outcomeDecision.blockingFindings && outcomeDecision.blockingFindings.length > 0
              ? { blockingFindings: outcomeDecision.blockingFindings }
              : {}),
          }),
        );
      }
      const completedKey = started.key ?? started.id;
      const baseHistory = this.stickyWorkerTaskHistory.get(sid) ?? [...reusedFromKeys];
      if (!baseHistory.includes(completedKey)) {
        this.stickyWorkerTaskHistory.set(sid, [...baseHistory, completedKey]);
      } else if (!this.stickyWorkerTaskHistory.has(sid)) {
        this.stickyWorkerTaskHistory.set(sid, baseHistory);
      }
      this.finalizeTaskLiveView(started.id, 'done', { warnings: allWarnings });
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
        ...(contextReuseDecision ? { contextReuseDecision } : {}),
        outcomeDecision,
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
        emitTaskCancelled(
          err instanceof Error ? err.message : 'Task execution aborted by caller',
          { settled: true },
        );
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const taskDomainSlugOnError = this.store.getDomainById(session.domainId)?.slug;
      this.issueLog?.recordRuntimeError({
        level: 'error',
        source: 'session_task',
        code: 'TASK_FAILED',
        error: err,
        message: message || `Task '${started.key ?? started.id}' failed`,
        ...(taskDomainSlugOnError ? { domainSlug: taskDomainSlugOnError } : {}),
        ...(started.workerSessionId ? { sessionId: started.workerSessionId } : {}),
        workSessionId: session.id,
        workSessionCode: session.code,
        ...(started.key ? { taskKey: started.key } : {}),
        agentRef: resolved.agentRef,
        ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
        metadata: {
          taskId: started.id,
          attempts: started.attempts,
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          ...(err instanceof WorkerOutcomeFailureError
            ? {
                errorCategory: err.errorCategory,
                hasExternalSideEffect: err.hasExternalSideEffect,
              }
            : {}),
        },
      });
      const effectiveWorkspaceRoot =
        session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
      const isTaskReadOnly = Boolean(
        (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
          resolved.binding.permissionMode === 'readonly',
      );
      const extractedFailure = extractStructuredFailureEvidence(message, {
        taskObjective: started.objective,
        isReadOnly: isTaskReadOnly,
        workspaceRoot: effectiveWorkspaceRoot,
        logRefId: `${session.code}:${started.key ?? started.id}:attempt-${started.attempts}`,
      });
      const enrichedFailure =
        err instanceof WorkerOutcomeFailureError && err.hasExternalSideEffect
          ? {
              ...extractedFailure,
              hasExternalSideEffect: true,
              ...(err.sideEffectReason
                ? { sideEffectReason: err.sideEffectReason }
                : extractedFailure.sideEffectReason
                  ? { sideEffectReason: extractedFailure.sideEffectReason }
                  : {}),
            }
          : extractedFailure;
      this.taskFailureEvidenceByTaskId.set(started.id, enrichedFailure);
      this.taskHandoffEvidenceByTaskId.delete(started.id);
      let failedTask = this.store.getSessionTaskById(started.id) ?? started;
      if (failedTask.status !== 'failed') {
        failedTask = this.store.updateSessionTask(started.id, {
          status: 'failed',
          error: message,
          finishedAt: new Date().toISOString(),
        });
        this.finalizeTaskLiveView(started.id, 'error', { errorMessage: message });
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
      } else {
        this.finalizeTaskLiveView(started.id, 'error', { errorMessage: message });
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
      if (this.activeTaskLiveByTaskId.has(started.id)) {
        emitTaskCancelled('Task execution aborted by caller', { settled: true });
      } else {
        this.finalizeTaskLiveView(started.id, 'cancelled');
      }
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
      const wsMcp = await this.resolveOptionalBridgeWithBudget(
        this.defaultWorkSessionMcpBridgeProvider
          ? () => this.defaultWorkSessionMcpBridgeProvider!(active)
          : undefined,
        true,
      );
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
      let finalSession: WorkSession;
      if (options.enterWaiting) {
        finalSession = this.workSessions.transitionWorkSession(active.id, 'waiting', {
          verificationSummary: summary,
          reason: 'Direct execution finished; awaiting confirmation',
          actor: 'agent',
        }).session;
      } else {
        try {
          finalSession = this.workSessions.completeWorkSession(active.id, {
            verificationSummary: summary,
            reason: 'Direct execution completed',
            actor: 'agent',
          });
        } catch (gateErr) {
          if (gateErr instanceof VerificationGateError) {
            finalSession = this.workSessions.transitionWorkSession(active.id, 'waiting', {
              verificationSummary: summary,
              reason: gateErr.message.slice(0, 300),
              actor: 'system',
            }).session;
          } else {
            throw gateErr;
          }
        }
      }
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
      /** Phase 3 B6: enable/disable dynamic backfill scheduling within this approved batch. */
      readonly dynamicBackfill?: boolean;
      /** Internal hook from TaskDispatchManager to synchronize backfill claims & approval yield. */
      readonly dispatchControls?: DynamicDispatchControls;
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
    const dynamicBackfillActive =
      this.isDynamicBackfillEnabled() &&
      options.dynamicBackfill !== false &&
      (options.mode === 'batch' || options.dynamicBackfill === true);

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
      // In next_wave, keep legacy slice(0, concurrency) unless caller explicitly opts into dynamicBackfill=true.
      targets =
        options.dynamicBackfill === true && dynamicBackfillActive
          ? runnable
          : runnable.slice(0, concurrency);
    }

    const executed: TaskWaveTaskReport[] = [];
    const failedKeys: string[] = [];
    const retryBudgetExhaustedKeys: string[] = [];
    const backfilledKeys: string[] = [];
    let sessionPaused = false;
    let pauseReason: string | undefined;
    let dynamicBackfillUsed = false;
    let backfillStoppedReason: 'task_failed' | 'session_paused' | 'cancelled' | undefined;

    const recordSettledTask = (
      orig: SessionTask,
      res: PromiseSettledResult<Awaited<ReturnType<SessionTaskService['runTask']>>>,
      startedAtMs: number,
    ): void => {
      const fresh = this.store.getSessionTaskById(orig.id) ?? orig;
      const durationMs =
        fresh.startedAt && fresh.finishedAt
          ? Math.max(0, Date.parse(fresh.finishedAt) - Date.parse(fresh.startedAt))
          : Math.max(0, Date.now() - startedAtMs);
      let rawOutput: string | undefined;
      let preflightWarnings: readonly string[] | undefined;
      let prematureProgressWarning: string | undefined;
      let effectiveRoleId: SpecialistRoleId | undefined = fresh.roleId;
      let agentRef: string | undefined;
      let bindingLabel: string | undefined;
      let outcomeDecision: WorkerOutcomeDecision | undefined = this.taskOutcomeByTaskId.get(fresh.id);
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
        outcomeDecision = res.value.outcomeDecision ?? outcomeDecision;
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
        ...(outcomeDecision?.errorCategory ? { errorCategory: outcomeDecision.errorCategory } : {}),
        ...(outcomeDecision?.missingItems && outcomeDecision.missingItems.length > 0
          ? { missingItems: outcomeDecision.missingItems }
          : {}),
        ...(outcomeDecision?.reviewVerdict ? { reviewVerdict: outcomeDecision.reviewVerdict } : {}),
        ...(outcomeDecision?.blockingFindings && outcomeDecision.blockingFindings.length > 0
          ? { blockingFindings: outcomeDecision.blockingFindings }
          : {}),
        durationMs,
        ...(taskTokenUsage.totalTokens > 0 ? { tokenUsage: taskTokenUsage } : {}),
      });
    };

    if (targets.length > 0) {
      const effectiveStickyWorker = options.stickyWorker ?? true;
      const waveBatchId = `wave_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

      if (!dynamicBackfillActive || targets.length <= 1) {
        // Legacy whole-chunk barrier execution (also rollback path when ORC_EXP_DYNAMIC_BACKFILL=0)
        for (let i = 0; i < targets.length; i += concurrency) {
          if (sessionPaused || options.signal?.aborted) break;
          if (this.store.getWorkSessionById(session.id)?.status === 'paused') {
            sessionPaused = true;
            break;
          }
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
                batchId: waveBatchId,
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.callbacks ? { callbacks: options.callbacks } : {}),
              }),
            ),
          );
          settled.forEach((res, idx) => {
            recordSettledTask(chunk[idx]!, res, chunkStartedAt);
          });
        }
      } else {
        // Phase 3 B6: Dynamic backfill scheduler strictly bounded to this approved batch (`targets`).
        // Recomputes ready tasks on every individual completion or approval yield while enforcing:
        // - Active compute slots strictly <= `concurrency`
        // - Only independent read-only tasks backfill alongside active peers
        // - Shared write paths, unclear scope, or unsatisfied dependencies are strictly serialized
        // - Approval yield preserves task execution identity and re-acquires a compute slot on resume
        // - Stops backfilling immediately on any task failure, session pause, or cancel
        dynamicBackfillUsed = true;
        const startedIds = new Set<string>();
        const activeOwned = new Map<
          string,
          { readonly task: SessionTask; readonly profile: TaskConcurrencyProfile }
        >();
        const approvalYieldedIds = new Set<string>();
        let activeComputeCount = 0;
        let hasInitialWaveLaunched = false;
        const inFlightPromises = new Set<Promise<void>>();
        const resumePermitWaiters: Array<(granted: boolean) => void> = [];

        const shouldStopBackfill = (): boolean => {
          if (backfillStoppedReason) return true;
          if (options.signal?.aborted) {
            backfillStoppedReason = 'cancelled';
            return true;
          }
          if (sessionPaused || this.store.getWorkSessionById(session.id)?.status === 'paused') {
            sessionPaused = true;
            backfillStoppedReason = 'session_paused';
            return true;
          }
          if (failedKeys.length > 0) {
            backfillStoppedReason = 'task_failed';
            return true;
          }
          return false;
        };

        const flushResumeWaitersOnAbort = (): void => {
          backfillStoppedReason = backfillStoppedReason ?? 'cancelled';
          while (resumePermitWaiters.length > 0) {
            const resolve = resumePermitWaiters.shift()!;
            resolve(false);
          }
        };
        if (options.signal) {
          options.signal.addEventListener('abort', flushResumeWaitersOnAbort, { once: true });
        }

        const acquireResumePermit = (): Promise<boolean> => {
          if (options.signal?.aborted) return Promise.resolve(false);
          if (activeComputeCount < concurrency) {
            activeComputeCount += 1;
            return Promise.resolve(true);
          }
          return new Promise<boolean>((resolve) => {
            resumePermitWaiters.push(resolve);
          });
        };

        const launchTask = (
          taskToRun: SessionTask,
          profile: TaskConcurrencyProfile,
          isBackfill: boolean,
        ): void => {
          const taskKey = taskToRun.key ?? taskToRun.id;
          if (
            options.dispatchControls &&
            !options.dispatchControls.claimTask(taskToRun.id, taskKey, { isBackfill })
          ) {
            startedIds.add(taskToRun.id);
            return;
          }
          startedIds.add(taskToRun.id);
          activeOwned.set(taskToRun.id, { task: taskToRun, profile });
          activeComputeCount += 1;
          if (isBackfill) {
            backfilledKeys.push(taskKey);
          }

          let holdingComputePermit = true;
          const startedAtMs = Date.now();

          const baseCallbacks = options.callbacks;
          const wrappedCallbacks: TaskRunCallbacks | undefined = baseCallbacks?.onAskPermission
            ? {
                ...baseCallbacks,
                onAskPermission: async (req, kind) => {
                  if (holdingComputePermit) {
                    holdingComputePermit = false;
                    activeComputeCount = Math.max(0, activeComputeCount - 1);
                    approvalYieldedIds.add(taskToRun.id);
                    options.dispatchControls?.setApprovalYield(taskToRun.id, taskKey, true);
                    // Allow eligible independent read-only backfill while this task awaits human approval
                    queueMicrotask(() => grantPermitsOrSchedule());
                  }
                  try {
                    return await baseCallbacks.onAskPermission!(req, kind);
                  } finally {
                    const granted = await acquireResumePermit();
                    approvalYieldedIds.delete(taskToRun.id);
                    options.dispatchControls?.setApprovalYield(taskToRun.id, taskKey, false);
                    if (granted) {
                      holdingComputePermit = true;
                    }
                  }
                },
              }
            : baseCallbacks;

          let p!: Promise<void>;
          p = (async () => {
            try {
              const value = await this.runTask(session.id, taskKey, {
                permissionMode: effectivePermissionMode,
                enforceRetryLimit: true,
                maxRetries: MAX_TASK_RETRIES,
                ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
                stickyWorker: effectiveStickyWorker,
                batchId: waveBatchId,
                ...(options.signal ? { signal: options.signal } : {}),
                ...(wrappedCallbacks ? { callbacks: wrappedCallbacks } : {}),
              });
              recordSettledTask(taskToRun, { status: 'fulfilled', value }, startedAtMs);
            } catch (reason) {
              recordSettledTask(taskToRun, { status: 'rejected', reason }, startedAtMs);
              if (isAbortError(reason, options.signal)) {
                backfillStoppedReason = backfillStoppedReason ?? 'cancelled';
              } else {
                backfillStoppedReason =
                  backfillStoppedReason ?? (sessionPaused ? 'session_paused' : 'task_failed');
              }
            } finally {
              activeOwned.delete(taskToRun.id);
              approvalYieldedIds.delete(taskToRun.id);
              options.dispatchControls?.setApprovalYield(taskToRun.id, taskKey, false);
              if (holdingComputePermit) {
                holdingComputePermit = false;
                activeComputeCount = Math.max(0, activeComputeCount - 1);
              }
              inFlightPromises.delete(p);
              grantPermitsOrSchedule();
            }
          })();

          inFlightPromises.add(p);
        };

        const grantPermitsOrSchedule = (): void => {
          // 1. Always prioritize approval-resuming tasks so execution identity resumes without exceeding concurrency
          while (activeComputeCount < concurrency && resumePermitWaiters.length > 0) {
            const resolveResume = resumePermitWaiters.shift()!;
            activeComputeCount += 1;
            resolveResume(true);
          }

          if (shouldStopBackfill()) return;
          if (activeComputeCount >= concurrency) return;

          // 2. Recompute ready tasks strictly within the approved batch `targets`
          const freshAll = this.store.listSessionTasks('work_session', session.id);
          const freshKeyed = freshAll.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
          const freshById = new Map(freshAll.map((t) => [t.id, t]));
          const doneOrSkippedKeys = new Set(
            freshKeyed
              .filter((t) => t.status === 'done' || t.status === 'skipped')
              .map((t) => t.key!),
          );

          while (activeComputeCount < concurrency && !shouldStopBackfill()) {
            const activeProfiles = Array.from(activeOwned.values()).map((x) => x.profile);
            let picked: { readonly task: SessionTask; readonly profile: TaskConcurrencyProfile } | undefined;

            for (const orig of targets) {
              if (startedIds.has(orig.id)) continue;
              const cur = freshById.get(orig.id);
              if (!cur || cur.status !== 'pending' || isPendingWorkerProposal(cur)) continue;
              // Unsatisfied or failed dependencies cannot run
              if (cur.dependsOn.some((dep) => !doneOrSkippedKeys.has(dep))) continue;
              if (isSessionTaskBlockedByFailure(cur, freshKeyed)) continue;

              const profile = classifyTaskForDynamicBackfill(cur);
              // Serialize tasks with shared write paths or unclear scope
              if (hasConcurrencyConflictWithActive(profile, activeProfiles)) continue;
              // Dynamic backfill alongside active peer(s) is strictly limited to independent read-only tasks
              if (hasInitialWaveLaunched && activeOwned.size > 0 && !profile.isReadOnly) {
                continue;
              }
              picked = { task: cur, profile };
              break;
            }

            if (!picked) break;
            const isBackfill = hasInitialWaveLaunched && activeOwned.size > 0;
            launchTask(picked.task, picked.profile, isBackfill);
          }

          hasInitialWaveLaunched = true;
        };

        try {
          grantPermitsOrSchedule();
          while (inFlightPromises.size > 0) {
            await Promise.race(inFlightPromises);
            grantPermitsOrSchedule();
          }
        } finally {
          if (options.signal) {
            options.signal.removeEventListener('abort', flushResumeWaitersOnAbort);
          }
        }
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
          t.status === 'blocked' ||
          (t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed)),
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
    const blockedExecuted = executed
      .filter((e) => e.status === 'blocked')
      .map((e) => `${e.key ?? e.id}${e.errorCategory ? ` (${e.errorCategory})` : ''}`);
    if (blockedExecuted.length > 0) {
      guidanceParts.push(
        `Blocked task(s): ${blockedExecuted.join(', ')}. Inspect original output via task_get_output and verify artifacts/remote state before deciding next step; do NOT create synonymous replacement tasks to bypass the ${MAX_TASK_ATTEMPTS}-attempt budget.`,
      );
    }
    const reviewFailExecuted = executed.filter(
      (e) => e.status === 'done' && e.reviewVerdict === 'FAIL',
    );
    if (reviewFailExecuted.length > 0) {
      const reviewDesc = reviewFailExecuted
        .map(
          (e) =>
            `${e.key ?? e.id} (${e.blockingFindings?.length ?? 0} blocking finding(s))`,
        )
        .join(', ');
      guidanceParts.push(
        `Reviewer reported FAIL on ${reviewDesc}: code acceptance remains blocked until findings are remediated and re-verified.`,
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
      ...(dynamicBackfillUsed ? { dynamicBackfillUsed: true } : {}),
      ...(backfilledKeys.length > 0 ? { backfilledKeys } : {}),
      ...(backfillStoppedReason ? { backfillStoppedReason } : {}),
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
      readonly dynamicBackfill?: boolean;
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
    const effectiveDynamicBackfill =
      this.isDynamicBackfillEnabled() &&
      options.dynamicBackfill !== false &&
      (options.mode === 'batch' || options.mode === 'all' || options.dynamicBackfill === true);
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
      if (
        options.mode === 'all' ||
        (options.mode === 'next_wave' &&
          options.dynamicBackfill === true &&
          effectiveDynamicBackfill)
      ) {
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
      if (
        options.mode === 'batch' &&
        (task.status === 'done' || task.status === 'skipped' || task.status === 'cancelled')
      ) {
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
      dynamicBackfill: effectiveDynamicBackfill && targets.length > 1,
      execute: async (sessionSignal, onTaskSettled, controls) => {
        const wrappedCallbacks: TaskRunCallbacks = {
          ...(options.callbacks ?? {}),
          onTaskFinish: (task, warnings) => {
            options.callbacks?.onTaskFinish?.(task, warnings);
            onTaskSettled(task.id, task.key ?? task.id, 'done');
          },
          onTaskBlocked: (task, reason) => {
            options.callbacks?.onTaskBlocked?.(task, reason);
            onTaskSettled(task.id, task.key ?? task.id, 'blocked');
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
          dynamicBackfill: effectiveDynamicBackfill,
          dispatchControls: controls,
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
        const blockedKeys: string[] = [];
        const seenCompleted = new Set<string>();
        const seenRunning = new Set<string>();
        const seenFailed = new Set<string>();
        const seenBlocked = new Set<string>();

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
          } else if (task?.status === 'blocked') {
            if (!seenBlocked.has(key)) {
              seenBlocked.add(key);
              blockedKeys.push(key);
            }
          } else if (task?.status === 'failed') {
            if (!seenFailed.has(key)) {
              seenFailed.add(key);
              failedKeys.push(key);
            }
          }
        }

        for (const key of ctx.settledCompletedKeys) {
          if (!seenCompleted.has(key) && !seenRunning.has(key) && !seenBlocked.has(key) && !seenFailed.has(key)) {
            seenCompleted.add(key);
            completedKeys.push(key);
          }
        }
        for (const key of ctx.settledBlockedKeys ?? []) {
          if (!seenBlocked.has(key) && !seenRunning.has(key)) {
            seenBlocked.add(key);
            blockedKeys.push(key);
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
          ...(blockedKeys.length > 0 ? { blockedKeys } : {}),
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
        const hasActiveLive = this.activeTaskLiveByTaskId.has(task.id);
        if (!hasActiveLive) {
          this.finalizeTaskLiveView(task.id, 'cancelled');
        }
        this.emit({
          kind: 'task_cancelled',
          workSessionId,
          sessionCode: sessionCode || workSessionId,
          task: task.workerSessionId ? task : { ...task, workerSessionId },
          reason: 'Work session active dispatches cancelled',
          ...(hasActiveLive ? { settled: false } : { settled: true }),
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
    if (session.status !== 'active') {
      return { accepted: false, reason: 'session_not_active' };
    }
    const allTasks = this.store.listSessionTasks('work_session', session.id);
    if (allTasks.some((t) => t.taskKind !== 'proposal' && t.status === 'waiting_approval')) {
      return { accepted: false, reason: 'waiting_approval' };
    }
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

  consumeYieldWait(
    workSessionId: string,
    turnSeq?: number,
    runId?: string,
  ): PendingYieldWait | undefined {
    return this.dispatchManager.consumeYieldWait(workSessionId, turnSeq, runId);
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
      new Set([
        ...result.completedKeys,
        ...result.failedKeys,
        ...(result.blockedKeys ?? []),
      ]),
    );
    const completedDelta: CompactTaskCompletedDeltaItem[] = [];
    let hasPermissionDenial = false;
    for (const key of settledKeys) {
      const taskRow = byKey.get(key);
      const outcomeMeta = taskRow ? this.taskOutcomeByTaskId.get(taskRow.id) : undefined;
      if (outcomeMeta?.errorCategory === 'permission_denied') {
        hasPermissionDenial = true;
      }
      if (reportedSet?.has(key)) continue;
      const execItem = executedByKey.get(key);
      const status: 'done' | 'failed' | 'blocked' =
        result.failedKeys.includes(key) || execItem?.status === 'failed' || taskRow?.status === 'failed'
          ? 'failed'
          : (result.blockedKeys?.includes(key) ?? false) ||
              execItem?.status === 'blocked' ||
              taskRow?.status === 'blocked'
            ? 'blocked'
            : 'done';
      const rawSummary = (execItem?.summary ?? taskRow?.summary)?.trim();
      const summary = rawSummary ? clipHeadTail(rawSummary, 240) : undefined;
      const artifacts = sanitizeArtifacts(execItem?.artifacts ?? taskRow?.artifacts ?? []);
      const rawError = (execItem?.error ?? taskRow?.error)?.trim();
      const error = rawError ? clipHeadTail(rawError, 240) : undefined;
      const errorCategory = execItem?.errorCategory ?? outcomeMeta?.errorCategory;
      if (errorCategory === 'permission_denied') {
        hasPermissionDenial = true;
      }
      const hasExternalSideEffect = outcomeMeta?.hasExternalSideEffect || undefined;
      const reviewVerdict = outcomeMeta?.reviewVerdict;
      const blockingFindings =
        outcomeMeta?.blockingFindings && outcomeMeta.blockingFindings.length > 0
          ? outcomeMeta.blockingFindings.slice(0, 6).map((f) => clipHeadTail(f, 180))
          : undefined;
      const attempts = execItem?.attempts ?? taskRow?.attempts;
      const remainingRetries =
        execItem?.remainingRetries ??
        ((status === 'failed' || status === 'blocked') && attempts !== undefined
          ? Math.max(0, MAX_TASK_ATTEMPTS - attempts)
          : undefined);
      const needsOutputRef =
        status === 'failed' ||
        status === 'blocked' ||
        !summary ||
        (rawSummary !== undefined && rawSummary.length > 240) ||
        reviewVerdict === 'FAIL';
      const outputRef = needsOutputRef ? `task_get_output({ taskRef: "${key}" })` : undefined;

      completedDelta.push({
        key,
        status,
        ...(summary ? { summary } : {}),
        ...(outputRef ? { outputRef } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(error ? { error } : {}),
        ...(errorCategory ? { errorCategory } : {}),
        ...(hasExternalSideEffect ? { hasExternalSideEffect: true } : {}),
        ...(reviewVerdict ? { reviewVerdict } : {}),
        ...(blockingFindings ? { blockingFindings } : {}),
        ...((status === 'failed' || status === 'blocked') && attempts !== undefined ? { attempts } : {}),
        ...((status === 'failed' || status === 'blocked') && remainingRetries !== undefined
          ? { remainingRetries }
          : {}),
      });
      if (markDelta) {
        reportedSet?.add(key);
      }
    }

    // First terminal return MUST always carry results or retrievable references even if earlier polls drained deltas
    const settledRefs =
      result.status === 'completed' && completedDelta.length === 0 && settledKeys.length > 0
        ? settledKeys.map((key) => {
            const taskRow = byKey.get(key);
            const status: 'done' | 'failed' | 'blocked' = result.failedKeys.includes(key)
              ? 'failed'
              : (result.blockedKeys?.includes(key) ?? false) || taskRow?.status === 'blocked'
                ? 'blocked'
                : 'done';
            return {
              key,
              status,
              outputRef: `task_get_output({ taskRef: "${key}" })`,
            };
          })
        : undefined;

    const blockedKeys = Array.from(
      new Set([
        ...(result.blockedKeys ?? []),
        ...(result.waveResult?.blockedKeys ?? []),
        ...result.remainingTasks
          .filter((t) => t.status === 'blocked' || t.blockedByFailure)
          .map((t) => t.key),
      ]),
    );

    const rawProposals =
      result.waveResult?.pendingProposals ??
      allTasks.filter((t) => isPendingWorkerProposal(t));
    const pendingProposals = rawProposals.slice(0, 50).map((p) => ({
      id: p.id,
      ...('key' in p && typeof p.key === 'string' && p.key ? { key: p.key } : {}),
      title: p.title,
    }));

    const sessionPaused =
      result.waveResult?.sessionPaused || session.status === 'paused' || undefined;
    const pauseReason =
      result.waveResult?.pauseReason ??
      (sessionPaused ? this.getLatestPauseReason(session.id) : undefined);

    const waitingApprovalByKey = new Map<
      string,
      { readonly key: string; readonly title: string; readonly pendingApproval?: TaskPendingApprovalInfo }
    >();
    for (const rem of result.remainingTasks) {
      if (rem.status !== 'waiting_approval') continue;
      const taskRow = byKey.get(rem.key);
      const pendingApproval =
        rem.pendingApproval ??
        (taskRow ? this.pendingApprovalsByTaskId.get(taskRow.id) : undefined);
      waitingApprovalByKey.set(rem.key, {
        key: rem.key,
        title: rem.title,
        ...(pendingApproval ? { pendingApproval } : {}),
      });
    }
    for (const task of allTasks) {
      if (task.status !== 'waiting_approval' || !task.key) continue;
      if (waitingApprovalByKey.has(task.key)) continue;
      const pendingApproval = this.pendingApprovalsByTaskId.get(task.id);
      waitingApprovalByKey.set(task.key, {
        key: task.key,
        title: task.title,
        ...(pendingApproval ? { pendingApproval } : {}),
      });
    }
    const waitingApprovalTasks = Array.from(waitingApprovalByKey.values());

    const isNoChangeTimeout =
      result.timedOut &&
      result.status === 'running' &&
      completedDelta.length === 0 &&
      !result.cancelledWait;

    const nextAction = sessionPaused
      ? 'session_paused_await_resume'
      : waitingApprovalTasks.length > 0
        ? 'await_user_approval'
        : hasPermissionDenial
          ? 'report_permission_denial_no_replay'
          : isNoChangeTimeout
            ? 'wait_or_yield'
            : result.status === 'completed'
              ? result.failedKeys.length > 0 || blockedKeys.length > 0
                ? 'inspect_failed_or_blocked'
                : result.nextRunnableKeys.length > 0
                  ? 'dispatch_next_wave'
                  : 'verify_and_complete'
              : 'wait_running';

    return {
      runId: result.runId,
      status: result.status,
      timedOut: result.timedOut,
      ...(result.cancelledWait ? { cancelledWait: true } : {}),
      ...(result.runningKeys.length > 0 ? { runningKeys: result.runningKeys } : {}),
      failedKeys: result.failedKeys,
      blockedKeys,
      completed: completedDelta,
      ...(settledRefs && settledRefs.length > 0 ? { settledRefs } : {}),
      ...(waitingApprovalTasks.length > 0 ? { waitingApprovalTasks } : {}),
      ...(hasPermissionDenial ? { hasPermissionDenial: true } : {}),
      ...(result.nextRunnableKeys.length > 0 ? { nextRunnableKeys: result.nextRunnableKeys } : {}),
      ...(result.remainingTasks.length > 0 && !isNoChangeTimeout
        ? { remainingCount: result.remainingTasks.length }
        : {}),
      ...(sessionPaused ? { sessionPaused: true } : {}),
      ...(pauseReason ? { pauseReason } : {}),
      ...(pendingProposals.length > 0 ? { pendingProposals } : {}),
      nextAction,
      ...(!isNoChangeTimeout && result.hint ? { hint: result.hint } : {}),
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

  /**
   * Re-queries authoritative state from SQLite store and dispatch manager when a dispatch snapshot
   * is unavailable (e.g. pruned/reset/closed/process restart), NEVER synthesizing a fake `completed` success.
   * Always preserves model-actionable failures, blockers, waiting approvals, pending proposals, and paused state.
   */
  async getAuthoritativeYieldResumeSnapshot(
    sessionRef: string,
    runId: string,
  ): Promise<CompactTaskWaitResult> {
    const direct = await this.getCompactDispatchSnapshot(sessionRef, runId);
    if (direct) return direct;

    const session = this.workSessions.getWorkSession(sessionRef);
    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const keyedTasks = allTasks.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
    const activeManagerIds = new Set(this.dispatchManager.getRunningTaskIds(session.id));

    const runningKeys: string[] = [];
    const staleInProgressKeys: string[] = [];
    const failedKeys: string[] = [];
    const blockedKeys: string[] = [];
    const waitingApprovalTasks: Array<{
      readonly key: string;
      readonly title: string;
      readonly pendingApproval?: TaskPendingApprovalInfo;
    }> = [];
    const completedItems: CompactTaskCompletedDeltaItem[] = [];
    let hasPermissionDenial = false;

    for (const task of keyedTasks) {
      const key = task.key!;
      const outcomeMeta = this.taskOutcomeByTaskId.get(task.id);
      if (outcomeMeta?.errorCategory === 'permission_denied') {
        hasPermissionDenial = true;
      }
      if (task.status === 'waiting_approval') {
        const pendingApproval = this.pendingApprovalsByTaskId.get(task.id);
        waitingApprovalTasks.push({
          key,
          title: task.title,
          ...(pendingApproval ? { pendingApproval } : {}),
        });
        blockedKeys.push(key);
      } else if (activeManagerIds.has(task.id)) {
        runningKeys.push(key);
      } else if (task.status === 'in_progress') {
        // Persisted `in_progress` with no live worker in DispatchManager (e.g. after process restart):
        // mark for verification instead of claiming still running or blindly re-dispatching.
        staleInProgressKeys.push(key);
        blockedKeys.push(key);
      } else if (task.status === 'failed') {
        failedKeys.push(key);
        const error = task.error?.trim() ? clipHeadTail(task.error.trim(), 240) : undefined;
        completedItems.push({
          key,
          status: 'failed',
          outputRef: `task_get_output({ taskRef: "${key}" })`,
          ...(error ? { error } : {}),
          ...(outcomeMeta?.errorCategory ? { errorCategory: outcomeMeta.errorCategory } : {}),
          ...(outcomeMeta?.hasExternalSideEffect ? { hasExternalSideEffect: true } : {}),
          attempts: task.attempts,
          remainingRetries: Math.max(0, MAX_TASK_ATTEMPTS - task.attempts),
        });
      } else if (
        task.status === 'blocked' ||
        (task.status === 'pending' && isSessionTaskBlockedByFailure(task, keyedTasks))
      ) {
        blockedKeys.push(key);
        if (task.status === 'blocked') {
          const error = task.error?.trim() ? clipHeadTail(task.error.trim(), 240) : undefined;
          completedItems.push({
            key,
            status: 'blocked',
            outputRef: `task_get_output({ taskRef: "${key}" })`,
            ...(error ? { error } : {}),
            ...(outcomeMeta?.errorCategory ? { errorCategory: outcomeMeta.errorCategory } : {}),
            ...(outcomeMeta?.hasExternalSideEffect ? { hasExternalSideEffect: true } : {}),
            attempts: task.attempts,
            remainingRetries: Math.max(0, MAX_TASK_ATTEMPTS - task.attempts),
          });
        }
      } else if (task.status === 'done') {
        let reviewVerdict = outcomeMeta?.reviewVerdict;
        let rawBlockingFindings = outcomeMeta?.blockingFindings;
        if (!reviewVerdict && task.roleId === 'reviewer') {
          const fullOutput = this.resolveTaskFullAssistantOutput(session, task);
          if (fullOutput.trim()) {
            const parsedReview = extractReviewVerdictAndFindings(fullOutput);
            reviewVerdict = parsedReview.reviewVerdict;
            if (parsedReview.blockingFindings.length > 0) {
              rawBlockingFindings = parsedReview.blockingFindings;
            }
          }
        }
        const hasBlockingReview =
          reviewVerdict === 'FAIL' ||
          Boolean(rawBlockingFindings && rawBlockingFindings.length > 0);
        if (hasBlockingReview) {
          const summary = task.summary?.trim() ? clipHeadTail(task.summary.trim(), 240) : undefined;
          const artifacts = sanitizeArtifacts(task.artifacts ?? []);
          const blockingFindings =
            rawBlockingFindings && rawBlockingFindings.length > 0
              ? rawBlockingFindings.slice(0, 6).map((f) => clipHeadTail(f, 180))
              : undefined;
          completedItems.push({
            key,
            status: 'done',
            ...(summary ? { summary } : {}),
            outputRef: `task_get_output({ taskRef: "${key}" })`,
            ...(artifacts.length > 0 ? { artifacts } : {}),
            ...(reviewVerdict ? { reviewVerdict } : {}),
            ...(blockingFindings ? { blockingFindings } : {}),
          });
        }
      }
    }

    const pendingProposals = allTasks
      .filter((t) => isPendingWorkerProposal(t))
      .slice(0, 50)
      .map((p) => ({
        id: p.id,
        ...(p.key ? { key: p.key } : {}),
        title: p.title,
      }));

    const sessionPaused = session.status === 'paused' || undefined;
    const pauseReason = sessionPaused ? this.getLatestPauseReason(session.id) : undefined;
    const remainingTasks = keyedTasks.filter(
      (t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled',
    );
    const nextRunnableKeys =
      sessionPaused || staleInProgressKeys.length > 0 || waitingApprovalTasks.length > 0
        ? []
        : getRunnableSessionTasks(keyedTasks)
            .filter(
              (t) =>
                !isSessionTaskBlockedByFailure(t, keyedTasks) &&
                !activeManagerIds.has(t.id),
            )
            .map((t) => t.key!);

    const nextAction = sessionPaused
      ? 'session_paused_await_resume'
      : waitingApprovalTasks.length > 0
        ? 'await_user_approval'
        : staleInProgressKeys.length > 0
          ? 'verify_persisted_state_before_redispatch'
          : hasPermissionDenial
            ? 'report_permission_denial_no_replay'
            : 'verify_task_list_summary';

    return {
      runId,
      status: runningKeys.length > 0 ? 'running' : 'unknown',
      timedOut: false,
      snapshotMissing: true,
      authoritativeFallback: true,
      ...(runningKeys.length > 0 ? { runningKeys } : {}),
      ...(staleInProgressKeys.length > 0 ? { staleInProgressKeys } : {}),
      ...(waitingApprovalTasks.length > 0 ? { waitingApprovalTasks } : {}),
      failedKeys,
      blockedKeys: Array.from(new Set(blockedKeys)),
      completed: completedItems,
      ...(hasPermissionDenial ? { hasPermissionDenial: true } : {}),
      ...(nextRunnableKeys.length > 0 ? { nextRunnableKeys } : {}),
      ...(remainingTasks.length > 0 ? { remainingCount: remainingTasks.length } : {}),
      ...(sessionPaused ? { sessionPaused: true } : {}),
      ...(pauseReason ? { pauseReason } : {}),
      ...(pendingProposals.length > 0 ? { pendingProposals } : {}),
      nextAction,
      hint:
        staleInProgressKeys.length > 0
          ? 'No active dispatch found (e.g. after process restart); persisted in_progress tasks require verification via task_list({ view: "summary" }) / task_get_output before any re-dispatch.'
          : 'Dispatch snapshot was unavailable; authoritative state was re-queried from store/manager (never synthesized as completed). Verify task_list({ view: "summary" }) before assuming success.',
    };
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
            const latestEffectiveRoleId: SpecialistRoleId | undefined =
              latestTask.roleId ??
              (!latestTask.binding
                ? inferDefaultSpecialistRole({
                    title: latestTask.title,
                    objective: latestTask.objective,
                    ...(latestTask.taskKind ? { taskKind: latestTask.taskKind } : {}),
                    ...(latestTask.stepId ? { stepId: latestTask.stepId } : {}),
                  })
                : undefined);
            const isLatestReadOnly = Boolean(
              (latestEffectiveRoleId && isReadOnlyRole(latestEffectiveRoleId)) ||
                latestTask.binding?.permissionMode === 'readonly',
            );
            const sideEffectBlocked =
              this.isPartialRerunEnabled() &&
              (err instanceof PartialRerunSideEffectBlockedError ||
                Boolean(this.taskFailureEvidenceByTaskId.get(initialTask.id)?.hasExternalSideEffect) ||
                detectExternalSideEffect({
                  taskObjective: latestTask.objective,
                  isReadOnly: isLatestReadOnly,
                  rawOutput: latestTask.error ?? (err instanceof Error ? err.message : String(err)),
                }).hasSideEffect);
            const hasMoreRetries =
              !sideEffectBlocked &&
              retryIdx < maxTaskRetries &&
              latestTask.attempts < maxTaskAttempts;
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
        if (options.enterWaiting) {
          updatedSession = this.workSessions.transitionWorkSession(currentSession.id, 'waiting', {
            verificationSummary,
            reason: 'All tasks completed; awaiting verification',
            actor: 'agent',
          }).session;
        } else {
          try {
            updatedSession = this.workSessions.completeWorkSession(currentSession.id, {
              verificationSummary,
              reason: 'All DAG tasks completed and verified',
              actor: 'agent',
            });
          } catch (gateErr) {
            if (gateErr instanceof VerificationGateError) {
              updatedSession = this.workSessions.transitionWorkSession(
                currentSession.id,
                'waiting',
                {
                  verificationSummary,
                  reason: gateErr.message.slice(0, 300),
                  actor: 'system',
                },
              ).session;
            } else {
              throw gateErr;
            }
          }
        }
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

  private reconcileSessionAfterRetrySuccess(sessionId: string, completedTask: SessionTask): void {
    const freshSession = this.store.getWorkSessionById(sessionId);
    if (
      !freshSession ||
      (freshSession.status !== 'failed' && freshSession.status !== 'paused') ||
      completedTask.status !== 'done'
    ) {
      return;
    }
    const all = this.store.listSessionTasks('work_session', sessionId);
    const executable = all.filter((t) =>
      Boolean(t.key || t.objective.trim() || t.roleId || t.binding),
    );
    const hasFailed = executable.some((t) => t.status === 'failed');
    if (hasFailed) return;

    const allDone =
      executable.length > 0 &&
      executable.every((t) => t.status === 'done' || t.status === 'skipped');
    if (allDone) {
      const summary = executable
        .map((t) => `${t.key ?? t.id}: ${t.summary || 'done'}`)
        .join('; ')
        .slice(0, 500);
      if (freshSession.status === 'failed' || freshSession.status === 'paused') {
        this.workSessions.transitionWorkSession(sessionId, 'active', {
          reason: `Task ${completedTask.key ?? completedTask.id} retry succeeded`,
          actor: 'system',
        });
      }
      const latestWs = this.store.getWorkSessionById(sessionId) ?? freshSession;
      if (latestWs.policy.verificationMode === 'strict') {
        this.workSessions.transitionWorkSession(sessionId, 'waiting', {
          verificationSummary: summary,
          reason: `Task ${completedTask.key ?? completedTask.id} retry succeeded; awaiting strict verification`,
          actor: 'system',
        });
      } else {
        try {
          this.workSessions.completeWorkSession(sessionId, {
            verificationSummary: summary,
            reason: `All tasks done after retrying ${completedTask.key ?? completedTask.id}`,
            actor: 'system',
          });
        } catch (gateErr) {
          if (gateErr instanceof VerificationGateError) {
            this.workSessions.transitionWorkSession(sessionId, 'waiting', {
              verificationSummary: summary,
              reason: gateErr.message.slice(0, 300),
              actor: 'system',
            });
          } else {
            throw gateErr;
          }
        }
      }
    } else {
      this.workSessions.transitionWorkSession(sessionId, 'active', {
        reason: `Task ${completedTask.key ?? completedTask.id} retry succeeded`,
        actor: 'system',
      });
    }
  }

  private buildSingleRetryWaveResult(
    session: WorkSession,
    taskId: string,
    startedAtMs: number,
    outcome:
      | {
          readonly kind: 'done' | 'blocked';
          readonly result: Awaited<ReturnType<SessionTaskService['runTask']>>;
        }
      | {
          readonly kind: 'exhausted';
          readonly error: TaskRetryExhaustedError;
        }
      | {
          readonly kind: 'failed';
          readonly errorMessage: string;
        }
      | {
          readonly kind: 'aborted';
        },
  ): TaskWaveResult {
    const fresh = this.store.getSessionTaskById(taskId);
    const executed: TaskWaveTaskReport[] = [];
    const failedKeys: string[] = [];
    const retryBudgetExhaustedKeys: string[] = [];
    let sessionPaused = false;
    let pauseReason: string | undefined;

    if (fresh) {
      const keyOrId = fresh.key ?? fresh.id;
      const durationMs =
        fresh.startedAt && fresh.finishedAt
          ? Math.max(0, Date.parse(fresh.finishedAt) - Date.parse(fresh.startedAt))
          : Math.max(0, Date.now() - startedAtMs);
      let rawOutput: string | undefined;
      let preflightWarnings: readonly string[] | undefined;
      let effectiveRoleId: SpecialistRoleId | undefined = fresh.roleId;
      let agentRef: string | undefined;
      let bindingLabel: string | undefined;
      let outcomeDecision: WorkerOutcomeDecision | undefined = this.taskOutcomeByTaskId.get(fresh.id);
      let exhausted = false;

      if (outcome.kind === 'done' || outcome.kind === 'blocked') {
        rawOutput = outcome.result.rawOutput?.trim();
        preflightWarnings =
          outcome.result.preflightWarnings && outcome.result.preflightWarnings.length > 0
            ? outcome.result.preflightWarnings
            : undefined;
        effectiveRoleId = outcome.result.effectiveRoleId ?? fresh.roleId;
        agentRef = outcome.result.agentRef;
        bindingLabel = outcome.result.bindingLabel;
        outcomeDecision = outcome.result.outcomeDecision ?? outcomeDecision;
      } else if (outcome.kind === 'exhausted') {
        failedKeys.push(keyOrId);
        exhausted = true;
        bindingLabel = outcome.error.bindingLabel;
        effectiveRoleId = outcome.error.roleId ?? fresh.roleId;
        retryBudgetExhaustedKeys.push(keyOrId);
        if (outcome.error.sessionPaused) {
          sessionPaused = true;
          pauseReason = outcome.error.pauseReason;
        }
      } else if (outcome.kind === 'failed') {
        failedKeys.push(keyOrId);
        if (fresh.attempts >= MAX_TASK_ATTEMPTS) {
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
      const errorText =
        outcome.kind === 'exhausted'
          ? (outcome.error.lastError ?? fresh.error ?? outcome.error.message)
          : outcome.kind === 'failed'
            ? (fresh.error ?? outcome.errorMessage)
            : fresh.error;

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
        artifacts: fresh.artifacts,
        ...(preflightWarnings ? { preflightWarnings } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(outcomeDecision?.errorCategory ? { errorCategory: outcomeDecision.errorCategory } : {}),
        ...(outcomeDecision?.missingItems && outcomeDecision.missingItems.length > 0
          ? { missingItems: outcomeDecision.missingItems }
          : {}),
        ...(outcomeDecision?.reviewVerdict ? { reviewVerdict: outcomeDecision.reviewVerdict } : {}),
        ...(outcomeDecision?.blockingFindings && outcomeDecision.blockingFindings.length > 0
          ? { blockingFindings: outcomeDecision.blockingFindings }
          : {}),
        durationMs,
        ...(taskTokenUsage.totalTokens > 0 ? { tokenUsage: taskTokenUsage } : {}),
      });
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
          .filter(
            (t) =>
              !isSessionTaskBlockedByFailure(t, latestKeyed) &&
              !this.dispatchManager.isTaskRunning(t.id),
          )
          .map((t) => t.key!);
    const blockedKeys = latestKeyed
      .filter(
        (t) =>
          t.status === 'blocked' ||
          (t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed)),
      )
      .map((t) => t.key!);
    const remainingTasks: TaskWaveRemainingTaskSummary[] = latestKeyed
      .filter((t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled')
      .map((t) => ({
        id: t.id,
        key: t.key!,
        title: t.title,
        status: t.status,
        ...(t.roleId ? { roleId: t.roleId } : {}),
        dependsOn: t.dependsOn,
        blockedByFailure: t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed),
      }));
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
        `Retry limit exhausted (${MAX_TASK_RETRIES} retries max) and WorkSession ${session.code} has been AUTOMATICALLY PAUSED${pauseReason ? `: ${pauseReason}` : '.'} STOP retrying, do NOT probe or switch to unconfigured providers/models, and report the failure reason to the user so they can resume ($resume).`,
      );
    } else if (failedKeys.length > 0) {
      const budgetSummary = executed
        .filter((e) => e.status === 'failed')
        .map((e) => `${e.key ?? e.id} (${e.remainingRetries}/${MAX_TASK_RETRIES} retries left)`)
        .join(', ');
      guidanceParts.push(
        `Failed task(s): ${failedKeys.join(', ')}${budgetSummary ? ` [${budgetSummary}]` : ''}.${blockedKeys.length > 0 ? ` Blocked downstream: ${blockedKeys.join(', ')}.` : ''} Strictly keep each role's configured model and retry within the ${MAX_TASK_RETRIES}-retry limit or adapt the DAG.`,
      );
    } else if (outcome.kind === 'aborted') {
      guidanceParts.push('Retry execution was cancelled by session/user abort.');
    } else if (allDone) {
      guidanceParts.push(
        'All scheduled tasks are complete. Verify acceptance criteria and proceed to wrap-up.',
      );
    } else if (nextRunnableKeys.length > 0) {
      guidanceParts.push(`Next runnable: ${nextRunnableKeys.join(', ')}.`);
    }

    return {
      mode: 'single',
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

  dispatchRetryTask(
    sessionRef: string,
    taskRef: string,
    options?: DispatchRetryTaskOptions,
  ): TaskRetryDispatchResult {
    if (!this.isAsyncRetryEnabled()) {
      throw new Error('Async retry is disabled (ORC_EXP_ASYNC_RETRY=0).');
    }

    let requestId: string | undefined;
    if (options?.requestId !== undefined) {
      const trimmed = typeof options.requestId === 'string' ? options.requestId.trim() : '';
      if (!trimmed) {
        throw new Error('Invalid requestId: must be a non-empty string.');
      }
      requestId = trimmed;
    }

    const session = this.workSessions.getWorkSession(sessionRef);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    if (isPendingWorkerProposal(task)) {
      throw new Error(
        `Task '${taskRef}' is an unapproved proposal. Call task_adopt_proposal first.`,
      );
    }

    if (
      options?.roleId !== undefined &&
      options.roleId !== null &&
      !isSpecialistRoleId(options.roleId)
    ) {
      throw new Error(`Invalid specialist role '${String(options.roleId)}'.`);
    }

    const taskKey = task.key ?? task.id;
    const fingerprint = buildRetryRequestFingerprint(options);

    const computeSessionMeta = (excludeTaskId?: string) => {
      const allTasks = this.store.listSessionTasks('work_session', session.id);
      const nonProposalKeyed = allTasks.filter(
        (t) => Boolean(t.key) && t.taskKind !== 'proposal',
      );
      const remainingCount = nonProposalKeyed.filter(
        (t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled',
      ).length;
      const alreadyRunningKeys: string[] = [];
      for (const t of nonProposalKeyed) {
        if (this.dispatchManager.isTaskRunning(t.id)) {
          alreadyRunningKeys.push(t.key ?? t.id);
        }
      }
      const nextRunnableKeys =
        session.status === 'paused'
          ? []
          : getRunnableSessionTasks(nonProposalKeyed)
              .filter(
                (t) =>
                  t.id !== excludeTaskId &&
                  !isSessionTaskBlockedByFailure(t, nonProposalKeyed) &&
                  !this.dispatchManager.isTaskRunning(t.id),
              )
              .map((t) => t.key!);
      return { alreadyRunningKeys, remainingCount, nextRunnableKeys };
    };

    // 1. Idempotency check for (sessionId, taskId, requestId) BEFORE retry-budget mutation or slot claim.
    if (requestId) {
      const existing = this.dispatchManager.lookupRetryIdempotency(
        session.id,
        task.id,
        requestId,
      );
      if (existing) {
        if (existing.record.fingerprint !== fingerprint) {
          throw new TaskRetryConflictError({
            sessionCode: session.code,
            taskKey,
            requestId,
            activeRunId: existing.record.runId,
            message: `Retry requestId '${requestId}' for task '${taskKey}' was already used with conflicting parameters.`,
          });
        }
        const meta = computeSessionMeta();
        const isStillRunning =
          existing.dispatchStatus === 'running' || this.dispatchManager.isTaskRunning(task.id);
        return {
          runId: existing.record.runId,
          sessionCode: session.code,
          mode: 'single',
          status: existing.dispatchStatus ?? (isStillRunning ? 'running' : 'completed'),
          dispatchedKeys: [...existing.record.dispatchedKeys],
          alreadyRunningKeys: isStillRunning ? [...existing.record.dispatchedKeys] : [],
          inProgressKeys: meta.alreadyRunningKeys,
          remainingCount: meta.remainingCount,
          nextRunnableKeys: meta.nextRunnableKeys,
          requestId,
          replayed: true,
        };
      }
    }

    // 2. Session lifecycle, role, binding, and permission pre-validation.
    if (isClosedWorkSessionStatus(session.status)) {
      throw new Error(
        `WorkSession '${session.code}' is ${session.status} and cannot retry tasks.`,
      );
    }

    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options?.permissionMode,
    );
    const nextRoleId =
      options?.roleId !== undefined ? (options.roleId ?? undefined) : task.roleId;
    const nextBinding =
      options?.newBinding !== undefined ? (options.newBinding ?? undefined) : task.binding;
    const effectiveRoleId: SpecialistRoleId | undefined =
      nextRoleId ??
      (!nextBinding
        ? inferDefaultSpecialistRole({
            title: task.title,
            objective: options?.objective?.trim() || task.objective,
            ...(task.taskKind ? { taskKind: task.taskKind } : {}),
            ...(task.stepId ? { stepId: task.stepId } : {}),
          })
        : undefined);

    const roleResolution =
      effectiveRoleId && this.roles
        ? this.roles.resolveRoleExecution(effectiveRoleId, {
            domain,
            callerPermissionMode: effectivePermissionMode,
            ...(options?.reasoningEffort
              ? { callerReasoningEffort: options.reasoningEffort }
              : {}),
            ...(nextBinding ? { overrideBinding: nextBinding } : {}),
          })
        : undefined;
    const resolved =
      roleResolution ??
      this.agents.resolveBinding({
        domain,
        ...(nextBinding ? { subtaskBinding: nextBinding } : {}),
        permissionModeOverride: effectivePermissionMode,
      });
    const bindingLabel = formatBinding(resolved.binding);

    const isTargetReadOnly = effectiveRoleId
      ? isReadOnlyRole(effectiveRoleId)
      : nextBinding?.permissionMode === 'readonly';
    if (isWorkSessionWriteGatedForStore(this.store, session.id) && !isTargetReadOnly) {
      throw new Error(
        `Permission denied: cannot retry write-capable task '${taskKey}'${effectiveRoleId ? ` (@${effectiveRoleId})` : ''} while WorkSession '${session.code}' is under a workspace write gate.`,
      );
    }

    // 3. Paused state, external side-effect replay guard, and retry budget pre-validation (attempts strictly <= MAX_TASK_ATTEMPTS = 3).
    // Phase 5 Q1 (P1-5): Unconditional side-effect replay guard (decoupled from ORC_EXP_PARTIAL_RERUN and enforceRetryLimit)
    if (!options?.allowSideEffectReplay) {
      const sideEffectGuard = this.detectTaskSideEffectReplayBlock(task, {
        ...(options?.objective ? { objectiveOverride: options.objective } : {}),
        isReadOnly: isTargetReadOnly,
      });
      if (sideEffectGuard.blocked) {
        throw new PartialRerunSideEffectBlockedError(
          sideEffectGuard.reason ??
            'Operation has external side effects and cannot be automatically replayed.',
        );
      }
    }
    if (options?.enforceRetryLimit) {
      if (session.status === 'paused') {
        const pauseReason =
          this.getLatestPauseReason(session.id) ||
          `会话 ${session.code} 已暂停，等待用户处理问题并执行 $resume 后继续。`;
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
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
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          attempts: task.attempts,
          maxAttempts: MAX_TASK_ATTEMPTS,
          error: task.error || '已达最大重试次数',
        });
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          attempts: task.attempts,
          maxAttempts: MAX_TASK_ATTEMPTS,
          sessionPaused: true,
          pauseReason: paused.pauseReason,
          ...(task.error ? { lastError: task.error } : {}),
        });
      }
    }

    // 4. Unique active execution slot & post-restart unknown attempt-state guard.
    const activeRunId = this.dispatchManager.getActiveRunIdForTask(session.id, task.id);
    if (this.dispatchManager.isTaskRunning(task.id) || activeRunId) {
      throw new TaskRetryConflictError({
        sessionCode: session.code,
        taskKey,
        ...(requestId ? { requestId } : {}),
        ...(activeRunId ? { activeRunId } : {}),
        message: `Task '${taskKey}' already has an active execution in progress${activeRunId ? ` (runId=${activeRunId})` : ''}. Wait for it with task_wait instead of launching a concurrent retry.`,
      });
    }
    if (isTaskActivelyExecuting(task)) {
      throw new Error(
        `Task '${taskKey}' has persisted status '${task.status}' with no active in-process dispatch (possible unfinished attempt before restart); refusing automatic async re-dispatch until reconciled.`,
      );
    }
    if (task.workerSessionId) {
      const recentRuns = this.store.listRunsBySession(task.workerSessionId, 5);
      if (recentRuns.some((r) => r.status === 'running')) {
        throw new Error(
          `Task '${taskKey}' has an unfinished worker run record from a previous process; refusing automatic async re-dispatch until reconciled.`,
        );
      }
    }

    // 5. Prepare task fields and claim unique execution slot atomically (no awaits before startDispatch).
    if (
      !options?.enforceRetryLimit &&
      (task.attempts >= MAX_TASK_ATTEMPTS ||
        session.status === 'paused' ||
        session.status === 'failed')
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

    const meta = computeSessionMeta(task.id);
    const dispatched = this.dispatchManager.startDispatch({
      workSessionId: session.id,
      sessionCode: session.code,
      mode: 'single',
      targetTaskIds: [task.id],
      targetKeys: [taskKey],
      alreadyRunningKeys: meta.alreadyRunningKeys,
      remainingCount: meta.remainingCount,
      nextRunnableKeys: meta.nextRunnableKeys,
      execute: async (sessionSignal, onTaskSettled) => {
        const startedAtMs = Date.now();
        if (sessionSignal.aborted) {
          return this.buildSingleRetryWaveResult(session, task.id, startedAtMs, {
            kind: 'aborted',
          });
        }
        let settledNotified = false;
        const wrappedCallbacks: TaskRunCallbacks = {
          ...(options?.callbacks ?? {}),
          onTaskFinish: (t, warnings) => {
            options?.callbacks?.onTaskFinish?.(t, warnings);
            settledNotified = true;
            onTaskSettled(t.id, t.key ?? t.id, 'done');
          },
          onTaskBlocked: (t, reason) => {
            options?.callbacks?.onTaskBlocked?.(t, reason);
            settledNotified = true;
            onTaskSettled(t.id, t.key ?? t.id, 'blocked');
          },
          onTaskError: (t, error) => {
            options?.callbacks?.onTaskError?.(t, error);
            settledNotified = true;
            onTaskSettled(t.id, t.key ?? t.id, 'failed');
          },
        };
        try {
          const res = await this.runTask(session.id, task.id, {
            ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
            ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            ...(options?.enforceRetryLimit
              ? { enforceRetryLimit: true, maxRetries: MAX_TASK_RETRIES }
              : {}),
            ...(options?.relatedFiles ? { relatedFiles: options.relatedFiles } : {}),
            ...(options?.allowSideEffectReplay !== undefined
              ? { allowSideEffectReplay: options.allowSideEffectReplay }
              : {}),
            signal: sessionSignal,
            callbacks: wrappedCallbacks,
          });
          if (res.task.status === 'blocked') {
            if (!settledNotified) {
              onTaskSettled(task.id, taskKey, 'blocked');
            }
            return this.buildSingleRetryWaveResult(session, task.id, startedAtMs, {
              kind: 'blocked',
              result: res,
            });
          }
          if (res.task.status === 'done') {
            this.reconcileSessionAfterRetrySuccess(session.id, res.task);
          }
          return this.buildSingleRetryWaveResult(session, task.id, startedAtMs, {
            kind: 'done',
            result: res,
          });
        } catch (err) {
          // Check TaskRetryExhaustedError BEFORE isAbortError because pauseSessionOnRetryExhausted
          // calls cancelActiveDispatches(session.id), which aborts sessionSignal.
          if (err instanceof TaskRetryExhaustedError) {
            if (!settledNotified) {
              onTaskSettled(task.id, taskKey, 'failed');
            }
            return this.buildSingleRetryWaveResult(session, task.id, startedAtMs, {
              kind: 'exhausted',
              error: err,
            });
          }
          if (isAbortError(err, sessionSignal)) {
            return this.buildSingleRetryWaveResult(session, task.id, startedAtMs, {
              kind: 'aborted',
            });
          }
          if (!settledNotified) {
            onTaskSettled(task.id, taskKey, 'failed');
          }
          return this.buildSingleRetryWaveResult(session, task.id, startedAtMs, {
            kind: 'failed',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        }
      },
    });

    if (requestId) {
      this.dispatchManager.recordRetryIdempotency({
        workSessionId: session.id,
        taskId: task.id,
        requestId,
        fingerprint,
        runId: dispatched.runId,
        dispatchedKeys: dispatched.dispatchedKeys,
        createdAt: Date.now(),
      });
    }

    return {
      ...dispatched,
      ...(requestId ? { requestId } : {}),
    };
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
      readonly relatedFiles?: readonly string[];
      readonly allowSideEffectReplay?: boolean;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<{
    readonly task: SessionTask;
    readonly warnings: readonly string[];
    readonly standardCheckResult?: StandardCheckExecutionResult;
    readonly partialRerunResult?: PartialRerunExecutionResult;
  }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);

    const activeRunId = this.dispatchManager.getActiveRunIdForTask(session.id, task.id);
    if (this.dispatchManager.isTaskRunning(task.id) || activeRunId) {
      throw new TaskRetryConflictError({
        sessionCode: session.code,
        ...(task.key ? { taskKey: task.key } : {}),
        ...(activeRunId ? { activeRunId } : {}),
        message: `Task '${task.key ?? task.id}' already has an active execution in progress${activeRunId ? ` (runId=${activeRunId})` : ''}. Wait for it with task_wait instead of launching a concurrent retry.`,
      });
    }

    const nextRoleId =
      options?.roleId !== undefined ? (options.roleId ?? undefined) : task.roleId;
    const nextBinding =
      options?.newBinding !== undefined ? (options.newBinding ?? undefined) : task.binding;
    const effectiveRoleId: SpecialistRoleId | undefined =
      nextRoleId ??
      (!nextBinding
        ? inferDefaultSpecialistRole({
            title: task.title,
            objective: options?.objective?.trim() || task.objective,
            ...(task.taskKind ? { taskKind: task.taskKind } : {}),
            ...(task.stepId ? { stepId: task.stepId } : {}),
          })
        : undefined);
    const isTargetReadOnly = effectiveRoleId
      ? isReadOnlyRole(effectiveRoleId)
      : nextBinding?.permissionMode === 'readonly';
    if (session.policy.phaseGate === 'readonly_only' && !isTargetReadOnly) {
      throw new Error(
        `Permission denied: cannot retry write-capable task '${task.key ?? task.id}'${effectiveRoleId ? ` (@${effectiveRoleId})` : ''} while WorkSession '${session.code}' is under a workspace write gate.`,
      );
    }

    // Phase 5 Q1 (P1-5): Unconditional side-effect replay guard (decoupled from ORC_EXP_PARTIAL_RERUN and enforceRetryLimit)
    if (!options?.allowSideEffectReplay) {
      const sideEffectGuard = this.detectTaskSideEffectReplayBlock(task, {
        ...(options?.objective ? { objectiveOverride: options.objective } : {}),
        isReadOnly: isTargetReadOnly,
      });
      if (sideEffectGuard.blocked) {
        throw new PartialRerunSideEffectBlockedError(
          sideEffectGuard.reason ??
            'Operation has external side effects and cannot be automatically replayed.',
        );
      }
    }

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
      ...(options?.relatedFiles ? { relatedFiles: options.relatedFiles } : {}),
      ...(options?.allowSideEffectReplay !== undefined
        ? { allowSideEffectReplay: options.allowSideEffectReplay }
        : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.callbacks ? { callbacks: options.callbacks } : {}),
    });
    if (res.task.status === 'done') {
      this.reconcileSessionAfterRetrySuccess(session.id, res.task);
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
    if (this.isTaskRunning(found.id) || this.activeTaskLiveByTaskId.has(found.id)) {
      throw new Error(
        `Task '${found.key ?? found.id}' is currently running; wait for it to finish or cancel it before sending a direct message.`,
      );
    }
    if (found.workerSessionId && this.activeWorkerSessionIds.has(found.workerSessionId)) {
      const ownerTaskId = this.activeTaskByWorkerSession.get(found.workerSessionId);
      const ownerTask = ownerTaskId ? this.store.getSessionTaskById(ownerTaskId) : undefined;
      const ownerLabel = ownerTask ? (ownerTask.key ?? ownerTask.id) : ownerTaskId ?? 'another task';
      throw new Error(
        `Worker session for task '${found.key ?? found.id}' is currently busy running '${ownerLabel}'; wait for it to finish or cancel it first.`,
      );
    }
    const task = this.ensureWorkerSession(session, found).task;
    const workerSid = task.workerSessionId!;
    if (this.activeWorkerSessionIds.has(workerSid)) {
      const ownerTaskId = this.activeTaskByWorkerSession.get(workerSid);
      const ownerTask = ownerTaskId ? this.store.getSessionTaskById(ownerTaskId) : undefined;
      const ownerLabel = ownerTask ? (ownerTask.key ?? ownerTask.id) : ownerTaskId ?? 'another task';
      throw new Error(
        `Worker session '${workerSid}' is currently busy running '${ownerLabel}'; wait for it to finish or cancel it first.`,
      );
    }
    this.activeWorkerSessionIds.add(workerSid);
    this.activeTaskByWorkerSession.set(workerSid, task.id);
    const taskMcp = await this.defaultTaskMcpBridgeProvider?.(session, task);
    const effectiveOnAskPermission =
      this.defaultTaskAskPermissionProvider?.(session, task) ?? options?.onAskPermission;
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
      this.activeWorkerSessionIds.delete(workerSid);
      if (this.activeTaskByWorkerSession.get(workerSid) === task.id) {
        this.activeTaskByWorkerSession.delete(workerSid);
      }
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
    this.clearYieldWait(session.id);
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

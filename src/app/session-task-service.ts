import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessEvent, HarnessUsage } from 'harnix';
import { z } from 'zod';
import { captureWorkspaceSnapshotSync } from '../adapters/git/workspace-snapshot.js';
import { resolveGitCommonRepoRoot } from '../adapters/git/git-delivery-inspector.js';
import { verifyRemoteRefSynced } from '../adapters/git/remote-sync.js';
import type { AgentExecutionPort, InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import { isWorkSessionWriteGatedForStore } from '../adapters/ipc/ipc-scope-policy.js';
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  LEASE_STALE_TTL_MS,
  WorkSessionLeaseConflictError,
  type SqliteStore,
} from '../adapters/storage/sqlite-store.js';
import {
  MAX_REVIEW_FINDINGS_PER_REVIEW,
  resolveTaskAcceptanceRequirements,
  validateAcceptanceSpec,
} from '../domain/acceptance-spec.js';
import {
  collectMandatoryBriefConstraints,
  detectRepeatedUnresolvedFindingStall,
  evaluateTaskDispatchGovernance,
  findingMatchesRef,
  isDesignReviewTask,
  isVerificationOrReviewTask,
} from '../domain/review-governance.js';
import {
  buildContinuousTaskApprovalSnapshot,
  collectDescendantTaskIds,
  collectProtectedTaskAndAncestorIds,
  computeInsertTaskDependencyUpdates,
  computeSessionTaskGraphVersion,
  computeSplitTaskDependencyUpdates,
  DynamicDagError,
  getRunnableSessionTasks,
  isApprovalSnapshotStillValid,
  isDirectlyProtectedTask,
  isSessionTaskBlockedByFailure,
  isSessionTaskReady,
  validateCandidateSessionTaskGraph,
  validateSessionTaskDag,
  type ContinuousTaskApprovalSnapshot,
} from '../domain/dag.js';
import {
  clipHeadTail,
  detectPrematureProgressReply,
  detectTruncatedOutput,
  runDeliveryPreflightCheck,
} from '../domain/delivery-preflight.js';
import {
  buildRedactedPermissionRequestedPayload,
  normalizeTaskPermissionDenials,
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
  resolveContinuousDagEnabled,
  resolveDynamicBackfillEnabled,
  resolvePromptSlimEnabled,
  resolveShortTaskFastPathEnabled,
  resolveSmartContextReuseEnabled,
  resolveToolSchemaSlimEnabled,
  type EfficiencyFlags,
} from '../domain/efficiency-flags.js';
import { isReadOnlyRole, READONLY_SHELL_GUIDELINE } from '../domain/roles.js';
import { inspectWorkspaceFileVersion } from '../domain/symbol-reader.js';
import {
  evaluateWorkerOutcome,
  extractReviewVerdictAndFindings,
  hasWriteToolExecution,
  isMutatingDeniedPermission,
  isReviewerRoleOrStep,
  type EvaluatedStandardCheckEvidence,
  type ParsedReviewFinding,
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
  formatStandardCheckFailureDetail,
  formatToolCompletedOutput,
  type StructuredFailureEvidence,
} from '../domain/tool-error-summary.js';
import {
  sanitizeArtifacts,
  splitTopLevelArtifactList,
} from '../domain/handoff-content.js';
import { isPostReviewCodeMutationTask } from '../domain/verification-gate.js';
import {
  buildSessionTaskTree,
  isPendingWorkerProposal,
  isTaskActivelyExecuting,
  isTaskWaitingUserApproval,
  resolveTaskNodeDisplayStatus,
  summarizeSessionTasks,
  summarizeSessionTaskTree,
} from '../domain/session-task-tree.js';
import {
  assessDangerousAction,
  canTransitionWorkSession,
  DEFAULT_KNOWLEDGE_RETRIEVAL_CONFIG,
  detectEmptyOrInterruptedTurn,
  isOnlyBenignReadOnlyShellDenials,
  evaluateWorkSessionTransition,
  formatBinding,
  formatKnowledgeRetrievalWorkerBriefBlock,
  getActiveWorkflowStep,
  getRoleBindingIdentity,
  inferDefaultSpecialistRole,
  isAbortError,
  isClosedWorkSessionStatus,
  isSpecialistRoleId,
  normalizeSessionTaskStatus,
  normalizeSpecialistRoleId,
  parseRoleAssignReference,
  stripBindingPermission,
  type AgentBinding,
  type Domain,
  type PermissionMode,
  type ReasoningEffort,
  type ReviewFindingRecord,
  type RoleDelegationRecord,
  type RoleFailoverReason,
  type RoleFailoverTransition,
  type RoleSessionFailoverState,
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
  type TaskAcceptanceResultKind,
  type TaskAcceptanceSpec,
  type TaskPermissionDenial,
  type TokenUsageStats,
  type TurnDangerGrantStore,
  type WorkerEntry,
  type WorkSession,
  type WorkSessionTokenUsageSummary,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import { isReadOnlyGateDenialReason, type ChatService, type SendMessageOptions } from './chat-service.js';
import type { CheckpointService } from './checkpoint-service.js';
import { classifyRoleFailoverError } from './decision-service.js';
import type { DelegationService } from './delegation-service.js';
import type { RuntimeErrorLogger } from './issue-log-service.js';
import type { KnowledgeRetrievalService } from './knowledge-retrieval-service.js';
import { runChatWithPermissionRecovery } from './permission-recovery.js';
import {
  findCandidateIndexByIdentity,
  resolveRoleExecutionWithFailover as runRoleExecutionWithFailover,
  resolveStickyCandidateContext,
} from './role-failover.js';
import type { ResolvedRoleExecution, RoleService } from './role-service.js';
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
  ContinuousDispatchError,
  DEFAULT_CONTINUOUS_CONCURRENCY,
  MAX_CONTINUOUS_CONCURRENCY,
  MAX_CONTINUOUS_TASKS_PER_RUN,
  MIN_CONTINUOUS_CONCURRENCY,
  TaskDispatchManager,
  type CompactTaskCompletedDeltaItem,
  type CompactTaskWaitResult,
  type ContinuousClaimTaskResult,
  type ContinuousStopReason,
  type DynamicDispatchControls,
  type PendingYieldWait,
  type RegisterYieldWaitResult,
  type RetryIdempotencyRecord,
  type TaskBlockedReasonItem,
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
  ContinuousDispatchError,
  MAX_CONTINUOUS_TASKS_PER_RUN,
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
  ContinuousStopReason,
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
  TaskBlockedReasonItem,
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

function toPersistedTaskBinding(binding: AgentBinding): AgentBinding {
  const { permissionMode: _ignored, ...rest } = binding;
  return rest;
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
  readonly attemptedBindings?: readonly string[];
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
    readonly attemptedBindings?: readonly string[];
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
    if (info.attemptedBindings && info.attemptedBindings.length > 0) {
      this.attemptedBindings = [...info.attemptedBindings];
    }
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
  readonly reuseWorkerFromTaskKey?: string | null;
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
  const normalizedReuseWorkerFromTaskKey =
    options?.reuseWorkerFromTaskKey === undefined
      ? undefined
      : options.reuseWorkerFromTaskKey === null
        ? null
        : options.reuseWorkerFromTaskKey.trim();
  const normalizedBinding =
    options?.newBinding === undefined
      ? undefined
      : options.newBinding === null
        ? null
        : bindingFingerprint(options.newBinding);
  return JSON.stringify({
    ...(normalizedReuseWorkerFromTaskKey !== undefined
      ? { reuseWorkerFromTaskKey: normalizedReuseWorkerFromTaskKey }
      : {}),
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

export type GraphMutationCommitStage = 'after_first_write' | 'after_delete' | 'before_commit';

export interface GraphMutationAuthorizationOptions {
  readonly authorizeForRunId?: string;
  readonly approveKeys?: readonly string[];
}

export interface SessionTaskTreeSnapshot {
  readonly scopeType: SessionTaskScopeType;
  readonly scopeId: string;
  readonly roots: readonly SessionTaskTreeNode[];
  readonly flat: readonly SessionTask[];
  readonly summary: SessionTaskSummary;
  readonly graphVersion: string;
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
  readonly acceptanceSpec?: TaskAcceptanceSpec | null;
  readonly dependsOn?: readonly string[];
  readonly roleId?: SpecialistRoleId | null;
  readonly binding?: AgentBinding | null;
  readonly reuseWorkerFromTaskKey?: string | null;
  readonly status?: SessionTaskStatus;
  readonly note?: string | null;
  readonly expectedGraphVersion?: string;
  readonly authorizeForRunId?: string;
  readonly approveKeys?: readonly string[];
  /** When true (agent plugin tool calls), forbids forging execution statuses (`done`/`in_progress`/`waiting_approval`). */
  readonly forbidStatusForgery?: boolean;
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
  readonly acceptanceSpec?: TaskAcceptanceSpec;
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
  readonly acceptanceSpec?: TaskAcceptanceSpec;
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
  readonly reuseWorkerFromTaskKey?: string | null;
  readonly parentId?: string;
  readonly note?: string;
  /** Phase 5 Q1 (P1-5): explicit user opt-in to supersede & replay a side-effecting failed/blocked task. */
  readonly allowSideEffectReplay?: boolean;
  readonly expectedGraphVersion?: string;
  readonly authorizeForRunId?: string;
  readonly approveKeys?: readonly string[];
}

export interface ReplanRemainingTasksResult {
  readonly keptKeys: readonly string[];
  readonly removedKeys: readonly string[];
  readonly createdTasks: readonly SessionTask[];
  readonly tree: SessionTaskTreeSnapshot;
  readonly graphVersion: string;
  readonly affectedKeys: readonly string[];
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
      readonly reviewVerdict?: ReviewVerdict;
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
    }
  | {
      readonly kind: 'task_approval_cancelled';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly requestId: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'review_findings_surfaced';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly task: SessionTask;
      readonly effectiveRoleId?: SpecialistRoleId;
      readonly reviewVerdict?: ReviewVerdict;
      readonly findingIds: readonly string[];
      readonly summaries: readonly string[];
      readonly sessionStatus: WorkSession['status'];
      readonly reason: string;
    };

export interface SplitDynamicSubTaskInput {
  readonly key?: string;
  readonly title: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly acceptanceSpec?: TaskAcceptanceSpec;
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
  readonly permissionDenials?: readonly TaskPermissionDenial[];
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
  readonly permissionDenials?: readonly TaskPermissionDenial[];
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
  readonly continuousDagEnabled?: boolean;
  readonly smartContextReuseEnabled?: boolean;
  readonly shortTaskFastPathEnabled?: boolean;
  readonly preflightTimeoutMs?: number;
  readonly standardCheckProcessRunner?: StandardCheckProcessRunner;
  readonly issueLog?: RuntimeErrorLogger;
}

import {
  classifyTaskForDynamicBackfill,
  enrichArtifactsWithWorktreeCommonRoots,
  extractArtifactsFromOutput,
  extractJsonArrayFromText,
  extractSummaryFromOutput,
  formatSessionTaskTreeLines,
  hasConcurrencyConflictWithActive,
  sessionTaskStatusIcon,
  type TaskConcurrencyProfile,
} from './session-task-helpers.js';
export {
  classifyTaskForDynamicBackfill,
  formatSessionTaskTreeLines,
  hasConcurrencyConflictWithActive,
  sessionTaskStatusIcon,
  type TaskConcurrencyProfile,
};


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
  private readonly continuousDagEnabledOverride: boolean | undefined;
  private readonly smartContextReuseEnabledOverride: boolean | undefined;
  private readonly shortTaskFastPathEnabledOverride: boolean | undefined;
  private readonly preflightTimeoutMs: number;
  private checkpoints: CheckpointService | undefined;
  private defaultTaskMcpBridgeProvider: TaskMcpBridgeProvider | undefined;
  private defaultWorkSessionMcpBridgeProvider: WorkSessionMcpBridgeProvider | undefined;
  private defaultTaskAskPermissionProvider: TaskAskPermissionProvider | undefined;
  private readonly listeners = new Set<(event: SessionTaskServiceEvent) => void>();
  private readonly consecutiveFailuresBySession = new Map<string, number>();
  private readonly taskCandidateAttemptsByTaskId = new Map<
    string,
    { readonly candidateIndex: number; readonly bindingIdentity: string; attempts: number }
  >();
  private readonly explicitOverrideBindingTaskIds = new Set<string>();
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
  private graphMutationCommitHook: ((stage: GraphMutationCommitStage) => void) | undefined;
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
    this.continuousDagEnabledOverride = options.continuousDagEnabled;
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

  isContinuousDagEnabled(): boolean {
    return resolveContinuousDagEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.continuousDagEnabledOverride !== undefined
        ? { override: this.continuousDagEnabledOverride }
        : {}),
    });
  }

  getActiveContinuousRunId(workSessionId: string): string | undefined {
    return this.dispatchManager.getActiveContinuousRunId(workSessionId);
  }

  getActiveDispatchWorkSessionIds(): string[] {
    return this.dispatchManager.getRunningWorkSessionIds();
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
    const cached = this.taskOutcomeByTaskId.get(taskId);
    if (cached) return cached;
    const task = this.store.getSessionTaskById(taskId);
    if (!task) return undefined;
    const persisted = this.resolvePersistedTaskOutcome(task);
    if (persisted) {
      this.taskOutcomeByTaskId.set(taskId, persisted);
      return persisted;
    }
    return undefined;
  }

  private resolvePersistedTaskOutcome(task: SessionTask): WorkerOutcomeDecision | undefined {
    const results = this.store.listTaskAcceptanceResults({ taskId: task.id });
    const findings =
      task.scopeType === 'work_session'
        ? this.store.listReviewFindings(task.scopeId, { sourceTaskId: task.id })
        : [];
    if (results.length === 0 && findings.length === 0) {
      return undefined;
    }

    const latestAttempt = results[0]?.attempt ?? findings[0]?.sourceAttempt ?? task.attempts;
    const attemptRows = results.filter((r) => r.attempt === latestAttempt);
    const workerRow = attemptRows.find((r) => r.resultKind === 'worker_outcome');
    const reviewRow = attemptRows.find((r) => r.resultKind === 'review_verdict');
    const details = (workerRow?.details ?? {}) as Record<string, unknown>;
    const reviewDetails = (reviewRow?.details ?? {}) as Record<string, unknown>;

    const rawOutcome = workerRow?.status ?? task.status;
    const outcome: WorkerOutcomeDecision['outcome'] =
      rawOutcome === 'failed' ||
      rawOutcome === 'blocked' ||
      rawOutcome === 'waiting_approval' ||
      rawOutcome === 'done'
        ? rawOutcome
        : 'done';

    const errorCategory = (workerRow?.errorKind ??
      (typeof details['errorCategory'] === 'string' ? details['errorCategory'] : undefined)) as
      | WorkerOutcomeErrorCategory
      | undefined;

    const missingItems = Array.isArray(details['missingItems'])
      ? (details['missingItems'] as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : undefined;

    const reviewVerdict = (reviewRow?.verdict ?? workerRow?.verdict) as ReviewVerdict | undefined;
    const blockingFromFindings = findings
      .filter(
        (f) =>
          (f.severity === 'P0' || f.severity === 'P1') &&
          f.status !== 'verified' &&
          f.status !== 'waived',
      )
      .map((f) => f.summary);
    const blockingFromDetails = Array.isArray(reviewDetails['blockingFindings'])
      ? (reviewDetails['blockingFindings'] as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : Array.isArray(details['blockingFindings'])
        ? (details['blockingFindings'] as unknown[]).filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0,
          )
        : [];
    const blockingFindings =
      blockingFromFindings.length > 0 ? blockingFromFindings : blockingFromDetails;

    const structuredFindings: ParsedReviewFinding[] = findings.map((f) => ({
      localId: f.localId,
      severity: f.severity,
      summary: f.summary,
      ...(f.targetKeys.length > 0 ? { targetKeys: f.targetKeys } : {}),
      ...(f.caseIds.length > 0 ? { caseIds: f.caseIds } : {}),
      ...(f.evidenceRef ? { evidenceRef: f.evidenceRef } : {}),
    }));

    const hasExternalSideEffect = details['hasExternalSideEffect'] === true;
    const sideEffectReason =
      typeof details['sideEffectReason'] === 'string' ? details['sideEffectReason'] : undefined;
    const reason = typeof details['reason'] === 'string' ? details['reason'] : task.error;

    const verifiesFindingIds = Array.isArray(reviewDetails['verifiesFindingIds'])
      ? (reviewDetails['verifiesFindingIds'] as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : [];

    return {
      outcome,
      ...(errorCategory ? { errorCategory } : {}),
      ...(reason ? { reason } : {}),
      ...(missingItems && missingItems.length > 0 ? { missingItems } : {}),
      hasExternalSideEffect,
      ...(sideEffectReason ? { sideEffectReason } : {}),
      ...(reviewVerdict ? { reviewVerdict } : {}),
      ...(blockingFindings.length > 0 ? { blockingFindings } : {}),
      ...(structuredFindings.length > 0 ? { structuredFindings } : {}),
      ...(verifiesFindingIds.length > 0 ? { verifiesFindingIds } : {}),
    };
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

  /**
   * Optional hook for deterministic fault-injection testing during atomic graph commits.
   * Invoked strictly inside the SQLite write transaction at `'after_first_write'`,
   * `'after_delete'`, and `'before_commit'` stages.
   */
  setGraphMutationCommitHook(hook?: (stage: GraphMutationCommitStage) => void): void {
    this.graphMutationCommitHook = hook;
  }

  getGraphVersion(scopeType: SessionTaskScopeType, scopeId: string): string {
    return computeSessionTaskGraphVersion(this.store.listSessionTasks(scopeType, scopeId));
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

  /**
   * Lists live in-memory task blockers (`activeTaskLiveByTaskId` + `pendingApprovalsByTaskId`)
   * for a WorkSession so `WorktreeService.cleanupSessionWorktree` refuses removing an in-use worktree.
   */
  getActiveWorktreeBlockers(workSessionId: string): readonly {
    readonly taskId: string;
    readonly taskKey?: string;
    readonly title: string;
    readonly status: string;
    readonly waitingApproval?: boolean;
  }[] {
    const blockers = new Map<
      string,
      {
        readonly taskId: string;
        readonly taskKey?: string;
        readonly title: string;
        readonly status: string;
        readonly waitingApproval?: boolean;
      }
    >();
    for (const [taskId, active] of this.activeTaskLiveByTaskId.entries()) {
      if (active.view.workSessionId !== workSessionId) continue;
      const hasPending = this.pendingApprovalsByTaskId.has(taskId) || active.view.waitingApproval;
      const taskRow = this.store.getSessionTaskById(taskId);
      blockers.set(taskId, {
        taskId,
        ...(active.view.taskKey ? { taskKey: active.view.taskKey } : {}),
        title: taskRow?.title ?? active.view.taskKey ?? taskId,
        status: hasPending ? 'waiting_approval' : 'in_progress',
        ...(hasPending ? { waitingApproval: true } : {}),
      });
    }
    for (const taskId of this.pendingApprovalsByTaskId.keys()) {
      if (blockers.has(taskId)) continue;
      const task = this.store.getSessionTaskById(taskId);
      if (!task || task.scopeType !== 'work_session' || task.scopeId !== workSessionId) continue;
      blockers.set(taskId, {
        taskId,
        ...(task.key ? { taskKey: task.key } : {}),
        title: task.title,
        status: 'waiting_approval',
        waitingApproval: true,
      });
    }
    return Array.from(blockers.values());
  }

  /**
   * Cancels and dismisses any live pending permission prompt attached to `taskId`,
   * notifying UI listeners via `task_approval_cancelled` so stale approval cards cannot fire later.
   */
  cancelPendingApprovalForTask(taskId: string, reason: string): boolean {
    const entry = this.pendingApprovalsByTaskId.get(taskId);
    if (!entry) return false;
    this.pendingApprovalsByTaskId.delete(taskId);
    const activeLive = this.activeTaskLiveByTaskId.get(taskId);
    if (activeLive) {
      activeLive.view.waitingApproval = false;
      activeLive.view.lastActivityAt = Date.now();
    }
    const task = this.store.getSessionTaskById(taskId);
    if (task && task.scopeType === 'work_session') {
      const ws = this.store.getWorkSessionById(task.scopeId);
      if (ws) {
        this.emit({
          kind: 'task_approval_cancelled',
          workSessionId: ws.id,
          sessionCode: ws.code,
          task,
          requestId: entry.requestId,
          reason,
        });
      }
    }
    return true;
  }

  /**
   * Cancels pending `remote_publish` approvals for worker tasks in `workSessionId`
   * when Layer 2 directly executes and completes the push itself (preventing ghost approvals).
   */
  supersedePendingRemotePublishApprovals(
    workSessionId: string,
    reason = 'superseded_by_orchestrator_push',
  ): readonly string[] {
    const cancelledRequestIds: string[] = [];
    for (const [taskId, entry] of [...this.pendingApprovalsByTaskId.entries()]) {
      const task = this.store.getSessionTaskById(taskId);
      if (!task || task.scopeType !== 'work_session' || task.scopeId !== workSessionId) {
        continue;
      }
      const isRemotePublish =
        (entry.reason ?? '').toLowerCase().includes('remote_publish') ||
        /\b(?:git(?:\s+-[A-Za-z]\s+\S+|\s+--\S+)*\s+push|grepom(?:\s+-\S+)*\s+push)\b/iu.test(
          entry.commandSummary ?? '',
        );
      if (!isRemotePublish) continue;
      if (this.cancelPendingApprovalForTask(taskId, reason)) {
        cancelledRequestIds.push(entry.requestId);
      }
    }
    return cancelledRequestIds;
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
    const cachedOutcome = this.getTaskOutcomeDecision(task.id);
    const fallbackReview =
      !cachedOutcome && isReviewerRoleOrStep(task) && fullOutput.trim()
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
      ...(task.permissionDenials && task.permissionDenials.length > 0
        ? { permissionDenials: task.permissionDenials }
        : {}),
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

  private resolveTaskFullAssistantOutput(session: WorkSession, task: SessionTask): string {
    if (!task.workerSessionId) {
      const latestStdCheck = this.store.getLatestTaskAcceptanceResult(task.id, 'standard_check');
      const persistedOutput =
        typeof latestStdCheck?.details?.['output'] === 'string'
          ? latestStdCheck.details['output']
          : typeof latestStdCheck?.details?.['redactedLog'] === 'string'
            ? latestStdCheck.details['redactedLog']
            : undefined;
      if (persistedOutput && persistedOutput.trim()) {
        return persistedOutput;
      }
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
      const keyPrefix = task.key ? `${BRIEF_PREFIX} ${session.code} · ${task.key}` : undefined;
      const titlePrefix = `${BRIEF_PREFIX} ${session.code} — ${task.title}`;
      for (let idx = briefIndices.length - 1; idx >= 0; idx -= 1) {
        const firstLine = messages[briefIndices[idx]!]!.content.trimStart().split(/\r?\n/u, 1)[0]?.trim() ?? '';
        const matchesKey =
          keyPrefix !== undefined &&
          (firstLine === keyPrefix ||
            firstLine.startsWith(`${keyPrefix} `) ||
            firstLine.startsWith(`${keyPrefix}—`));
        if (matchesKey || (!keyPrefix && firstLine.startsWith(titlePrefix))) {
          const startIdx = briefIndices[idx]!;
          const endIdx =
            idx + 1 < briefIndices.length ? briefIndices[idx + 1]! : messages.length;
          const sliced = messages
            .slice(startIdx + 1, endIdx)
            .filter((m) => m.role === 'assistant')
            .map((m) => m.content.trim())
            .filter(Boolean);
          return sliced.join('\n\n');
        }
      }
      return task.summary ?? '';
    }
    const allAssistant = messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.content.trim())
      .filter(Boolean);
    return allAssistant.length > 0 ? allAssistant.join('\n\n') : (task.summary ?? '');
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
    const session = this.store.getWorkSessionById(workSessionId);
    const domain = session ? this.store.getDomainById(session.domainId) : undefined;
    const allTasks = this.store.listSessionTasks('work_session', workSessionId);
    const resetFailed = options?.resetFailed !== false;
    const resetRoles = new Set<SpecialistRoleId>();
    let changed = 0;
    for (const task of allTasks) {
      if (isTaskActivelyExecuting(task)) {
        this.taskCandidateAttemptsByTaskId.delete(task.id);
        this.explicitOverrideBindingTaskIds.delete(task.id);
        this.store.updateSessionTask(task.id, {
          status: 'pending',
          error: null,
          permissionDenials: null,
          finishedAt: null,
          ...(task.roleId ? { binding: null } : {}),
        });
        if (task.roleId) resetRoles.add(task.roleId);
        changed += 1;
      } else if (resetFailed && (task.status === 'failed' || task.status === 'blocked')) {
        if (!options?.allowSideEffectReplay) {
          const guard = this.detectTaskSideEffectReplayBlock(task);
          if (guard.blocked) {
            // Preserve failed/blocked status and original attempts — require explicit inspection/re-authorization
            continue;
          }
        }
        this.taskCandidateAttemptsByTaskId.delete(task.id);
        this.explicitOverrideBindingTaskIds.delete(task.id);
        this.store.updateSessionTask(task.id, {
          status: 'pending',
          error: null,
          permissionDenials: null,
          finishedAt: null,
          attempts: 0,
          ...(task.roleId ? { binding: null } : {}),
        });
        if (task.roleId) resetRoles.add(task.roleId);
        changed += 1;
      }
    }
    if (session?.roleFailoverState && this.roles && domain) {
      for (const roleId of resetRoles) {
        const failoverState = session.roleFailoverState[roleId];
        if (!failoverState) continue;
        const candidates = this.roles.getRoleCandidateBindings(roleId, domain);
        const activeId = this.getBindingIdentity(failoverState.activeBinding, domain);
        const matchedIdx = candidates.findIndex(
          (c) => this.getBindingIdentity(c, domain) === activeId,
        );
        const exhaustedOrStale =
          matchedIdx < 0 || matchedIdx >= Math.max(0, candidates.length - 1);
        if (exhaustedOrStale) {
          this.workSessions.setRoleFailoverState(session.id, roleId, null);
        }
      }
    }
    if (changed > 0) {
      this.emitTasksChanged('work_session', workSessionId);
    }
    return changed;
  }

  private resolveEffectiveRoleForTask(task: SessionTask): SpecialistRoleId | undefined {
    return (
      task.roleId ??
      (!task.binding
        ? inferDefaultSpecialistRole({
            title: task.title,
            objective: task.objective,
            ...(task.taskKind ? { taskKind: task.taskKind } : {}),
            ...(task.stepId ? { stepId: task.stepId } : {}),
          })
        : undefined)
    );
  }

  private getBindingIdentity(binding: AgentBinding, domain?: Domain): string {
    return this.roles
      ? this.roles.getCanonicalRoleBindingIdentity(binding, domain)
      : getRoleBindingIdentity(binding);
  }

  private resolveRoleFailoverContext(
    session: WorkSession,
    effectiveRoleId: SpecialistRoleId | undefined,
    domain: Domain,
    explicitTaskBinding?: AgentBinding,
    options?: {
      readonly taskId?: string;
      readonly taskAttempts?: number;
      readonly forceOverrideBinding?: boolean;
    },
  ): {
    readonly candidates: readonly AgentBinding[];
    readonly failoverState?: RoleSessionFailoverState;
    readonly activeCandidateIndex: number;
    readonly preferredBinding?: AgentBinding;
    readonly overrideBinding?: AgentBinding;
  } {
    if (!effectiveRoleId || !this.roles) {
      return {
        candidates: [],
        activeCandidateIndex: 0,
        ...(explicitTaskBinding ? { overrideBinding: explicitTaskBinding } : {}),
      };
    }

    const liveSession = this.store.getWorkSessionById(session.id) ?? session;
    const { candidates, failoverState, activeCandidateIndex, preferredBinding } =
      resolveStickyCandidateContext({
        roles: this.roles,
        workSession: liveSession,
        roleId: effectiveRoleId,
        domain,
      });

    let overrideBinding: AgentBinding | undefined;
    if (explicitTaskBinding) {
      if (options?.forceOverrideBinding) {
        overrideBinding = explicitTaskBinding;
      } else if (options?.taskId && this.explicitOverrideBindingTaskIds.has(options.taskId)) {
        overrideBinding = explicitTaskBinding;
      } else if ((options?.taskAttempts ?? 0) === 0) {
        overrideBinding = explicitTaskBinding;
      } else {
        const expId = this.getBindingIdentity(explicitTaskBinding, domain);
        const matchesRoleCandidate =
          candidates.some((c) => this.getBindingIdentity(c, domain) === expId) ||
          (failoverState !== undefined &&
            (this.getBindingIdentity(failoverState.activeBinding, domain) === expId ||
              failoverState.attemptedBindings.some(
                (b) => this.getBindingIdentity(b, domain) === expId,
              )));
        if (!matchesRoleCandidate) {
          overrideBinding = explicitTaskBinding;
        }
      }
    }

    return {
      candidates,
      ...(failoverState ? { failoverState } : {}),
      activeCandidateIndex,
      ...(preferredBinding ? { preferredBinding } : {}),
      ...(overrideBinding ? { overrideBinding } : {}),
    };
  }

  private resolveRoleExecutionWithFailover(
    session: WorkSession,
    effectiveRoleId: SpecialistRoleId,
    domain: Domain,
    options: {
      readonly callerPermissionMode: PermissionMode;
      readonly callerReasoningEffort?: ReasoningEffort;
      readonly explicitTaskBinding?: AgentBinding;
      readonly taskId?: string;
      readonly taskKey?: string;
      readonly taskAttempts?: number;
      readonly forceOverrideBinding?: boolean;
    },
  ): {
    readonly failoverCtx: ReturnType<SessionTaskService['resolveRoleFailoverContext']>;
    readonly roleResolution: ResolvedRoleExecution;
    readonly session: WorkSession;
  } {
    const roles = this.roles!;
    let currentSession = this.store.getWorkSessionById(session.id) ?? session;
    const { context: failoverCtx, roleResolution } = runRoleExecutionWithFailover({
      roles,
      roleId: effectiveRoleId,
      domain,
      callerPermissionMode: options.callerPermissionMode,
      ...(options.callerReasoningEffort
        ? { callerReasoningEffort: options.callerReasoningEffort }
        : {}),
      getContext: () => {
        currentSession = this.store.getWorkSessionById(session.id) ?? currentSession;
        return this.resolveRoleFailoverContext(
          currentSession,
          effectiveRoleId,
          domain,
          options.explicitTaskBinding,
          {
            ...(options.taskId ? { taskId: options.taskId } : {}),
            ...(options.taskAttempts !== undefined ? { taskAttempts: options.taskAttempts } : {}),
            ...(options.forceOverrideBinding !== undefined
              ? { forceOverrideBinding: options.forceOverrideBinding }
              : {}),
          },
        );
      },
      advanceFailover: ({ context, reason, errorMessage }) =>
        this.advanceRoleFailoverState(
          currentSession.id,
          effectiveRoleId,
          context.activeCandidateIndex,
          context.candidates,
          reason,
          errorMessage,
          options.taskKey,
          0,
          domain,
        ),
      onFailover: ({ reason, errorMessage, switched }) => {
        this.issueLog?.recordRuntimeError({
          level: 'warn',
          source: 'session_task',
          code: 'ROLE_FAILOVER_SWITCHED',
          message: `Role @${effectiveRoleId} failed over during resolution (${reason}): ${formatBinding(switched.fromBinding)} -> ${formatBinding(switched.toBinding)}`,
          domainSlug: domain.slug,
          workSessionId: currentSession.id,
          workSessionCode: currentSession.code,
          ...(options.taskKey ? { taskKey: options.taskKey } : {}),
          agentRef: formatBinding(switched.toBinding),
          metadata: {
            roleId: effectiveRoleId,
            reason,
            fromBinding: formatBinding(switched.fromBinding),
            toBinding: formatBinding(switched.toBinding),
            error: errorMessage,
            switchedNow: switched.switchedNow,
            phase: 'resolve',
          },
        });
      },
    });
    return { failoverCtx, roleResolution, session: currentSession };
  }

  private getTaskRetryBudgetForSession(
    session: WorkSession,
    task: SessionTask,
    domain: Domain | undefined,
    maxAttemptsPerCandidate = MAX_TASK_ATTEMPTS,
  ): {
    readonly candidateAttempts: number;
    readonly maxAttempts: number;
    readonly remainingRetries: number;
    readonly exhausted: boolean;
    readonly hasNextCandidate: boolean;
  } {
    const effectiveRoleId = this.resolveEffectiveRoleForTask(task);
    if (!effectiveRoleId || !this.roles || !domain) {
      const candidateAttempts = task.attempts;
      const remainingRetries = Math.max(0, maxAttemptsPerCandidate - candidateAttempts);
      return {
        candidateAttempts,
        maxAttempts: maxAttemptsPerCandidate,
        remainingRetries,
        exhausted: candidateAttempts >= maxAttemptsPerCandidate,
        hasNextCandidate: false,
      };
    }

    const failoverCtx = this.resolveRoleFailoverContext(
      session,
      effectiveRoleId,
      domain,
      task.binding,
      { taskId: task.id, taskAttempts: task.attempts },
    );
    if (failoverCtx.overrideBinding || failoverCtx.candidates.length <= 1) {
      const candidateAttempts = task.attempts;
      const remainingRetries = Math.max(0, maxAttemptsPerCandidate - candidateAttempts);
      return {
        candidateAttempts,
        maxAttempts: maxAttemptsPerCandidate,
        remainingRetries,
        exhausted: candidateAttempts >= maxAttemptsPerCandidate,
        hasNextCandidate: false,
      };
    }

    const activeBinding =
      failoverCtx.preferredBinding ?? failoverCtx.candidates[failoverCtx.activeCandidateIndex];
    const activeIdentity = activeBinding ? this.getBindingIdentity(activeBinding, domain) : '';
    const tracked = this.taskCandidateAttemptsByTaskId.get(task.id);
    let candidateAttempts: number;
    if (tracked && tracked.bindingIdentity === activeIdentity) {
      candidateAttempts = tracked.attempts;
    } else if (
      task.binding &&
      activeIdentity &&
      this.getBindingIdentity(task.binding, domain) !== activeIdentity
    ) {
      candidateAttempts = 0;
    } else if (failoverCtx.failoverState && failoverCtx.failoverState.transitions.length > 0) {
      const relevantTransitions = task.key
        ? failoverCtx.failoverState.transitions.filter((tr) => tr.taskKey === task.key)
        : failoverCtx.failoverState.transitions;
      const consumedPriorAttempts = relevantTransitions.reduce(
        (sum, tr) => sum + (tr.attemptsConsumed ?? 1),
        0,
      );
      candidateAttempts = Math.max(0, task.attempts - consumedPriorAttempts);
    } else {
      candidateAttempts = task.attempts;
    }

    const hasNextCandidate = failoverCtx.activeCandidateIndex + 1 < failoverCtx.candidates.length;
    const remainingRetries = Math.max(0, maxAttemptsPerCandidate - candidateAttempts);
    const effectiveMaxAttempts =
      Math.max(0, task.attempts - candidateAttempts) + maxAttemptsPerCandidate;
    return {
      candidateAttempts,
      maxAttempts: effectiveMaxAttempts,
      remainingRetries,
      exhausted: !hasNextCandidate && candidateAttempts >= maxAttemptsPerCandidate,
      hasNextCandidate,
    };
  }

  getTaskRetryBudget(
    sessionRef: string,
    task: SessionTask,
    options?: { readonly maxAttemptsPerCandidate?: number },
  ): {
    readonly candidateAttempts: number;
    readonly maxAttempts: number;
    readonly remainingRetries: number;
    readonly exhausted: boolean;
    readonly hasNextCandidate: boolean;
  } {
    const session = this.workSessions.getWorkSession(sessionRef);
    const domain = this.store.getDomainById(session.domainId);
    return this.getTaskRetryBudgetForSession(
      session,
      task,
      domain,
      options?.maxAttemptsPerCandidate ?? MAX_TASK_ATTEMPTS,
    );
  }

  private collectAttemptedBindingLabels(
    session: WorkSession,
    roleId: SpecialistRoleId | undefined,
    currentBindingLabel?: string,
  ): readonly string[] {
    const live = this.store.getWorkSessionById(session.id) ?? session;
    const failoverState = roleId ? live.roleFailoverState?.[roleId] : undefined;
    const labels: string[] = [];
    const seenBase = new Set<string>();
    const toBaseLabel = (label: string): string =>
      label
        .replace(/\s+\[(?:readonly|ask|auto)\]$/u, '')
        .replace(/\s+·\s+think:[a-z]+$/iu, '')
        .trim();
    const pushLabel = (label: string | undefined): void => {
      const cleaned = label?.trim();
      if (!cleaned) return;
      const base = toBaseLabel(cleaned);
      if (!base || seenBase.has(base)) return;
      seenBase.add(base);
      labels.push(base);
    };
    if (failoverState) {
      for (const b of failoverState.attemptedBindings) {
        pushLabel(formatBinding(stripBindingPermission(b)));
      }
      pushLabel(formatBinding(stripBindingPermission(failoverState.activeBinding)));
    }
    if (currentBindingLabel) {
      pushLabel(currentBindingLabel);
    }
    return labels;
  }

  private advanceRoleFailoverState(
    sessionId: string,
    roleId: SpecialistRoleId,
    currentIdx: number,
    candidates: readonly AgentBinding[],
    reason: RoleFailoverReason,
    errorMessage: string,
    taskKey?: string,
    attemptsConsumed?: number,
    domain?: Domain,
  ): {
    readonly state: RoleSessionFailoverState;
    readonly switchedNow: boolean;
    readonly fromBinding: AgentBinding;
    readonly toBinding: AgentBinding;
  } {
    return this.workSessions.advanceRoleFailoverState(
      sessionId,
      roleId,
      currentIdx,
      candidates,
      reason,
      errorMessage,
      {
        ...(taskKey ? { taskKey } : {}),
        ...(attemptsConsumed !== undefined ? { attemptsConsumed } : {}),
        getIdentity: (b) => this.getBindingIdentity(b, domain),
      },
    );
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
      readonly attemptedBindings?: readonly string[];
      readonly attempts: number;
      readonly maxAttempts: number;
      readonly error: string;
    },
  ): {
    readonly session: WorkSession;
    readonly pauseReason: string;
    readonly attemptedBindings: readonly string[];
  } {
    let current = this.store.getWorkSessionById(session.id) ?? session;
    const taskLabel = details.taskKey
      ? `[${details.taskKey}]${details.taskTitle ? ` ${details.taskTitle}` : ''}`
      : details.taskTitle || '任务';
    const roleLabel = details.roleId ? `@${details.roleId}` : 'worker';
    const modelPart = details.bindingLabel ? ` · ${details.bindingLabel}` : '';
    const retriesCount = Math.max(0, details.maxAttempts - 1);
    const errText = details.error.trim() || '未知错误';
    const attemptedBindings =
      details.attemptedBindings && details.attemptedBindings.length > 0
        ? details.attemptedBindings
        : this.collectAttemptedBindingLabels(current, details.roleId, details.bindingLabel);
    const pauseReason =
      attemptedBindings.length > 1
        ? `任务 ${taskLabel}（${roleLabel}，已按序尝试候选模型：${attemptedBindings.join(' -> ')}）已耗尽所有候选与重试（共 ${details.attempts} 次尝试），已自动暂停会话等待处理：${errText}`
        : `任务 ${taskLabel}（${roleLabel}${modelPart}）连续失败 ${details.attempts} 次（已用尽 ${retriesCount} 次重试），已自动暂停会话等待处理：${errText}`;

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
    this.dispatchManager.notifySessionPaused(session.id, pauseReason);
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
        ...(attemptedBindings.length > 0 ? { attemptedBindings } : {}),
        attempts: details.attempts,
        maxAttempts: details.maxAttempts,
        error: errText,
      },
    });

    return { session: current, pauseReason, attemptedBindings };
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
    let generated = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    while (usedInBatch.has(generated)) {
      generated = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
    usedInBatch.add(generated);
    return generated;
  }

  private getClaimedTaskIdsForScope(scopeType: SessionTaskScopeType, scopeId: string): Set<string> {
    const claimed = new Set<string>();
    if (scopeType !== 'work_session') return claimed;
    for (const taskId of this.dispatchManager.getRunningTaskIds(scopeId)) {
      claimed.add(taskId);
    }
    for (const taskId of this.activeTaskLiveByTaskId.keys()) {
      const t = this.store.getSessionTaskById(taskId);
      if (t && t.scopeType === 'work_session' && t.scopeId === scopeId) {
        claimed.add(taskId);
      }
    }
    for (const taskId of this.activeTaskByWorkerSession.values()) {
      const t = this.store.getSessionTaskById(taskId);
      if (t && t.scopeType === 'work_session' && t.scopeId === scopeId) {
        claimed.add(taskId);
      }
    }
    return claimed;
  }

  private resolveTaskInSnapshot(
    tasks: readonly SessionTask[],
    scopeId: string,
    idOrKey: string,
  ): SessionTask | undefined {
    const trimmed = idOrKey.trim();
    if (!trimmed) return undefined;
    const byId = tasks.find((t) => t.id === trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    const byKey = tasks.find((t) => t.key?.toLowerCase() === lower);
    if (byKey) return byKey;
    return tasks.find((t) => t.id === `${scopeId}:${trimmed}`);
  }

  private isWorkSessionLeaseValidForThisInstance(workSessionId: string): boolean {
    const lease = this.store.getWorkSessionLease(workSessionId, this.staleLeaseTtlMs);
    if (!lease.active || !lease.ownerToken) return true;
    return (
      lease.ownerToken === this.instanceToken ||
      lease.ownerToken.startsWith(`${this.instanceToken}:`)
    );
  }

  private permissionStrictnessRank(mode: PermissionMode | undefined): number {
    if (mode === 'readonly') return 0;
    if (mode === 'ask') return 1;
    return 2;
  }

  private isTaskStrictlyReadOnly(task: SessionTask): boolean {
    const effectiveRoleId =
      task.roleId ??
      (!task.binding
        ? inferDefaultSpecialistRole({
            title: task.title,
            objective: task.objective,
            ...(task.taskKind ? { taskKind: task.taskKind } : {}),
            ...(task.stepId ? { stepId: task.stepId } : {}),
          })
        : undefined);
    if (effectiveRoleId) {
      return isReadOnlyRole(effectiveRoleId);
    }
    return task.binding?.permissionMode === 'readonly';
  }

  private assertTaskPermissionForContinuous(
    session: WorkSession,
    task: SessionTask,
    effectivePermissionMode?: PermissionMode,
  ): void {
    const isReadOnly = this.isTaskStrictlyReadOnly(task);
    const writeGated = isWorkSessionWriteGatedForStore(this.store, session.id);
    const sessionReadOnly =
      session.permissionMode === 'readonly' || effectivePermissionMode === 'readonly';
    if ((writeGated || sessionReadOnly) && !isReadOnly) {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        `Permission denied: cannot authorize or start write-capable task '${task.key ?? task.id}' while WorkSession '${session.code}' is read-only or write-gated.`,
      );
    }
  }

  private validatePreCommitAuthorizationInTx(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    session: WorkSession | undefined,
    candidateTasks: readonly SessionTask[],
    auth?: GraphMutationAuthorizationOptions,
  ): { readonly runId: string; readonly approveKeys: readonly string[] } | undefined {
    const hasRunId = auth?.authorizeForRunId !== undefined;
    const hasApproveKeys = auth?.approveKeys !== undefined;
    if (!hasRunId && !hasApproveKeys) return undefined;

    if (scopeType !== 'work_session' || !session) {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        'INVALID_CONTINUOUS_ARGS: authorizeForRunId/approveKeys requires a WorkSession scope.',
      );
    }
    if (!hasRunId || !hasApproveKeys) {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        'INVALID_CONTINUOUS_ARGS: authorizeForRunId and approveKeys must be provided together as a pair, and ONLY apply when authorizing keys into an already-active mode="continuous" run (omit both for normal next_wave/single/batch tasks).',
      );
    }

    const runId = auth.authorizeForRunId!.trim();
    const approveKeys = Array.from(
      new Set(auth.approveKeys!.map((k) => k.trim().toUpperCase()).filter(Boolean)),
    );
    if (!runId || approveKeys.length === 0) {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        'INVALID_CONTINUOUS_ARGS: authorizeForRunId must be non-empty and approveKeys must list explicit task keys.',
      );
    }

    const meta = this.dispatchManager.getDispatchMeta(runId);
    if (!meta) {
      throw new ContinuousDispatchError(
        'RUN_CLOSED',
        `RUN_CLOSED: Continuous dispatch run '${runId}' is not active or has already ended.`,
        { runId },
      );
    }
    if (meta.workSessionId !== scopeId) {
      throw new ContinuousDispatchError(
        'CROSS_SESSION_RUN',
        `CROSS_SESSION_RUN: Dispatch run '${runId}' does not belong to WorkSession '${session.code}'.`,
        { runId },
      );
    }
    if (
      meta.mode !== 'continuous' ||
      meta.status !== 'running' ||
      meta.stopDispatchingReason !== undefined
    ) {
      throw new ContinuousDispatchError(
        'RUN_CLOSED',
        `RUN_CLOSED: Dispatch run '${runId}' is not accepting new authorizations${meta.stopDispatchingReason ? ` (draining: ${meta.stopDispatchingReason})` : ''}.`,
        { runId },
      );
    }

    const candByUpperKey = new Map<string, SessionTask>();
    for (const t of candidateTasks) {
      if (t.key) {
        candByUpperKey.set(t.key.trim().toUpperCase(), t);
      }
    }

    const runPerm = meta.permissionMode as PermissionMode | undefined;
    for (const key of approveKeys) {
      const target = candByUpperKey.get(key);
      if (!target) {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: approveKeys references unknown task key '${key}' in post-mutation graph.`,
          { runId },
        );
      }
      if (isPendingWorkerProposal(target) || target.taskKind === 'proposal') {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Cannot approve unadopted proposal '${key}'. Adopt it first.`,
          { runId },
        );
      }
      if (target.status === 'cancelled' || target.status === 'skipped') {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Cannot approve ${target.status} task '${key}'.`,
          { runId },
        );
      }
      this.assertTaskPermissionForContinuous(session, target, runPerm);
    }

    return { runId, approveKeys };
  }

  private applyPostCommitContinuousSync(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    sessionCode: string | undefined,
    persistedTasks: readonly SessionTask[],
    graphVersion: string,
    validatedAuth?: { readonly runId: string; readonly approveKeys: readonly string[] },
  ): TaskDispatchResult | undefined {
    if (scopeType !== 'work_session') return undefined;
    this.dispatchManager.onGraphCommittedForSession(scopeId, graphVersion, persistedTasks);
    if (!validatedAuth) return undefined;

    const byUpperKey = new Map<string, SessionTask>();
    for (const t of persistedTasks) {
      if (t.key && t.taskKind !== 'proposal') {
        byUpperKey.set(t.key.trim().toUpperCase(), t);
      }
    }
    const snapshots: ContinuousTaskApprovalSnapshot[] = [];
    for (const key of validatedAuth.approveKeys) {
      const task = byUpperKey.get(key);
      if (!task) {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Approved task '${key}' missing after commit (graphVersion=${graphVersion}). Re-read task_list before continuing.`,
          { runId: validatedAuth.runId, currentGraphVersion: graphVersion },
        );
      }
      snapshots.push(buildContinuousTaskApprovalSnapshot(task, persistedTasks));
    }

    try {
      return this.dispatchManager.authorizeContinuousRun(
        scopeId,
        sessionCode ?? scopeId,
        validatedAuth.runId,
        snapshots,
        graphVersion,
      );
    } catch (err) {
      this.dispatchManager.stopContinuousDispatching(validatedAuth.runId, 'paused');
      if (err instanceof ContinuousDispatchError) {
        throw new ContinuousDispatchError(
          err.code,
          `${err.message} (graph commit succeeded at graphVersion=${graphVersion}; re-read task_list before continuing).`,
          {
            runId: err.runId ?? validatedAuth.runId,
            ...(err.activeRunId ? { activeRunId: err.activeRunId } : {}),
            currentGraphVersion: graphVersion,
          },
        );
      }
      throw new ContinuousDispatchError(
        'RUN_CLOSED',
        `RUN_CLOSED: Post-commit continuous authorization failed after graph commit (graphVersion=${graphVersion}): ${err instanceof Error ? err.message : String(err)}`,
        { runId: validatedAuth.runId, currentGraphVersion: graphVersion },
      );
    }
  }

  private assertWorkSessionWriteAccessInTx(
    scopeType: SessionTaskScopeType,
    scopeId: string,
  ): WorkSession | undefined {
    if (scopeType !== 'work_session') return undefined;
    const ws = this.store.getWorkSessionById(scopeId);
    if (!ws) {
      throw new DynamicDagError('INVALID_DAG', `INVALID_DAG: WorkSession '${scopeId}' not found.`);
    }
    const lease = this.store.getWorkSessionLease(scopeId, this.staleLeaseTtlMs);
    if (!this.isWorkSessionLeaseValidForThisInstance(scopeId)) {
      throw new WorkSessionLeaseConflictError({
        workSessionId: ws.id,
        sessionCode: ws.code,
        ...(lease.ownerPid !== undefined ? { holderPid: lease.ownerPid } : {}),
        ...(lease.ownerToken ? { holderToken: lease.ownerToken } : {}),
        ...(lease.heartbeatAt ? { heartbeatAt: lease.heartbeatAt } : {}),
      });
    }
    return ws;
  }

  private assertExpectedGraphVersionInTx(
    currentTasks: readonly SessionTask[],
    expectedGraphVersion?: string,
  ): string {
    const currentGraphVersion = computeSessionTaskGraphVersion(currentTasks);
    if (expectedGraphVersion !== undefined) {
      const trimmedExpected = expectedGraphVersion.trim();
      if (!trimmedExpected || trimmedExpected !== currentGraphVersion) {
        throw new DynamicDagError(
          'GRAPH_STALE',
          `GRAPH_STALE: Task graph version mismatch (expected=${trimmedExpected || 'empty'}, current=${currentGraphVersion}). Re-read task_list before retrying.`,
          {
            expectedGraphVersion: trimmedExpected,
            currentGraphVersion,
          },
        );
      }
    }
    return currentGraphVersion;
  }

  private deleteTasksBottomUpInTx(
    deleteIds: readonly string[],
    currentTasks: readonly SessionTask[],
  ): boolean {
    if (deleteIds.length === 0) return false;
    const byId = new Map(currentTasks.map((t) => [t.id, t]));
    const depthOf = (id: string): number => {
      let depth = 0;
      let cursor = byId.get(id);
      const seen = new Set<string>([id]);
      while (cursor?.parentId && !seen.has(cursor.parentId)) {
        seen.add(cursor.parentId);
        cursor = byId.get(cursor.parentId);
        depth += 1;
      }
      return depth;
    };
    const ordered = [...deleteIds].sort((a, b) => depthOf(b) - depthOf(a));
    let deletedAny = false;
    for (const id of ordered) {
      if (this.store.deleteSessionTaskInternal(id)) {
        deletedAny = true;
      }
    }
    return deletedAny;
  }

  private verifyReadBackInTx(args: {
    readonly scopeType: SessionTaskScopeType;
    readonly scopeId: string;
    readonly previousTasks: readonly SessionTask[];
    readonly candidateTasks: readonly SessionTask[];
    readonly protectedIds?: ReadonlySet<string>;
    readonly ancestorIds?: ReadonlySet<string>;
    readonly allowedStatusOnlyIds?: ReadonlySet<string>;
    readonly allowedProposalTransitionIds?: ReadonlySet<string>;
  }): SessionTask[] {
    const persisted = this.store.listSessionTasks(args.scopeType, args.scopeId);
    if (persisted.length !== args.candidateTasks.length) {
      throw new DynamicDagError(
        'INVALID_DAG',
        `INVALID_DAG: Read-back verification count mismatch (expected=${args.candidateTasks.length}, persisted=${persisted.length}).`,
      );
    }
    const persistedById = new Map(persisted.map((t) => [t.id, t]));
    for (const cand of args.candidateTasks) {
      const actual = persistedById.get(cand.id);
      if (!actual) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Read-back verification missing task '${cand.key ?? cand.id}'.`,
          { conflictKeys: [cand.key ?? cand.id] },
        );
      }
      const candKey = cand.key?.trim().toUpperCase() ?? null;
      const actualKey = actual.key?.trim().toUpperCase() ?? null;
      const candDeps = cand.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean);
      const actualDeps = actual.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean);
      const depsMatch =
        candDeps.length === actualDeps.length && candDeps.every((d, i) => d === actualDeps[i]);
      if (
        candKey !== actualKey ||
        (cand.parentId ?? null) !== (actual.parentId ?? null) ||
        cand.status !== actual.status ||
        !depsMatch ||
        cand.attempts !== actual.attempts ||
        (cand.workerSessionId !== undefined &&
          (cand.workerSessionId ?? null) !== (actual.workerSessionId ?? null))
      ) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Read-back verification mismatch on task '${cand.key ?? cand.id}'.`,
          { conflictKeys: [cand.key ?? cand.id] },
        );
      }
    }

    validateCandidateSessionTaskGraph({
      scopeType: args.scopeType,
      scopeId: args.scopeId,
      previousTasks: args.previousTasks,
      candidateTasks: persisted,
      ...(args.protectedIds ? { protectedIds: args.protectedIds } : {}),
      ...(args.ancestorIds ? { ancestorIds: args.ancestorIds } : {}),
      ...(args.allowedStatusOnlyIds ? { allowedStatusOnlyIds: args.allowedStatusOnlyIds } : {}),
      ...(args.allowedProposalTransitionIds
        ? { allowedProposalTransitionIds: args.allowedProposalTransitionIds }
        : {}),
    });

    return persisted;
  }

  private runGraphWriteTransaction<T>(fn: () => T): T {
    try {
      return this.store.runInWriteTransaction(fn);
    } catch (err) {
      if (
        err instanceof DynamicDagError ||
        err instanceof ContinuousDispatchError ||
        err instanceof WorkSessionLeaseConflictError ||
        err instanceof TaskRetryExhaustedError
      ) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/SQLITE_BUSY|database is locked|database table is locked/iu.test(msg)) {
        throw new DynamicDagError(
          'STORAGE_BUSY',
          'STORAGE_BUSY: SQLite database is busy; re-read task_list and retry.',
        );
      }
      throw err;
    }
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
      graphVersion: computeSessionTaskGraphVersion(flat),
    };
  }

  setTree(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    nodes: readonly SessionTaskTreeInput[],
    options?: {
      readonly expectedGraphVersion?: string;
      readonly forceReset?: boolean;
      readonly forbidStatusForgery?: boolean;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): SessionTaskTreeSnapshot {
    const committed = this.runGraphWriteTransaction(() => {
      const ws = this.assertWorkSessionWriteAccessInTx(scopeType, scopeId);
      const currentTasks = this.store.listSessionTasks(scopeType, scopeId);
      this.assertExpectedGraphVersionInTx(currentTasks, options?.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope(scopeType, scopeId);
      const currentById = new Map(currentTasks.map((t) => [t.id, t]));

      const hasActiveExecution =
        (scopeType === 'work_session' &&
          this.dispatchManager.getRunningDispatchIds(scopeId).length > 0) ||
        currentTasks.some(
          (t) =>
            t.status === 'in_progress' ||
            isTaskWaitingUserApproval(t) ||
            claimedTaskIds.has(t.id),
        );

      const protectedClosure = collectProtectedTaskAndAncestorIds(currentTasks, {
        claimedTaskIds,
      });

      if (options?.forceReset && hasActiveExecution) {
        const activeKeys = currentTasks
          .filter(
            (t) =>
              t.status === 'in_progress' ||
              isTaskWaitingUserApproval(t) ||
              claimedTaskIds.has(t.id),
          )
          .map((t) => t.key ?? t.id);
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot force-reset task tree while execution or approval is active (${activeKeys.join(', ') || 'active dispatch'}).`,
          { conflictKeys: activeKeys },
        );
      }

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
        readonly acceptanceSpec?: TaskAcceptanceSpec;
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
          throw new DynamicDagError(
            'INVALID_DAG',
            `INVALID_DAG: Task tree exceeds maximum nesting depth of ${MAX_TASK_DEPTH}.`,
          );
        }
        list.forEach((node, idx) => {
          const title = node.title.trim();
          if (!title) {
            throw new DynamicDagError(
              'INVALID_DAG',
              'INVALID_DAG: Every task must have a non-empty title.',
            );
          }
          let validatedSpec: TaskAcceptanceSpec | undefined;
          if (node.acceptanceSpec !== undefined) {
            const specRes = validateAcceptanceSpec(node.acceptanceSpec);
            if (!specRes.ok) {
              throw new DynamicDagError('INVALID_DAG', `${specRes.code}: ${specRes.reason}`, {
                conflictKeys: [node.key ?? node.title],
              });
            }
            validatedSpec = specRes.spec;
          }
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
            ...(validatedSpec ? { acceptanceSpec: validatedSpec } : {}),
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

      const now = new Date().toISOString();
      const desiredById = new Map(flattened.map((f) => [f.id, f]));
      const effectiveProtectedIds = options?.forceReset
        ? new Set<string>()
        : protectedClosure.directlyProtectedIds;
      const effectiveAncestorIds = options?.forceReset
        ? new Set<string>()
        : protectedClosure.ancestorIds;

      const currentByUpperKey = new Map(
        currentTasks
          .filter((t): t is SessionTask & { readonly key: string } => Boolean(t.key))
          .map((t) => [t.key.trim().toUpperCase(), t]),
      );

      const candidateTasks: SessionTask[] = flattened.map((item) => {
        const prev = currentById.get(item.id);
        const prevSameKey = item.key ? currentByUpperKey.get(item.key.trim().toUpperCase()) : undefined;
        const priorRef = prev ?? prevSameKey;
        if (!options?.forceReset && priorRef && scopeType === 'work_session') {
          this.assertNoAcceptanceDowngradeInTx(priorRef, item.acceptanceSpec, item.roleId, {
            nextTitle: item.title,
            ...(item.acceptance !== undefined ? { nextAcceptance: item.acceptance } : {}),
          });
          if (!prev && prevSameKey && prevSameKey.attempts > 0) {
            throw new DynamicDagError(
              'PROTECTED_TASK',
              `PROTECTED_TASK: Cannot recreate same-key task '${item.key}' via task_set_tree to reset attempts (existing attempts=${prevSameKey.attempts}).`,
              { conflictKeys: [item.key!] },
            );
          }
        }
        if (
          options?.forbidStatusForgery &&
          scopeType === 'work_session' &&
          item.key &&
          (item.status === 'done' ||
            item.status === 'waiting_approval' ||
            item.status === 'in_progress') &&
          (Boolean(options?.forceReset) || !prev || prev.status !== item.status)
        ) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `PROTECTED_TASK: Cannot forge execution status '${item.status}' on keyed task '${item.key}' via task_set_tree.`,
            { conflictKeys: [item.key] },
          );
        }
        const effectiveAcceptanceSpec =
          item.acceptanceSpec ?? (prev && !options?.forceReset ? prev.acceptanceSpec : undefined);
        return {
          id: item.id,
          scopeType,
          scopeId,
          ...(item.key ? { key: item.key } : {}),
          ...(item.parentId ? { parentId: item.parentId } : {}),
          position: item.position,
          ...(item.stepId ? { stepId: item.stepId } : {}),
          origin: item.origin ?? 'planned',
          taskKind: item.taskKind ?? 'task',
          ...(item.priority !== undefined && item.priority !== 0
            ? { priority: item.priority }
            : {}),
          ...(item.proposedByTaskId ? { proposedByTaskId: item.proposedByTaskId } : {}),
          title: item.title,
          objective: item.objective ?? '',
          acceptance: item.acceptance ?? '',
          ...(effectiveAcceptanceSpec ? { acceptanceSpec: effectiveAcceptanceSpec } : {}),
          dependsOn: item.dependsOn ? [...item.dependsOn] : [],
          ...(item.roleId ? { roleId: item.roleId } : {}),
          ...(item.binding ? { binding: item.binding } : {}),
          ...(item.reuseWorkerFromTaskKey
            ? { reuseWorkerFromTaskKey: item.reuseWorkerFromTaskKey }
            : {}),
          status: item.status,
          ...(prev && !options?.forceReset && prev.workerSessionId
            ? { workerSessionId: prev.workerSessionId }
            : {}),
          ...(item.note ? { note: item.note } : {}),
          ...(prev && !options?.forceReset && prev.summary ? { summary: prev.summary } : {}),
          artifacts: prev && !options?.forceReset ? [...prev.artifacts] : [],
          ...(prev && !options?.forceReset && prev.error ? { error: prev.error } : {}),
          attempts: prev && !options?.forceReset ? prev.attempts : 0,
          ...(prev && !options?.forceReset && prev.startedAt ? { startedAt: prev.startedAt } : {}),
          ...(prev && !options?.forceReset && prev.finishedAt
            ? { finishedAt: prev.finishedAt }
            : {}),
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        };
      });

      validateCandidateSessionTaskGraph({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
        protectedIds: effectiveProtectedIds,
        ancestorIds: effectiveAncestorIds,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        scopeType,
        scopeId,
        ws,
        candidateTasks,
        options,
      );

      const toDeleteIds = currentTasks
        .filter((t) => options?.forceReset || !desiredById.has(t.id))
        .map((t) => t.id);

      if (!options?.forceReset && toDeleteIds.length > 0) {
        const cascadeIds = collectDescendantTaskIds(toDeleteIds, currentTasks);
        const protectedConflicts = currentTasks
          .filter(
            (t) =>
              cascadeIds.has(t.id) &&
              (effectiveProtectedIds.has(t.id) || effectiveAncestorIds.has(t.id)),
          )
          .map((t) => t.key ?? t.id);
        if (protectedConflicts.length > 0) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `PROTECTED_TASK: Deleting tree nodes would remove protected task(s): ${protectedConflicts.join(', ')}.`,
            { conflictKeys: protectedConflicts },
          );
        }
      }

      let firstWriteFired = false;
      const markFirstWrite = (): void => {
        if (firstWriteFired) return;
        firstWriteFired = true;
        this.graphMutationCommitHook?.('after_first_write');
      };

      if (toDeleteIds.length > 0) {
        const deleted = this.deleteTasksBottomUpInTx(toDeleteIds, currentTasks);
        if (deleted) {
          markFirstWrite();
          this.graphMutationCommitHook?.('after_delete');
        }
      }

      if (options?.forceReset) {
        for (const item of flattened) {
          this.store.createSessionTask({
            id: item.id,
            scopeType,
            scopeId,
            ...(item.key ? { key: item.key } : {}),
            ...(item.parentId ? { parentId: item.parentId } : {}),
            position: item.position,
            ...(item.stepId ? { stepId: item.stepId } : {}),
            ...(item.origin ? { origin: item.origin } : {}),
            ...(item.taskKind ? { taskKind: item.taskKind } : {}),
            ...(item.priority !== undefined ? { priority: item.priority } : {}),
            ...(item.proposedByTaskId ? { proposedByTaskId: item.proposedByTaskId } : {}),
            title: item.title,
            ...(item.objective ? { objective: item.objective } : {}),
            ...(item.acceptance ? { acceptance: item.acceptance } : {}),
            ...(item.acceptanceSpec ? { acceptanceSpec: item.acceptanceSpec } : {}),
            ...(item.dependsOn ? { dependsOn: item.dependsOn } : {}),
            ...(item.roleId ? { roleId: item.roleId } : {}),
            ...(item.binding ? { binding: item.binding } : {}),
            ...(item.reuseWorkerFromTaskKey
              ? { reuseWorkerFromTaskKey: item.reuseWorkerFromTaskKey }
              : {}),
            status: item.status,
            ...(item.note ? { note: item.note } : {}),
          });
          markFirstWrite();
        }
      } else {
        // Pre-clear keys on non-protected surviving tasks whose key changes to avoid UNIQUE collisions
        for (const item of flattened) {
          const prev = currentById.get(item.id);
          if (!prev) continue;
          if (effectiveProtectedIds.has(prev.id) || effectiveAncestorIds.has(prev.id)) continue;
          const prevKey = prev.key?.trim().toUpperCase();
          const nextKey = item.key?.trim().toUpperCase();
          if (prevKey && prevKey !== nextKey) {
            this.store.updateSessionTask(prev.id, { key: null });
            markFirstWrite();
          }
        }

        for (const item of flattened) {
          const prev = currentById.get(item.id);
          if (prev) {
            if (effectiveProtectedIds.has(prev.id) || effectiveAncestorIds.has(prev.id)) {
              // Keep protected/ancestor rows untouched in place (preserving workerSessionId, runs, attempts)
              if (prev.position !== item.position) {
                this.store.updateSessionTask(prev.id, { position: item.position });
                markFirstWrite();
              }
              continue;
            }
            this.store.updateSessionTask(prev.id, {
              key: item.key ?? null,
              parentId: item.parentId ?? null,
              position: item.position,
              stepId: item.stepId ?? null,
              origin: item.origin ?? 'planned',
              taskKind: item.taskKind ?? 'task',
              priority: item.priority ?? 0,
              proposedByTaskId: item.proposedByTaskId ?? null,
              title: item.title,
              objective: item.objective ?? '',
              acceptance: item.acceptance ?? '',
              ...(item.acceptanceSpec !== undefined ? { acceptanceSpec: item.acceptanceSpec } : {}),
              dependsOn: item.dependsOn ?? [],
              roleId: item.roleId ?? null,
              binding: item.binding ?? null,
              reuseWorkerFromTaskKey: item.reuseWorkerFromTaskKey ?? null,
              status: item.status,
              ...(item.status === 'pending'
                ? { error: null, permissionDenials: null, finishedAt: null }
                : {}),
              note: item.note ?? null,
            });
            markFirstWrite();
          } else {
            this.store.createSessionTask({
              id: item.id,
              scopeType,
              scopeId,
              ...(item.key ? { key: item.key } : {}),
              ...(item.parentId ? { parentId: item.parentId } : {}),
              position: item.position,
              ...(item.stepId ? { stepId: item.stepId } : {}),
              ...(item.origin ? { origin: item.origin } : {}),
              ...(item.taskKind ? { taskKind: item.taskKind } : {}),
              ...(item.priority !== undefined ? { priority: item.priority } : {}),
              ...(item.proposedByTaskId ? { proposedByTaskId: item.proposedByTaskId } : {}),
              title: item.title,
              ...(item.objective ? { objective: item.objective } : {}),
              ...(item.acceptance ? { acceptance: item.acceptance } : {}),
              ...(item.acceptanceSpec ? { acceptanceSpec: item.acceptanceSpec } : {}),
              ...(item.dependsOn ? { dependsOn: item.dependsOn } : {}),
              ...(item.roleId ? { roleId: item.roleId } : {}),
              ...(item.binding ? { binding: item.binding } : {}),
              ...(item.reuseWorkerFromTaskKey
                ? { reuseWorkerFromTaskKey: item.reuseWorkerFromTaskKey }
                : {}),
              status: item.status,
              ...(item.note ? { note: item.note } : {}),
            });
            markFirstWrite();
          }
        }
      }

      const persisted = this.verifyReadBackInTx({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
        protectedIds: effectiveProtectedIds,
        ancestorIds: effectiveAncestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');
      const roots = buildSessionTaskTree(persisted, MAX_TASK_DEPTH);
      return {
        wsCode: ws?.code,
        validatedAuth,
        snapshot: {
          scopeType,
          scopeId,
          roots,
          flat: persisted,
          summary: summarizeSessionTaskTree(roots),
          graphVersion: computeSessionTaskGraphVersion(persisted),
        } satisfies SessionTaskTreeSnapshot,
      };
    });

    this.emitTasksChanged(scopeType, scopeId);
    this.applyPostCommitContinuousSync(
      scopeType,
      scopeId,
      committed.wsCode,
      committed.snapshot.flat,
      committed.snapshot.graphVersion,
      committed.validatedAuth,
    );
    return committed.snapshot;
  }

  upsertTask(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    input: UpsertSessionTaskInput,
  ): SessionTask {
    const committed = this.runGraphWriteTransaction(() => {
      const ws = this.assertWorkSessionWriteAccessInTx(scopeType, scopeId);
      const currentTasks = this.store.listSessionTasks(scopeType, scopeId);
      this.assertExpectedGraphVersionInTx(currentTasks, input.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope(scopeType, scopeId);

      const existing = input.id
        ? this.resolveTaskInSnapshot(currentTasks, scopeId, input.id)
        : input.key
          ? this.resolveTaskInSnapshot(currentTasks, scopeId, input.key)
          : undefined;
      const byId = new Map(currentTasks.map((t) => [t.id, t]));

      let resolvedParentId: string | null | undefined;
      if (input.parentId === null) {
        resolvedParentId = null;
      } else if (input.parentId !== undefined) {
        const parent = this.resolveTaskInSnapshot(currentTasks, scopeId, input.parentId);
        if (!parent) {
          throw new DynamicDagError(
            'INVALID_DAG',
            `INVALID_DAG: Parent task '${input.parentId}' not found in current ${scopeType} scope.`,
            { conflictKeys: [input.key ?? input.id ?? input.parentId] },
          );
        }
        if (existing && parent.id === existing.id) {
          throw new DynamicDagError(
            'INVALID_DAG',
            `INVALID_DAG: Task '${existing.id}' cannot be its own parent.`,
            { conflictKeys: [existing.key ?? existing.id] },
          );
        }
        let cursor: SessionTask | undefined = parent;
        let depth = 1;
        while (cursor?.parentId) {
          if (existing && cursor.parentId === existing.id) {
            throw new DynamicDagError(
              'INVALID_DAG',
              `INVALID_DAG: Reparenting task '${existing.id}' under '${parent.id}' creates a cycle.`,
              { conflictKeys: [existing.key ?? existing.id] },
            );
          }
          cursor = byId.get(cursor.parentId);
          depth += 1;
          if (depth > MAX_TASK_DEPTH) {
            throw new DynamicDagError(
              'INVALID_DAG',
              `INVALID_DAG: Task tree exceeds maximum nesting depth of ${MAX_TASK_DEPTH}.`,
              { conflictKeys: [existing?.key ?? input.key ?? parent.id] },
            );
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
      const effectiveKey = nextKey ?? existing?.key;
      const nextTaskKind = input.taskKind ?? existing?.taskKind ?? 'task';

      const protectedClosure = collectProtectedTaskAndAncestorIds(currentTasks, {
        claimedTaskIds,
      });

      // Forbid stripping key on an existing keyed task with protection, active claim, failure, or execution history
      if (
        scopeType === 'work_session' &&
        existing?.key &&
        input.key !== undefined &&
        !input.key.trim() &&
        (protectedClosure.directlyProtectedIds.has(existing.id) ||
          existing.attempts > 0 ||
          existing.status === 'failed' ||
          Boolean(existing.workerSessionId) ||
          Boolean(existing.startedAt) ||
          Boolean(existing.finishedAt))
      ) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot clear key on protected or executed task '${existing.key}' via task_upsert.`,
          { conflictKeys: [existing.key] },
        );
      }

      // Agent-facing status forgery guard for executable keyed tasks in a WorkSession
      if (input.forbidStatusForgery && scopeType === 'work_session' && effectiveKey && status) {
        const isExecutableTaskInput = Boolean(
          existing ||
            input.roleId ||
            input.binding ||
            (input.objective && input.objective.trim().length > 0) ||
            (normalizedDependsOn && normalizedDependsOn.length > 0) ||
            input.reuseWorkerFromTaskKey ||
            this.dispatchManager.getRunningDispatchIds(scopeId).length > 0,
        );
        if (
          status === 'done' ||
          status === 'waiting_approval' ||
          (status === 'in_progress' && isExecutableTaskInput)
        ) {
          if (!existing || existing.status !== status) {
            throw new DynamicDagError(
              'PROTECTED_TASK',
              `PROTECTED_TASK: Cannot forge execution status '${status}' on executable task '${effectiveKey}' via task_upsert.`,
              { conflictKeys: [effectiveKey] },
            );
          }
        }
        if (
          existing &&
          status === 'pending' &&
          ((ws &&
            this.getTaskRetryBudgetForSession(
              ws,
              existing,
              this.store.getDomainById(ws.domainId),
              MAX_TASK_ATTEMPTS,
            ).exhausted) ||
            (!ws && existing.attempts >= MAX_TASK_ATTEMPTS) ||
            (existing.status === 'failed' && ws?.status === 'paused'))
        ) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `PROTECTED_TASK: Cannot reset exhausted failed task '${effectiveKey}' to pending via task_upsert.`,
            { conflictKeys: [effectiveKey] },
          );
        }
      }

      const allowedStatusOnlyIds = new Set<string>();
      if (existing && protectedClosure.directlyProtectedIds.has(existing.id) && status !== undefined && status !== existing.status) {
        const hasRealExecutionEvidence =
          existing.status === 'done' ||
          existing.status === 'waiting_approval' ||
          claimedTaskIds.has(existing.id) ||
          existing.attempts > 0 ||
          Boolean(existing.workerSessionId) ||
          Boolean(existing.startedAt) ||
          Boolean(existing.finishedAt);
        if (!hasRealExecutionEvidence && !input.forbidStatusForgery) {
          allowedStatusOnlyIds.add(existing.id);
        }
      }

      let validatedAcceptanceSpec: TaskAcceptanceSpec | null | undefined;
      if (input.acceptanceSpec === null) {
        validatedAcceptanceSpec = null;
      } else if (input.acceptanceSpec !== undefined) {
        const specCheck = validateAcceptanceSpec(input.acceptanceSpec);
        if (!specCheck.ok) {
          throw new DynamicDagError(
            'INVALID_DAG',
            `${specCheck.code}: ${specCheck.reason}`,
            { conflictKeys: [input.key ?? input.id ?? 'acceptanceSpec'] },
          );
        }
        validatedAcceptanceSpec = specCheck.spec;
      }

      if (existing && scopeType === 'work_session') {
        const nextSpecForCheck =
          validatedAcceptanceSpec === null
            ? undefined
            : validatedAcceptanceSpec !== undefined
              ? validatedAcceptanceSpec
              : existing.acceptanceSpec;
        const nextRoleForCheck =
          input.roleId === null
            ? undefined
            : input.roleId !== undefined
              ? input.roleId
              : existing.roleId;
        this.assertNoAcceptanceDowngradeInTx(existing, nextSpecForCheck, nextRoleForCheck, {
          explicitSpecCleared: input.acceptanceSpec === null,
          ...(input.title !== undefined ? { nextTitle: input.title } : {}),
          ...(input.acceptance !== undefined ? { nextAcceptance: input.acceptance } : {}),
        });
      }

      const now = new Date().toISOString();
      let targetId: string;
      let candidateTasks: SessionTask[];

      if (existing) {
        targetId = existing.id;
        const nextParentId =
          resolvedParentId === null
            ? undefined
            : resolvedParentId !== undefined
              ? resolvedParentId
              : existing.parentId;
        const nextRoleId =
          input.roleId === null
            ? undefined
            : input.roleId !== undefined
              ? input.roleId
              : existing.roleId;
        const nextBinding =
          input.binding === null
            ? undefined
            : input.binding !== undefined
              ? input.binding
              : existing.binding;
        const nextReuseKey =
          input.reuseWorkerFromTaskKey === null
            ? undefined
            : input.reuseWorkerFromTaskKey !== undefined
              ? input.reuseWorkerFromTaskKey.trim() || undefined
              : existing.reuseWorkerFromTaskKey;
        const nextNote =
          input.note === null
            ? undefined
            : input.note !== undefined
              ? input.note.trim() || undefined
              : existing.note;

        const updatedCandidate: SessionTask = {
          ...existing,
          ...(nextKey ? { key: nextKey } : {}),
          ...(nextParentId !== undefined ? { parentId: nextParentId } : {}),
          position: input.position ?? existing.position,
          ...(input.stepId !== undefined
            ? input.stepId
              ? { stepId: input.stepId }
              : {}
            : existing.stepId
              ? { stepId: existing.stepId }
              : {}),
          origin: input.origin ?? existing.origin ?? 'planned',
          taskKind: nextTaskKind,
          ...(input.priority !== undefined
            ? input.priority !== 0
              ? { priority: input.priority }
              : {}
            : existing.priority !== undefined
              ? { priority: existing.priority }
              : {}),
          title:
            input.title !== undefined ? input.title.trim() || existing.title : existing.title,
          objective: input.objective !== undefined ? input.objective.trim() : existing.objective,
          acceptance:
            input.acceptance !== undefined ? input.acceptance.trim() : existing.acceptance,
          ...(validatedAcceptanceSpec === null
            ? {}
            : validatedAcceptanceSpec !== undefined
              ? { acceptanceSpec: validatedAcceptanceSpec }
              : existing.acceptanceSpec
                ? { acceptanceSpec: existing.acceptanceSpec }
                : {}),
          dependsOn: normalizedDependsOn ?? existing.dependsOn,
          ...(nextRoleId !== undefined ? { roleId: nextRoleId } : {}),
          ...(nextBinding !== undefined ? { binding: nextBinding } : {}),
          ...(nextReuseKey !== undefined ? { reuseWorkerFromTaskKey: nextReuseKey } : {}),
          status: status ?? existing.status,
          ...(nextNote !== undefined ? { note: nextNote } : {}),
          updatedAt: now,
        };
        if (nextKey === undefined) delete (updatedCandidate as { key?: string }).key;
        if (nextParentId === undefined) delete (updatedCandidate as { parentId?: string }).parentId;
        if (nextRoleId === undefined) delete (updatedCandidate as { roleId?: SpecialistRoleId }).roleId;
        if (nextBinding === undefined) delete (updatedCandidate as { binding?: AgentBinding }).binding;
        if (nextReuseKey === undefined) {
          delete (updatedCandidate as { reuseWorkerFromTaskKey?: string }).reuseWorkerFromTaskKey;
        }
        if (nextNote === undefined) delete (updatedCandidate as { note?: string }).note;
        if (validatedAcceptanceSpec === null) {
          delete (updatedCandidate as { acceptanceSpec?: TaskAcceptanceSpec }).acceptanceSpec;
        }

        candidateTasks = currentTasks.map((t) => (t.id === existing.id ? updatedCandidate : t));
      } else {
        const title = input.title?.trim();
        if (!title) {
          throw new DynamicDagError(
            'INVALID_DAG',
            'INVALID_DAG: Creating a new task requires a non-empty title.',
          );
        }
        targetId = this.allocateTaskId(scopeType, scopeId, input.id, new Set<string>());
        const newCandidate: SessionTask = {
          id: targetId,
          scopeType,
          scopeId,
          ...(nextKey ? { key: nextKey } : {}),
          ...(typeof resolvedParentId === 'string' ? { parentId: resolvedParentId } : {}),
          position: input.position ?? currentTasks.length,
          ...(typeof input.stepId === 'string' && input.stepId.trim()
            ? { stepId: input.stepId.trim() }
            : {}),
          origin: input.origin ?? 'planned',
          taskKind: nextTaskKind,
          ...(input.priority !== undefined && input.priority !== 0
            ? { priority: input.priority }
            : {}),
          ...(typeof input.proposedByTaskId === 'string' && input.proposedByTaskId.trim()
            ? { proposedByTaskId: input.proposedByTaskId.trim() }
            : {}),
          title,
          objective: input.objective?.trim() ?? '',
          acceptance: input.acceptance?.trim() ?? '',
          ...(validatedAcceptanceSpec ? { acceptanceSpec: validatedAcceptanceSpec } : {}),
          dependsOn: normalizedDependsOn ?? [],
          ...(input.roleId ? { roleId: input.roleId } : {}),
          ...(input.binding ? { binding: input.binding } : {}),
          ...(typeof input.reuseWorkerFromTaskKey === 'string' &&
          input.reuseWorkerFromTaskKey.trim()
            ? { reuseWorkerFromTaskKey: input.reuseWorkerFromTaskKey.trim() }
            : input.reuseWorkerFromTaskKey === null ||
                (typeof input.reuseWorkerFromTaskKey === 'string' &&
                  !input.reuseWorkerFromTaskKey.trim())
              ? { reuseWorkerOptOut: true }
              : {}),
          status: status ?? 'pending',
          ...(input.note ? { note: input.note.trim() } : {}),
          artifacts: [],
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        };
        candidateTasks = [...currentTasks, newCandidate];
      }

      validateCandidateSessionTaskGraph({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
        allowedStatusOnlyIds,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        scopeType,
        scopeId,
        ws,
        candidateTasks,
        input,
      );

      let persistedTarget: SessionTask;
      if (existing) {
        persistedTarget = this.store.updateSessionTask(existing.id, {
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
          ...(validatedAcceptanceSpec !== undefined
            ? { acceptanceSpec: validatedAcceptanceSpec }
            : {}),
          ...(normalizedDependsOn !== undefined ? { dependsOn: normalizedDependsOn } : {}),
          ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
          ...(input.binding !== undefined ? { binding: input.binding } : {}),
          ...(input.reuseWorkerFromTaskKey !== undefined
            ? {
                reuseWorkerFromTaskKey:
                  input.reuseWorkerFromTaskKey === null
                    ? null
                    : input.reuseWorkerFromTaskKey.trim() || null,
                reuseWorkerOptOut:
                  input.reuseWorkerFromTaskKey === null ||
                  !input.reuseWorkerFromTaskKey.trim(),
              }
            : {}),
          ...(status !== undefined ? { status } : {}),
          ...(status === 'pending'
            ? { error: null, permissionDenials: null, finishedAt: null }
            : {}),
          ...(input.note !== undefined
            ? { note: input.note === null ? null : input.note.trim() }
            : {}),
        });
      } else {
        persistedTarget = this.store.createSessionTask({
          id: targetId,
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
          title: input.title!.trim(),
          ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
          ...(input.acceptance?.trim() ? { acceptance: input.acceptance.trim() } : {}),
          ...(validatedAcceptanceSpec ? { acceptanceSpec: validatedAcceptanceSpec } : {}),
          ...(normalizedDependsOn && normalizedDependsOn.length > 0
            ? { dependsOn: normalizedDependsOn }
            : {}),
          ...(input.roleId ? { roleId: input.roleId } : {}),
          ...(input.binding ? { binding: input.binding } : {}),
          ...(typeof input.reuseWorkerFromTaskKey === 'string' &&
          input.reuseWorkerFromTaskKey.trim()
            ? { reuseWorkerFromTaskKey: input.reuseWorkerFromTaskKey.trim() }
            : input.reuseWorkerFromTaskKey === null ||
                (typeof input.reuseWorkerFromTaskKey === 'string' &&
                  !input.reuseWorkerFromTaskKey.trim())
              ? { reuseWorkerOptOut: true }
              : {}),
          status: status ?? 'pending',
          ...(input.note ? { note: input.note.trim() } : {}),
        });
      }
      this.graphMutationCommitHook?.('after_first_write');

      const persisted = this.verifyReadBackInTx({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
        allowedStatusOnlyIds,
      });
      this.graphMutationCommitHook?.('before_commit');
      return {
        task: persistedTarget,
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        wsCode: ws?.code,
        validatedAuth,
      };
    });

    this.emitTasksChanged(scopeType, scopeId);
    this.applyPostCommitContinuousSync(
      scopeType,
      scopeId,
      committed.wsCode,
      committed.persisted,
      committed.graphVersion,
      committed.validatedAuth,
    );
    return committed.task;
  }

  removeTask(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    idOrKey: string,
    options?: {
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): boolean {
    const outcome = this.runGraphWriteTransaction(() => {
      const ws = this.assertWorkSessionWriteAccessInTx(scopeType, scopeId);
      const currentTasks = this.store.listSessionTasks(scopeType, scopeId);
      this.assertExpectedGraphVersionInTx(currentTasks, options?.expectedGraphVersion);
      const existing = this.resolveTaskInSnapshot(currentTasks, scopeId, idOrKey);
      if (!existing) {
        return {
          deleted: false as const,
          persisted: currentTasks,
          graphVersion: computeSessionTaskGraphVersion(currentTasks),
          wsCode: ws?.code,
          validatedAuth: undefined,
        };
      }

      const claimedTaskIds = this.getClaimedTaskIdsForScope(scopeType, scopeId);
      const protectedClosure = collectProtectedTaskAndAncestorIds(currentTasks, {
        claimedTaskIds,
      });

      const toDeleteIds = collectDescendantTaskIds([existing.id], currentTasks);
      const protectedToDelete = currentTasks
        .filter(
          (t) =>
            toDeleteIds.has(t.id) &&
            (protectedClosure.directlyProtectedIds.has(t.id) ||
              protectedClosure.ancestorIds.has(t.id)),
        )
        .map((t) => t.key ?? t.id);
      if (protectedToDelete.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot remove task '${existing.key ?? existing.id}' because it or its descendants are protected: ${protectedToDelete.join(', ')}.`,
          { conflictKeys: protectedToDelete },
        );
      }

      if (scopeType === 'work_session') {
        const reviewFindings = this.store.listReviewFindings(scopeId);
        const governedToDelete = currentTasks
          .filter((t) => toDeleteIds.has(t.id) && this.hasTaskGovernanceConstraints(t, reviewFindings))
          .map((t) => t.key ?? t.id);
        if (governedToDelete.length > 0) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `cannot_bypass_acceptance_checks: Cannot remove governed task(s) [${governedToDelete.join(', ')}] via removeTask.`,
            { conflictKeys: governedToDelete },
          );
        }
      }

      // Build transitive upstream map for all deleted keyed nodes so removing a node preserves
      // transitive dependencies (including any failed upstream) on surviving downstream tasks.
      const deletedTasksByUpperKey = new Map<string, SessionTask>();
      for (const t of currentTasks) {
        if (toDeleteIds.has(t.id) && t.key) {
          deletedTasksByUpperKey.set(t.key.trim().toUpperCase(), t);
        }
      }

      const resolveSurvivingUpstreams = (key: string, visited = new Set<string>()): string[] => {
        const upper = key.trim().toUpperCase();
        if (!upper || visited.has(upper)) return [];
        visited.add(upper);
        const delNode = deletedTasksByUpperKey.get(upper);
        if (!delNode) return [upper];
        const out: string[] = [];
        for (const up of delNode.dependsOn) {
          out.push(...resolveSurvivingUpstreams(up, visited));
        }
        return out;
      };

      const downstreamUpdates: Array<{
        readonly taskId: string;
        readonly nextDeps: string[];
      }> = [];
      for (const item of currentTasks) {
        if (toDeleteIds.has(item.id) || !item.key) continue;
        const upperDeps = item.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean);
        if (!upperDeps.some((d) => deletedTasksByUpperKey.has(d))) continue;
        if (
          protectedClosure.directlyProtectedIds.has(item.id) ||
          protectedClosure.ancestorIds.has(item.id)
        ) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `PROTECTED_TASK: Cannot remove '${existing.key ?? existing.id}' because protected downstream task '${item.key}' depends on it.`,
            { conflictKeys: [existing.key ?? existing.id, item.key] },
          );
        }
        const selfUpper = item.key.trim().toUpperCase();
        const nextDeps = Array.from(
          new Set(
            upperDeps.flatMap((d) =>
              deletedTasksByUpperKey.has(d) ? resolveSurvivingUpstreams(d) : [d],
            ),
          ),
        ).filter((d) => d && d !== selfUpper);
        downstreamUpdates.push({ taskId: item.id, nextDeps });
      }

      const updateMap = new Map(downstreamUpdates.map((u) => [u.taskId, u.nextDeps]));
      const candidateTasks = currentTasks
        .filter((t) => !toDeleteIds.has(t.id))
        .map((t) => (updateMap.has(t.id) ? { ...t, dependsOn: updateMap.get(t.id)! } : t));

      validateCandidateSessionTaskGraph({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        scopeType,
        scopeId,
        ws,
        candidateTasks,
        options,
      );

      let firstWriteFired = false;
      const markFirstWrite = (): void => {
        if (firstWriteFired) return;
        firstWriteFired = true;
        this.graphMutationCommitHook?.('after_first_write');
      };

      for (const upd of downstreamUpdates) {
        this.store.updateSessionTask(upd.taskId, { dependsOn: upd.nextDeps });
        markFirstWrite();
      }
      const removedAny = this.deleteTasksBottomUpInTx(Array.from(toDeleteIds), currentTasks);
      if (removedAny) {
        markFirstWrite();
        this.graphMutationCommitHook?.('after_delete');
      }

      const persisted = this.verifyReadBackInTx({
        scopeType,
        scopeId,
        previousTasks: currentTasks,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');
      return {
        deleted: removedAny,
        deletedIds: Array.from(toDeleteIds),
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        wsCode: ws?.code,
        validatedAuth,
      };
    });

    if (outcome.deleted) {
      if (outcome.deletedIds) {
        for (const deletedId of outcome.deletedIds) {
          this.cancelPendingApprovalForTask(deletedId, 'task_removed');
        }
      }
      this.emitTasksChanged(scopeType, scopeId);
      this.applyPostCommitContinuousSync(
        scopeType,
        scopeId,
        outcome.wsCode,
        outcome.persisted,
        outcome.graphVersion,
        outcome.validatedAuth,
      );
    }
    return outcome.deleted;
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
  ): {
    readonly task: SessionTask;
    readonly rewiredTasks: readonly SessionTask[];
    readonly graphVersion: string;
    readonly affectedKeys: readonly string[];
  } {
    const session = this.workSessions.getWorkSession(sessionRef);

    type RetryExhaustedSentinel = {
      readonly __retryExhausted: true;
      readonly session: WorkSession;
      readonly lastSup: SessionTask;
      readonly inheritedAttempts: number;
      readonly maxAttempts: number;
      readonly attemptedBindings: readonly string[];
    };

      const outcome = this.runGraphWriteTransaction<
      | RetryExhaustedSentinel
      | {
          readonly __retryExhausted: false;
          readonly task: SessionTask;
          readonly rewiredTasks: readonly SessionTask[];
          readonly persisted: readonly SessionTask[];
          readonly graphVersion: string;
          readonly affectedKeys: readonly string[];
          readonly validatedAuth?: { readonly runId: string; readonly approveKeys: readonly string[] };
        }
    >(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, input.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      const protectedClosure = collectProtectedTaskAndAncestorIds(existing, { claimedTaskIds });

      const title = input.title.trim();
      if (!title) {
        throw new DynamicDagError(
          'INVALID_DAG',
          'INVALID_DAG: Inserted task requires a non-empty title.',
        );
      }

      let resolvedParentId: string | undefined;
      if (input.parentId?.trim()) {
        const parent = this.resolveTaskInSnapshot(existing, session.id, input.parentId.trim());
        if (!parent) {
          throw new DynamicDagError(
            'INVALID_DAG',
            `INVALID_DAG: Parent task '${input.parentId.trim()}' not found in session '${liveSession.code}'.`,
            { conflictKeys: [input.parentId.trim()] },
          );
        }
        resolvedParentId = parent.id;
      }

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
        for (const match of input.note.matchAll(
          /(?:supersedes|replaces|replaces_failed):([A-Za-z0-9_-]+)/giu,
        )) {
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
          throw new DynamicDagError(
            'INVALID_DAG',
            `INVALID_DAG: replacesFailedTaskKey '${supKey}' not found in session tasks.`,
            { conflictKeys: [supKey] },
          );
        }
        if (supTask.status !== 'failed' && supTask.status !== 'blocked') {
          const errCode = isDirectlyProtectedTask(supTask, { claimedTaskIds })
            ? 'PROTECTED_TASK'
            : 'INVALID_DAG';
          throw new DynamicDagError(
            errCode,
            `${errCode}: Cannot supersede non-failed task '${supKey}' (status=${supTask.status}).`,
            { conflictKeys: [supKey] },
          );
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

      const supDomain = this.store.getDomainById(liveSession.domainId);
      const supersededBudgets = supersededTasks.map((supTask) => ({
        task: supTask,
        budget: this.getTaskRetryBudgetForSession(
          liveSession,
          supTask,
          supDomain,
          MAX_TASK_ATTEMPTS,
        ),
      }));
      const exhaustedSupEntry = supersededBudgets.find((entry) => entry.budget.exhausted);
      const maxCandidateSupEntry = supersededBudgets.reduce<
        (typeof supersededBudgets)[number] | undefined
      >(
        (best, cur) =>
          !best || cur.budget.candidateAttempts > best.budget.candidateAttempts ? cur : best,
        undefined,
      );
      const inheritedAttempts = maxCandidateSupEntry?.budget.candidateAttempts ?? 0;
      const inheritedTotalAttempts = supersededTasks.reduce(
        (max, supTask) => Math.max(max, supTask.attempts),
        0,
      );
      if (
        supersededTasks.length > 0 &&
        (liveSession.status === 'paused' || Boolean(exhaustedSupEntry))
      ) {
        const refEntry = exhaustedSupEntry ?? supersededBudgets[supersededBudgets.length - 1]!;
        const refRoleId = this.resolveEffectiveRoleForTask(refEntry.task);
        const attemptedBindings = this.collectAttemptedBindingLabels(liveSession, refRoleId);
        return {
          __retryExhausted: true,
          session: liveSession,
          lastSup: refEntry.task,
          inheritedAttempts: Math.max(inheritedTotalAttempts, refEntry.task.attempts),
          maxAttempts: refEntry.budget.maxAttempts,
          attemptedBindings,
        };
      }

      let dagPlan: ReturnType<typeof computeInsertTaskDependencyUpdates>;
      try {
        dagPlan = computeInsertTaskDependencyUpdates({
          existing: nonProposals,
          newKey: key,
          ...(effectiveAfter.size > 0 ? { afterTaskKeys: [...effectiveAfter] } : {}),
          ...(effectiveBefore.size > 0 ? { beforeTaskKeys: [...effectiveBefore] } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new DynamicDagError('INVALID_DAG', `INVALID_DAG: ${msg}`, { conflictKeys: [key] });
      }

      // Protect any downstream task whose dependsOn edge would be rewritten while done/in_progress/waiting_approval/claimed
      const protectedRewireConflicts = dagPlan.downstreamUpdates
        .filter((upd) => protectedClosure.directlyProtectedIds.has(upd.taskId))
        .map((upd) => upd.key);
      if (protectedRewireConflicts.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot rewire dependencies of protected/in-flight task(s): ${protectedRewireConflicts.join(', ')}.`,
          { conflictKeys: protectedRewireConflicts },
        );
      }

      const activeStepId = input.stepId?.trim() || getActiveWorkflowStep(liveSession.workflowSteps)?.id;
      const newId = this.allocateTaskId('work_session', session.id, undefined, new Set(existing.map((t) => t.id)));
      const nowIso = new Date().toISOString();

      const downstreamCleaned = new Map<string, string[]>();
      for (const upd of dagPlan.downstreamUpdates) {
        const cleanedDeps = Array.from(
          new Set(upd.nextDependsOn.filter((d) => !supersededSet.has(d.toUpperCase()))),
        );
        downstreamCleaned.set(upd.taskId, cleanedDeps);
      }
      const supersededIdSet = new Set(supersededTasks.map((t) => t.id));

      let validatedInsertSpec: TaskAcceptanceSpec | undefined;
      if (input.acceptanceSpec !== undefined) {
        const specCheck = validateAcceptanceSpec(input.acceptanceSpec);
        if (!specCheck.ok) {
          throw new DynamicDagError('INVALID_DAG', `${specCheck.code}: ${specCheck.reason}`, {
            conflictKeys: [key],
          });
        }
        validatedInsertSpec = specCheck.spec;
      }

      // D2 two-round same-cause stall guard: pause automatic remediation DAG expansion & preserve retry budgets
      const isRemediationInsert =
        input.taskKind === 'remediation' ||
        validatedInsertSpec?.kind === 'remediation' ||
        (validatedInsertSpec?.remediationForFindingIds?.length ?? 0) > 0;
      if (isRemediationInsert) {
        const existingFindings = this.store.listReviewFindings(session.id);
        const stall = detectRepeatedUnresolvedFindingStall(existingFindings);
        if (stall.stalled) {
          const targetRefs = validatedInsertSpec?.remediationForFindingIds ?? [];
          const hitsStalledFinding =
            targetRefs.length === 0 ||
            targetRefs.some((ref) =>
              existingFindings.some(
                (f) => stall.findingIds.includes(f.findingId) && findingMatchesRef(f, ref),
              ),
            );
          if (hitsStalledFinding) {
            throw new DynamicDagError(
              'PROTECTED_TASK',
              `finding_remediation_stalled: ${stall.reason}`,
              { conflictKeys: [...stall.findingIds] },
            );
          }
        }
      }

      const normalizedObjective = (input.objective ?? title).trim();
      const explicitReuseKey =
        typeof input.reuseWorkerFromTaskKey === 'string'
          ? input.reuseWorkerFromTaskKey.trim() || undefined
          : undefined;
      const reuseWorkerOptOut =
        input.reuseWorkerFromTaskKey === null ||
        (typeof input.reuseWorkerFromTaskKey === 'string' &&
          !input.reuseWorkerFromTaskKey.trim());

      const createdCandidate: SessionTask = {
        id: newId,
        scopeType: 'work_session',
        scopeId: session.id,
        key,
        ...(resolvedParentId ? { parentId: resolvedParentId } : {}),
        position: existing.length,
        ...(activeStepId ? { stepId: activeStepId } : {}),
        origin: input.origin ?? 'dynamic',
        taskKind: input.taskKind ?? 'task',
        ...(input.priority !== undefined && input.priority !== 0 ? { priority: input.priority } : {}),
        title,
        objective: normalizedObjective,
        acceptance: (input.acceptance ?? '').trim(),
        ...(validatedInsertSpec ? { acceptanceSpec: validatedInsertSpec } : {}),
        dependsOn: [...dagPlan.dependsOn],
        ...(input.roleId ? { roleId: input.roleId } : {}),
        ...(input.binding ? { binding: input.binding } : {}),
        ...(explicitReuseKey ? { reuseWorkerFromTaskKey: explicitReuseKey } : {}),
        ...(reuseWorkerOptOut ? { reuseWorkerOptOut: true } : {}),
        status: 'pending',
        ...(input.note ? { note: input.note.trim() } : {}),
        artifacts: [],
        attempts: inheritedAttempts,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const candidateTasks: SessionTask[] = [
        ...existing.map((t) => {
          if (supersededIdSet.has(t.id)) {
            return { ...t, status: 'skipped' as const, note: `Superseded by ${key}`, finishedAt: nowIso };
          }
          if (downstreamCleaned.has(t.id)) {
            return { ...t, dependsOn: downstreamCleaned.get(t.id)! };
          }
          return t;
        }),
        createdCandidate,
      ];

      validateCandidateSessionTaskGraph({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        candidateTasks,
        input,
      );

      const created = this.store.createSessionTask({
        id: newId,
        scopeType: 'work_session',
        scopeId: session.id,
        key,
        ...(resolvedParentId ? { parentId: resolvedParentId } : {}),
        position: existing.length,
        ...(activeStepId ? { stepId: activeStepId } : {}),
        origin: input.origin ?? 'dynamic',
        taskKind: input.taskKind ?? 'task',
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        title,
        objective: (input.objective ?? title).trim(),
        acceptance: (input.acceptance ?? '').trim(),
        ...(validatedInsertSpec ? { acceptanceSpec: validatedInsertSpec } : {}),
        dependsOn: dagPlan.dependsOn,
        ...(input.roleId ? { roleId: input.roleId } : {}),
        ...(input.binding ? { binding: input.binding } : {}),
        ...(explicitReuseKey ? { reuseWorkerFromTaskKey: explicitReuseKey } : {}),
        ...(reuseWorkerOptOut ? { reuseWorkerOptOut: true } : {}),
        ...(input.note ? { note: input.note.trim() } : {}),
        ...(inheritedAttempts > 0 ? { attempts: inheritedAttempts } : {}),
        status: 'pending',
      });
      if (inheritedAttempts > 0 && supDomain) {
        const createdEffectiveRoleId = this.resolveEffectiveRoleForTask(created);
        if (createdEffectiveRoleId && this.roles) {
          const createdFailoverCtx = this.resolveRoleFailoverContext(
            liveSession,
            createdEffectiveRoleId,
            supDomain,
            created.binding,
            { taskId: created.id, taskAttempts: created.attempts },
          );
          const activeBinding =
            createdFailoverCtx.preferredBinding ??
            createdFailoverCtx.candidates[createdFailoverCtx.activeCandidateIndex];
          if (activeBinding && !createdFailoverCtx.overrideBinding) {
            this.taskCandidateAttemptsByTaskId.set(created.id, {
              candidateIndex: createdFailoverCtx.activeCandidateIndex,
              bindingIdentity: this.getBindingIdentity(activeBinding, supDomain),
              attempts: inheritedAttempts,
            });
          }
        }
      }
      this.graphMutationCommitHook?.('after_first_write');

      const rewiredById = new Map<string, SessionTask>();
      for (const supTask of supersededTasks) {
        const updatedSup = this.store.updateSessionTask(supTask.id, {
          status: 'skipped',
          note: `Superseded by ${key}`,
          finishedAt: nowIso,
        });
        rewiredById.set(updatedSup.id, updatedSup);
      }

      for (const [taskId, cleanedDeps] of downstreamCleaned.entries()) {
        const updatedDownstream = this.store.updateSessionTask(taskId, {
          dependsOn: cleanedDeps,
        });
        rewiredById.set(updatedDownstream.id, updatedDownstream);
      }

      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');

      const affectedKeys = Array.from(
        new Set([key, ...[...rewiredById.values()].map((t) => t.key ?? t.id)]),
      );
      return {
        __retryExhausted: false,
        task: created,
        rewiredTasks: [...rewiredById.values()],
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        affectedKeys,
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });

    if (outcome.__retryExhausted) {
      const {
        session: liveSession,
        lastSup,
        inheritedAttempts,
        maxAttempts,
        attemptedBindings,
      } = outcome;
      const paused = this.pauseSessionOnRetryExhausted(liveSession, {
        ...(lastSup.key ? { taskKey: lastSup.key } : {}),
        taskTitle: lastSup.title,
        ...(lastSup.roleId ? { roleId: lastSup.roleId } : {}),
        ...(attemptedBindings.length > 0 ? { attemptedBindings } : {}),
        attempts: Math.max(inheritedAttempts, maxAttempts),
        maxAttempts,
        error: lastSup.error || this.getLatestPauseReason(liveSession.id) || '已达最大重试次数',
      });
      throw new TaskRetryExhaustedError({
        sessionCode: liveSession.code,
        ...(lastSup.key ? { taskKey: lastSup.key } : {}),
        ...(lastSup.roleId ? { roleId: lastSup.roleId } : {}),
        ...(paused.attemptedBindings.length > 0
          ? { attemptedBindings: paused.attemptedBindings }
          : {}),
        attempts: Math.max(inheritedAttempts, maxAttempts),
        maxAttempts,
        sessionPaused: true,
        pauseReason: paused.pauseReason,
        ...(lastSup.error ? { lastError: lastSup.error } : {}),
      });
    }

    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      outcome.persisted,
      outcome.graphVersion,
      outcome.validatedAuth,
    );
    return {
      task: outcome.task,
      rewiredTasks: outcome.rewiredTasks,
      graphVersion: outcome.graphVersion,
      affectedKeys: outcome.affectedKeys,
    };
  }

  /**
   * Dynamically replans all remaining unfinished tasks in a WorkSession while preserving
   * every completed (`done`), currently running (`in_progress`), pending-approval, claimed,
   * pending-proposal, keepFailed node, AND their full ancestor & upstream chains (keeping
   * skipped split parents intact as `skipped` so SQLite `ON DELETE CASCADE` never wipes
   * protected children).
   */
  replanRemainingTasks(
    sessionRef: string,
    nextTasks: readonly ExecutableSessionTaskInput[],
    options?: {
      readonly keepFailed?: boolean;
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): ReplanRemainingTasksResult {
    const session = this.workSessions.getWorkSession(sessionRef);

    type RetryExhaustedSentinel = {
      readonly __retryExhausted: true;
      readonly session: WorkSession;
      readonly lastFailed: SessionTask;
      readonly maxDiscardedAttempts: number;
      readonly maxAttempts: number;
      readonly attemptedBindings: readonly string[];
    };

    const outcome = this.runGraphWriteTransaction<
      | RetryExhaustedSentinel
      | ({
          readonly __retryExhausted: false;
          readonly validatedAuth?: { readonly runId: string; readonly approveKeys: readonly string[] };
        } & ReplanRemainingTasksResult)
    >(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, options?.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);

      const protectedClosure = collectProtectedTaskAndAncestorIds(existing, {
        claimedTaskIds,
        ...(options?.keepFailed ? { keepFailed: true } : {}),
      });

      const preserved = existing.filter((t) => protectedClosure.allPreservedIds.has(t.id));
      const toRemove = existing.filter((t) => !protectedClosure.allPreservedIds.has(t.id));

      const discardedFailed = toRemove.filter((t) => t.status === 'failed' || t.attempts > 0);
      const replanDomain = this.store.getDomainById(liveSession.domainId);
      const discardedBudgets = discardedFailed.map((t) => ({
        task: t,
        budget: this.getTaskRetryBudgetForSession(liveSession, t, replanDomain, MAX_TASK_ATTEMPTS),
      }));
      const exhaustedDiscardedEntry = discardedBudgets.find((entry) => entry.budget.exhausted);
      const maxDiscardedAttempts = discardedBudgets.reduce(
        (max, entry) => Math.max(max, entry.budget.candidateAttempts),
        0,
      );
      const maxDiscardedTotalAttempts = discardedFailed.reduce(
        (max, t) => Math.max(max, t.attempts),
        0,
      );
      if (
        discardedFailed.length > 0 &&
        (liveSession.status === 'paused' || Boolean(exhaustedDiscardedEntry))
      ) {
        const refEntry =
          exhaustedDiscardedEntry ?? discardedBudgets[discardedBudgets.length - 1]!;
        const refRoleId = this.resolveEffectiveRoleForTask(refEntry.task);
        const attemptedBindings = this.collectAttemptedBindingLabels(liveSession, refRoleId);
        return {
          __retryExhausted: true,
          session: liveSession,
          lastFailed: refEntry.task,
          maxDiscardedAttempts: Math.max(maxDiscardedTotalAttempts, refEntry.task.attempts),
          maxAttempts: refEntry.budget.maxAttempts,
          attemptedBindings,
        };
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

      const activeStepId = getActiveWorkflowStep(liveSession.workflowSteps)?.id;
      const usedIds = new Set(preserved.map((t) => t.id));
      const basePos = preserved.reduce((max, t) => Math.max(max, t.position), -1) + 1;
      const nowIso = new Date().toISOString();

      const removedByUpperKey = new Map(
        toRemove
          .filter((t): t is SessionTask & { readonly key: string } => Boolean(t.key))
          .map((t) => [t.key.trim().toUpperCase(), t]),
      );

      const normalizedNew = nextTasks.map((item, idx) => {
        const title = item.title.trim();
        if (!title) {
          throw new DynamicDagError(
            'INVALID_DAG',
            'INVALID_DAG: Every replanned task requires a non-empty title.',
          );
        }
        let validatedSpec: TaskAcceptanceSpec | undefined;
        if (item.acceptanceSpec !== undefined) {
          const specCheck = validateAcceptanceSpec(item.acceptanceSpec);
          if (!specCheck.ok) {
            throw new DynamicDagError('INVALID_DAG', `${specCheck.code}: ${specCheck.reason}`, {
              conflictKeys: [item.key ?? title],
            });
          }
          validatedSpec = specCheck.spec;
        }
        let key = item.key?.trim().toUpperCase();
        if (!key) {
          while (usedKeys.has(`T${autoNum}`)) autoNum += 1;
          key = `T${autoNum++}`;
        } else if (usedKeys.has(key)) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `PROTECTED_TASK: Replanned task key '${key}' collides with a preserved or duplicate task key.`,
            { conflictKeys: [key] },
          );
        }
        usedKeys.add(key);

        const prevRemoved = removedByUpperKey.get(key);
        if (prevRemoved) {
          this.assertNoAcceptanceDowngradeInTx(prevRemoved, validatedSpec, item.roleId, {
            nextTitle: title,
            nextAcceptance: (item.acceptance ?? '').trim(),
          });
        }

        let resolvedParentId: string | undefined;
        if (item.parentId?.trim()) {
          const parent = this.resolveTaskInSnapshot(preserved, session.id, item.parentId.trim());
          if (!parent) {
            throw new DynamicDagError(
              'INVALID_DAG',
              `INVALID_DAG: Parent task '${item.parentId.trim()}' not found among preserved tasks in session '${liveSession.code}'.`,
              { conflictKeys: [key, item.parentId.trim()] },
            );
          }
          resolvedParentId = parent.id;
        }

        const dependsOn = (item.dependsOn ?? [])
          .map((d) => d.trim().toUpperCase())
          .filter(Boolean);
        const id = this.allocateTaskId('work_session', session.id, undefined, usedIds);
        return {
          ...item,
          id,
          key,
          ...(resolvedParentId ? { resolvedParentId } : {}),
          position: basePos + idx,
          title,
          objective: (item.objective ?? title).trim(),
          acceptance: (item.acceptance ?? '').trim(),
          ...(validatedSpec ? { validatedSpec } : {}),
          dependsOn,
        };
      });

      const newKeySet = new Set(normalizedNew.map((n) => n.key));
      const inheritedAttemptsByKey = new Map<string, number>();
      for (const item of normalizedNew) {
        const prevSame = removedByUpperKey.get(item.key);
        if (prevSame && prevSame.attempts > 0) {
          inheritedAttemptsByKey.set(item.key, prevSame.attempts);
        }
      }
      const reviewFindingsForReplan = this.store.listReviewFindings(session.id);
      const removedGovernedDroppedKey = toRemove.filter(
        (t) =>
          (!t.key || !newKeySet.has(t.key.trim().toUpperCase())) &&
          this.hasTaskGovernanceConstraints(t, reviewFindingsForReplan),
      );
      if (removedGovernedDroppedKey.length > 0) {
        for (const dropped of removedGovernedDroppedKey) {
          const droppedKey = dropped.key ?? dropped.id;
          const coveringReplacement = normalizedNew.find((cand) => {
            if (isDesignReviewTask(dropped)) {
              const candIsDr =
                cand.validatedSpec?.kind === 'design_review' ||
                isDesignReviewTask({
                  key: cand.key,
                  title: cand.title,
                  ...(cand.validatedSpec ? { acceptanceSpec: cand.validatedSpec } : {}),
                  ...(cand.roleId ? { roleId: cand.roleId } : {}),
                });
              return candIsDr;
            }
            const prevSpec = dropped.acceptanceSpec;
            const nextSpec = cand.validatedSpec;
            if (prevSpec?.enforced && !nextSpec?.enforced) return false;
            if (
              prevSpec?.designReviewKey &&
              nextSpec?.designReviewKey?.trim().toUpperCase() !==
                prevSpec.designReviewKey.trim().toUpperCase()
            ) {
              return false;
            }
            const prevChecks = prevSpec?.checks ?? [];
            if (prevChecks.length > 0) {
              const nextCheckIds = new Set((nextSpec?.checks ?? []).map((c) => c.id));
              if (prevChecks.some((c) => !nextCheckIds.has(c.id))) return false;
            }
            const prevRemIds = prevSpec?.remediationForFindingIds ?? [];
            if (prevRemIds.length > 0) {
              const nextRemIds = new Set(nextSpec?.remediationForFindingIds ?? []);
              if (prevRemIds.some((id) => !nextRemIds.has(id))) return false;
            }
            const prevVerIds = prevSpec?.verifiesFindingIds ?? [];
            if (prevVerIds.length > 0) {
              const nextVerIds = new Set(nextSpec?.verifiesFindingIds ?? []);
              if (prevVerIds.some((id) => !nextVerIds.has(id))) return false;
            }
            if (
              dropped.roleId &&
              !isReadOnlyRole(dropped.roleId) &&
              cand.roleId &&
              isReadOnlyRole(cand.roleId)
            ) {
              return false;
            }
            if (
              dropped.roleId &&
              !isReadOnlyRole(dropped.roleId) &&
              resolveTaskAcceptanceRequirements({ task: dropped }).hasMachineCheckRequirement
            ) {
              const candReq = resolveTaskAcceptanceRequirements({
                task: {
                  title: cand.title,
                  objective: cand.objective,
                  acceptance: cand.acceptance,
                  ...(nextSpec ? { acceptanceSpec: nextSpec } : {}),
                  ...(cand.roleId ? { roleId: cand.roleId } : {}),
                  ...(cand.stepId ? { stepId: cand.stepId } : {}),
                },
              });
              if (!candReq.hasMachineCheckRequirement && (nextSpec?.checks?.length ?? 0) === 0) {
                return false;
              }
            }
            return true;
          });
          if (!coveringReplacement) {
            throw new DynamicDagError(
              'PROTECTED_TASK',
              `cannot_downgrade_acceptance_spec: Replan cannot drop or strip governance constraints from unfinished task '${droppedKey}'.`,
              { conflictKeys: [droppedKey] },
            );
          }
          if (dropped.attempts > 0) {
            const cur = inheritedAttemptsByKey.get(coveringReplacement.key) ?? 0;
            inheritedAttemptsByKey.set(
              coveringReplacement.key,
              Math.max(cur, dropped.attempts),
            );
          }
        }
      }
      const computeReplannedAttempts = (item: (typeof normalizedNew)[number]): number => {
        const isEntryReplanned =
          maxDiscardedAttempts > 0 && !item.dependsOn.some((dep) => newKeySet.has(dep));
        return Math.max(
          isEntryReplanned ? maxDiscardedAttempts : 0,
          inheritedAttemptsByKey.get(item.key) ?? 0,
        );
      };
      const candidateTasks: SessionTask[] = [
        ...preserved,
        ...normalizedNew.map((item) => {
          const initialAttempts = computeReplannedAttempts(item);
          return {
            id: item.id,
            scopeType: 'work_session' as const,
            scopeId: session.id,
            key: item.key,
            ...(item.resolvedParentId ? { parentId: item.resolvedParentId } : {}),
            position: item.position,
            ...(item.stepId?.trim() || activeStepId
              ? { stepId: item.stepId?.trim() || activeStepId! }
              : {}),
            origin: item.origin ?? 'dynamic',
            taskKind: item.taskKind ?? 'task',
            ...(item.priority !== undefined && item.priority !== 0
              ? { priority: item.priority }
              : {}),
            title: item.title,
            objective: item.objective,
            acceptance: item.acceptance,
            ...(item.validatedSpec ? { acceptanceSpec: item.validatedSpec } : {}),
            dependsOn: item.dependsOn,
            ...(item.roleId ? { roleId: item.roleId } : {}),
            ...(item.binding ? { binding: item.binding } : {}),
            ...(item.reuseWorkerFromTaskKey?.trim()
              ? { reuseWorkerFromTaskKey: item.reuseWorkerFromTaskKey.trim() }
              : {}),
            status: 'pending' as const,
            ...(item.note ? { note: item.note.trim() } : {}),
            artifacts: [],
            attempts: initialAttempts,
            createdAt: nowIso,
            updatedAt: nowIso,
          } satisfies SessionTask;
        }),
      ];

      // Validate full candidate graph (parent同域/无环/depth, unique keys, executable DAG, protected nodes & ancestors)
      validateCandidateSessionTaskGraph({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        candidateTasks,
        options,
      );

      // Verify delete cascade closure never touches any preserved task or ancestor
      const toRemoveIds = toRemove.map((t) => t.id);
      if (toRemoveIds.length > 0) {
        const cascadeIds = collectDescendantTaskIds(toRemoveIds, existing);
        const cascadeConflicts = existing
          .filter((t) => cascadeIds.has(t.id) && protectedClosure.allPreservedIds.has(t.id))
          .map((t) => t.key ?? t.id);
        if (cascadeConflicts.length > 0) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `PROTECTED_TASK: Replan deletion cascade would affect protected task(s): ${cascadeConflicts.join(', ')}.`,
            { conflictKeys: cascadeConflicts },
          );
        }
      }

      let firstWriteFired = false;
      const markFirstWrite = (): void => {
        if (firstWriteFired) return;
        firstWriteFired = true;
        this.graphMutationCommitHook?.('after_first_write');
      };

      const removedKeys = toRemove.filter((item) => Boolean(item.key)).map((item) => item.key!);
      if (toRemoveIds.length > 0) {
        const deletedAny = this.deleteTasksBottomUpInTx(toRemoveIds, existing);
        if (deletedAny) {
          markFirstWrite();
          this.graphMutationCommitHook?.('after_delete');
        }
      }

      const createdTasks: SessionTask[] = [];
      for (const item of normalizedNew) {
        const initialAttempts = computeReplannedAttempts(item);
        const createdTask = this.store.createSessionTask({
          id: item.id,
          scopeType: 'work_session',
          scopeId: session.id,
          key: item.key,
          ...(item.resolvedParentId ? { parentId: item.resolvedParentId } : {}),
          position: item.position,
          ...(item.stepId?.trim() || activeStepId
            ? { stepId: item.stepId?.trim() || activeStepId! }
            : {}),
          origin: item.origin ?? 'dynamic',
          taskKind: item.taskKind ?? 'task',
          ...(item.priority !== undefined ? { priority: item.priority } : {}),
          title: item.title,
          objective: item.objective,
          acceptance: item.acceptance,
          ...(item.validatedSpec ? { acceptanceSpec: item.validatedSpec } : {}),
          dependsOn: item.dependsOn,
          ...(item.roleId ? { roleId: item.roleId } : {}),
          ...(item.binding ? { binding: item.binding } : {}),
          ...(item.reuseWorkerFromTaskKey?.trim()
            ? { reuseWorkerFromTaskKey: item.reuseWorkerFromTaskKey.trim() }
            : {}),
          ...(item.note ? { note: item.note.trim() } : {}),
          ...(initialAttempts > 0 ? { attempts: initialAttempts } : {}),
          status: 'pending',
        });
        const isEntryReplanned =
          maxDiscardedAttempts > 0 && !item.dependsOn.some((dep) => newKeySet.has(dep));
        if (isEntryReplanned && replanDomain) {
          const effRoleId = this.resolveEffectiveRoleForTask(createdTask);
          if (effRoleId && this.roles) {
            const replanFailoverCtx = this.resolveRoleFailoverContext(
              liveSession,
              effRoleId,
              replanDomain,
              createdTask.binding,
              { taskId: createdTask.id, taskAttempts: createdTask.attempts },
            );
            const activeBinding =
              replanFailoverCtx.preferredBinding ??
              replanFailoverCtx.candidates[replanFailoverCtx.activeCandidateIndex];
            if (activeBinding && !replanFailoverCtx.overrideBinding) {
              this.taskCandidateAttemptsByTaskId.set(createdTask.id, {
                candidateIndex: replanFailoverCtx.activeCandidateIndex,
                bindingIdentity: this.getBindingIdentity(activeBinding, replanDomain),
                attempts: maxDiscardedAttempts,
              });
            }
          }
        }
        createdTasks.push(createdTask);
        markFirstWrite();
      }

      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');

      const graphVersion = computeSessionTaskGraphVersion(persisted);
      const roots = buildSessionTaskTree(persisted, MAX_TASK_DEPTH);
      const tree: SessionTaskTreeSnapshot = {
        scopeType: 'work_session',
        scopeId: session.id,
        roots,
        flat: persisted,
        summary: summarizeSessionTaskTree(roots),
        graphVersion,
      };
      const keptKeys = preservedKeyed.map((t) => t.key!);
      const affectedKeys = Array.from(
        new Set([...removedKeys, ...createdTasks.map((t) => t.key ?? t.id)]),
      );

      return {
        __retryExhausted: false,
        keptKeys,
        removedKeys,
        createdTasks,
        tree,
        graphVersion,
        affectedKeys,
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });

    if (outcome.__retryExhausted) {
      const {
        session: liveSession,
        lastFailed,
        maxDiscardedAttempts,
        maxAttempts,
        attemptedBindings,
      } = outcome;
      const paused = this.pauseSessionOnRetryExhausted(liveSession, {
        ...(lastFailed.key ? { taskKey: lastFailed.key } : {}),
        taskTitle: lastFailed.title,
        ...(lastFailed.roleId ? { roleId: lastFailed.roleId } : {}),
        ...(attemptedBindings.length > 0 ? { attemptedBindings } : {}),
        attempts: Math.max(maxDiscardedAttempts, maxAttempts),
        maxAttempts,
        error: lastFailed.error || this.getLatestPauseReason(liveSession.id) || '已达最大重试次数',
      });
      throw new TaskRetryExhaustedError({
        sessionCode: liveSession.code,
        ...(lastFailed.key ? { taskKey: lastFailed.key } : {}),
        ...(lastFailed.roleId ? { roleId: lastFailed.roleId } : {}),
        ...(paused.attemptedBindings.length > 0
          ? { attemptedBindings: paused.attemptedBindings }
          : {}),
        attempts: Math.max(maxDiscardedAttempts, maxAttempts),
        maxAttempts,
        sessionPaused: true,
        pauseReason: paused.pauseReason,
        ...(lastFailed.error ? { lastError: lastFailed.error } : {}),
      });
    }

    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      outcome.tree.flat,
      outcome.graphVersion,
      outcome.validatedAuth,
    );
    return {
      keptKeys: outcome.keptKeys,
      removedKeys: outcome.removedKeys,
      createdTasks: outcome.createdTasks,
      tree: outcome.tree,
      graphVersion: outcome.graphVersion,
      affectedKeys: outcome.affectedKeys,
    };
  }

  splitDynamicTask(
    sessionRef: string,
    targetTaskRef: string,
    subTasks: readonly SplitDynamicSubTaskInput[],
    options?: {
      readonly chain?: boolean;
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): {
    readonly originalTask: SessionTask;
    readonly subTasks: readonly SessionTask[];
    readonly rewiredTasks: readonly SessionTask[];
    readonly graphVersion: string;
    readonly affectedKeys: readonly string[];
  } {
    const session = this.workSessions.getWorkSession(sessionRef);

    type RetryExhaustedSentinel = {
      readonly __retryExhausted: true;
      readonly session: WorkSession;
      readonly target: SessionTask;
    };

    const outcome = this.runGraphWriteTransaction<
      | RetryExhaustedSentinel
      | {
          readonly __retryExhausted: false;
          readonly originalTask: SessionTask;
          readonly subTasks: readonly SessionTask[];
          readonly rewiredTasks: readonly SessionTask[];
          readonly persisted: readonly SessionTask[];
          readonly graphVersion: string;
          readonly affectedKeys: readonly string[];
          readonly validatedAuth?: { readonly runId: string; readonly approveKeys: readonly string[] };
        }
    >(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, options?.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      const protectedClosure = collectProtectedTaskAndAncestorIds(existing, { claimedTaskIds });

      const target = this.resolveTaskInSnapshot(existing, session.id, targetTaskRef);
      if (!target) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Task '${targetTaskRef}' not found in session '${liveSession.code}'.`,
          { conflictKeys: [targetTaskRef] },
        );
      }
      if (!target.key) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Task '${targetTaskRef}' must have a key before splitting.`,
          { conflictKeys: [targetTaskRef] },
        );
      }
      if (isDirectlyProtectedTask(target, { claimedTaskIds })) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot split protected task '${target.key}' (status=${target.status}).`,
          { conflictKeys: [target.key] },
        );
      }
      const descendantIds = collectDescendantTaskIds([target.id], existing);
      const protectedDesc = existing
        .filter((t) => t.id !== target.id && descendantIds.has(t.id) && protectedClosure.directlyProtectedIds.has(t.id))
        .map((t) => t.key ?? t.id);
      if (protectedDesc.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot split task '${target.key}' because it has protected descendant(s): ${protectedDesc.join(', ')}.`,
          { conflictKeys: [target.key, ...protectedDesc] },
        );
      }

      const splitDomain = this.store.getDomainById(liveSession.domainId);
      if (
        this.getTaskRetryBudgetForSession(liveSession, target, splitDomain, MAX_TASK_ATTEMPTS)
          .exhausted ||
        (target.status === 'failed' && liveSession.status === 'paused')
      ) {
        return { __retryExhausted: true, session: liveSession, target };
      }

      const usedKeys = new Set(existing.map((t) => t.key?.toUpperCase()).filter(Boolean) as string[]);
      const usedIds = new Set(existing.map((t) => t.id));
      const normalizedSubs = subTasks.map((sub, idx) => {
        const title = sub.title.trim();
        if (!title) {
          throw new DynamicDagError(
            'INVALID_DAG',
            'INVALID_DAG: Every split sub-task requires a non-empty title.',
          );
        }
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
        const mergedSpec = this.mergeSubtaskAcceptanceSpec(target.acceptanceSpec, sub.acceptanceSpec);
        if (mergedSpec !== undefined) {
          const specCheck = validateAcceptanceSpec(mergedSpec);
          if (!specCheck.ok) {
            throw new DynamicDagError('INVALID_DAG', `${specCheck.code}: ${specCheck.reason}`, {
              conflictKeys: [key],
            });
          }
        }
        const id = this.allocateTaskId('work_session', session.id, undefined, usedIds);
        return { ...sub, id, key, title, ...(mergedSpec ? { mergedSpec } : {}) };
      });

      let dagPlan: ReturnType<typeof computeSplitTaskDependencyUpdates>;
      try {
        dagPlan = computeSplitTaskDependencyUpdates({
          existing: existing.filter((t) => t.taskKind !== 'proposal'),
          targetTask: target,
          subTasks: normalizedSubs.map((s) => ({
            key: s.key,
            ...(s.dependsOn ? { dependsOn: s.dependsOn } : {}),
          })),
          ...(options?.chain !== undefined ? { chain: options.chain } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new DynamicDagError('INVALID_DAG', `INVALID_DAG: ${msg}`, {
          conflictKeys: [target.key],
        });
      }

      const protectedDownstream = dagPlan.downstreamUpdates
        .filter((upd) => protectedClosure.directlyProtectedIds.has(upd.taskId))
        .map((upd) => upd.key);
      if (protectedDownstream.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot split '${target.key}' because protected downstream task(s) depend on it: ${protectedDownstream.join(', ')}.`,
          { conflictKeys: [target.key, ...protectedDownstream] },
        );
      }

      const now = new Date().toISOString();
      const splitNote = `Split into: ${normalizedSubs.map((s) => s.key).join(', ')}`;
      const downstreamMap = new Map(dagPlan.downstreamUpdates.map((u) => [u.taskId, [...u.nextDependsOn]]));
      const shouldInheritAttemptsOnSplit =
        target.attempts > 0 &&
        (Boolean(target.acceptanceSpec?.enforced) ||
          (target.acceptanceSpec?.checks?.length ?? 0) > 0 ||
          Boolean(target.acceptanceSpec?.designReviewKey?.trim()) ||
          (target.acceptanceSpec?.remediationForFindingIds?.length ?? 0) > 0 ||
          (target.acceptanceSpec?.verifiesFindingIds?.length ?? 0) > 0 ||
          target.taskKind === 'remediation');
      const inheritedSubAttempts = shouldInheritAttemptsOnSplit ? target.attempts : 0;

      const candidateTasks: SessionTask[] = [
        ...existing.map((t) => {
          if (t.id === target.id) {
            return { ...t, status: 'skipped' as const, note: splitNote, finishedAt: now };
          }
          if (downstreamMap.has(t.id)) {
            return { ...t, dependsOn: downstreamMap.get(t.id)! };
          }
          return t;
        }),
        ...normalizedSubs.map((sub, idx) => {
          const planEntry = dagPlan.subTasks[idx]!;
          const effectiveRole = sub.roleId ?? target.roleId;
          const effectiveBinding = sub.binding ?? target.binding;
          const effectiveStep = sub.stepId?.trim() || target.stepId;
          const effectivePriority =
            sub.priority !== undefined ? sub.priority : target.priority;
          return {
            id: sub.id,
            scopeType: 'work_session' as const,
            scopeId: session.id,
            key: sub.key,
            parentId: target.id,
            position: idx,
            ...(effectiveStep ? { stepId: effectiveStep } : {}),
            origin: 'dynamic' as const,
            taskKind: 'subtask' as const,
            ...(effectivePriority !== undefined && effectivePriority !== 0
              ? { priority: effectivePriority }
              : {}),
            title: sub.title,
            objective: (sub.objective ?? sub.title).trim(),
            acceptance: (sub.acceptance ?? target.acceptance ?? '').trim(),
            ...(sub.mergedSpec ? { acceptanceSpec: sub.mergedSpec } : {}),
            dependsOn: [...planEntry.dependsOn],
            ...(effectiveRole ? { roleId: effectiveRole } : {}),
            ...(effectiveBinding ? { binding: effectiveBinding } : {}),
            ...(sub.reuseWorkerFromTaskKey?.trim()
              ? { reuseWorkerFromTaskKey: sub.reuseWorkerFromTaskKey.trim() }
              : {}),
            status: 'pending' as const,
            ...(sub.note ? { note: sub.note.trim() } : {}),
            artifacts: [],
            attempts: inheritedSubAttempts,
            createdAt: now,
            updatedAt: now,
          } satisfies SessionTask;
        }),
      ];

      validateCandidateSessionTaskGraph({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        candidateTasks,
        options,
      );

      const originalUpdated = this.store.updateSessionTask(target.id, {
        status: 'skipped',
        note: splitNote,
        finishedAt: now,
      });
      this.graphMutationCommitHook?.('after_first_write');

      const createdSubs: SessionTask[] = [];
      normalizedSubs.forEach((sub, idx) => {
        const planEntry = dagPlan.subTasks[idx]!;
        createdSubs.push(
          this.store.createSessionTask({
            id: sub.id,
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
            title: sub.title,
            objective: (sub.objective ?? sub.title).trim(),
            acceptance: (sub.acceptance ?? target.acceptance ?? '').trim(),
            ...(sub.mergedSpec ? { acceptanceSpec: sub.mergedSpec } : {}),
            dependsOn: planEntry.dependsOn,
            ...(sub.roleId ?? target.roleId ? { roleId: (sub.roleId ?? target.roleId)! } : {}),
            ...(sub.binding ?? target.binding
              ? { binding: (sub.binding ?? target.binding)! }
              : {}),
            ...(sub.reuseWorkerFromTaskKey?.trim()
              ? { reuseWorkerFromTaskKey: sub.reuseWorkerFromTaskKey.trim() }
              : {}),
            ...(sub.note ? { note: sub.note.trim() } : {}),
            ...(inheritedSubAttempts > 0 ? { attempts: inheritedSubAttempts } : {}),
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

      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');

      const affectedKeys = Array.from(
        new Set([
          target.key,
          ...createdSubs.map((s) => s.key ?? s.id),
          ...rewiredTasks.map((r) => r.key ?? r.id),
        ]),
      );

      return {
        __retryExhausted: false,
        originalTask: originalUpdated,
        subTasks: createdSubs,
        rewiredTasks,
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        affectedKeys,
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });

    if (outcome.__retryExhausted) {
      const { session: liveSession, target } = outcome;
      const splitDomain = this.store.getDomainById(liveSession.domainId);
      const splitBudget = this.getTaskRetryBudgetForSession(
        liveSession,
        target,
        splitDomain,
        MAX_TASK_ATTEMPTS,
      );
      const attemptedBindings = this.collectAttemptedBindingLabels(
        liveSession,
        this.resolveEffectiveRoleForTask(target),
      );
      const paused = this.pauseSessionOnRetryExhausted(liveSession, {
        taskKey: target.key!,
        taskTitle: target.title,
        ...(target.roleId ? { roleId: target.roleId } : {}),
        ...(attemptedBindings.length > 0 ? { attemptedBindings } : {}),
        attempts: Math.max(target.attempts, splitBudget.maxAttempts),
        maxAttempts: splitBudget.maxAttempts,
        error: target.error || this.getLatestPauseReason(liveSession.id) || '已达最大重试次数',
      });
      throw new TaskRetryExhaustedError({
        sessionCode: liveSession.code,
        taskKey: target.key!,
        ...(target.roleId ? { roleId: target.roleId } : {}),
        ...(paused.attemptedBindings.length > 0
          ? { attemptedBindings: paused.attemptedBindings }
          : {}),
        attempts: Math.max(target.attempts, splitBudget.maxAttempts),
        maxAttempts: splitBudget.maxAttempts,
        sessionPaused: true,
        pauseReason: paused.pauseReason,
        ...(target.error ? { lastError: target.error } : {}),
      });
    }

    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      outcome.persisted,
      outcome.graphVersion,
      outcome.validatedAuth,
    );
    return {
      originalTask: outcome.originalTask,
      subTasks: outcome.subTasks,
      rewiredTasks: outcome.rewiredTasks,
      graphVersion: outcome.graphVersion,
      affectedKeys: outcome.affectedKeys,
    };
  }

  skipTask(
    sessionRef: string,
    taskRef: string,
    reason?: string,
    options?: {
      readonly cascade?: boolean;
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): {
    readonly task: SessionTask;
    readonly cascadedKeys: readonly string[];
    readonly graphVersion: string;
    readonly affectedKeys: readonly string[];
    readonly waivedVerification?: boolean;
  } {
    const session = this.workSessions.getWorkSession(sessionRef);

    const committed = this.runGraphWriteTransaction(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const all = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(all, options?.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      const protectedClosure = collectProtectedTaskAndAncestorIds(all, { claimedTaskIds });

      const task = this.resolveTaskInSnapshot(all, session.id, taskRef);
      if (!task) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Task '${taskRef}' not found in session '${liveSession.code}'.`,
          { conflictKeys: [taskRef] },
        );
      }
      if (isDirectlyProtectedTask(task, { claimedTaskIds })) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot skip protected task '${task.key ?? task.id}' (status=${task.status}).`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      // P3 D3: Protect governed tasks (enforced acceptanceSpec, machine checks, design review, or active remediation)
      const openSessionFindings = this.store
        .listReviewFindings(session.id)
        .filter(
          (f) =>
            (f.severity === 'P0' || f.severity === 'P1') &&
            f.status !== 'verified' &&
            f.status !== 'waived',
        );
      const trimmedReason = reason?.trim() ?? '';
      const assertCanSkipTask = (target: SessionTask, actionLabel: string): boolean => {
        const isGovernedCheckTask =
          Boolean(target.acceptanceSpec?.enforced) ||
          (target.acceptanceSpec?.checks?.length ?? 0) > 0 ||
          isDesignReviewTask(target);
        if (isGovernedCheckTask) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `cannot_skip_governed_task: Cannot ${actionLabel} governed task '${target.key ?? target.id}' with required acceptance checks or design review gate.`,
            { conflictKeys: [task.key ?? task.id, target.key ?? target.id] },
          );
        }
        const targetFindingRefs = [
          ...(target.acceptanceSpec?.remediationForFindingIds ?? []),
          ...(target.acceptanceSpec?.verifiesFindingIds ?? []),
        ];
        if (
          targetFindingRefs.length > 0 &&
          targetFindingRefs.some((ref) => openSessionFindings.some((f) => findingMatchesRef(f, ref)))
        ) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `cannot_skip_governed_task: Cannot ${actionLabel} task '${target.key ?? target.id}' while bound P0/P1 review finding(s) remain unresolved.`,
            { conflictKeys: [task.key ?? task.id, target.key ?? target.id] },
          );
        }
        const isVerOrRev = isVerificationOrReviewTask(target);
        if (isVerOrRev && !trimmedReason) {
          throw new DynamicDagError(
            'INVALID_DAG',
            `validation_error: Skipping verification/review task '${target.key ?? target.id}' requires a non-empty reason.`,
            { conflictKeys: [task.key ?? task.id, target.key ?? target.id] },
          );
        }
        return isVerOrRev;
      };

      const isVerificationOrReview = assertCanSkipTask(task, 'skip');
      let anyWaivedVerification = isVerificationOrReview;

      const now = new Date().toISOString();
      const skipNote = isVerificationOrReview
        ? trimmedReason.startsWith('[waived_verification]')
          ? trimmedReason
          : `[waived_verification] ${trimmedReason}`
        : trimmedReason || task.note || 'Skipped dynamically';
      const cascadedIds = new Set<string>();
      const cascadedKeys: string[] = [];
      const cascadedNotesById = new Map<string, string>();
      const downstreamDepUpdates = new Map<string, string[]>();

      if (options?.cascade && task.key) {
        const skippedKeys = new Set<string>([task.key.toUpperCase()]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const item of all) {
            if (
              item.id === task.id ||
              !item.key ||
              skippedKeys.has(item.key.toUpperCase()) ||
              item.status === 'skipped'
            ) {
              continue;
            }
            if (item.dependsOn.some((d) => skippedKeys.has(d.trim().toUpperCase()))) {
              if (protectedClosure.directlyProtectedIds.has(item.id)) {
                throw new DynamicDagError(
                  'PROTECTED_TASK',
                  `PROTECTED_TASK: Cascade skip from '${task.key}' cannot skip protected downstream task '${item.key}' (status=${item.status}).`,
                  { conflictKeys: [task.key, item.key] },
                );
              }
              const cascadedIsVerOrRev = assertCanSkipTask(
                item,
                `cascade skip from '${task.key}'`,
              );
              if (cascadedIsVerOrRev) {
                anyWaivedVerification = true;
                const waivedCascadedNote = trimmedReason.startsWith('[waived_verification]')
                  ? `${trimmedReason} (cascaded skip from ${task.key})`
                  : `[waived_verification] ${trimmedReason} (cascaded skip from ${task.key})`;
                cascadedNotesById.set(item.id, waivedCascadedNote);
              } else {
                cascadedNotesById.set(item.id, `Cascaded skip from ${task.key}`);
              }
              skippedKeys.add(item.key.toUpperCase());
              cascadedIds.add(item.id);
              cascadedKeys.push(item.key);
              changed = true;
            }
          }
        }
      } else if (task.key && task.dependsOn.length > 0) {
        // Preserve transitive upstream prerequisites when splicing out a skipped middle node
        const skippedUpper = task.key.toUpperCase();
        const upstreamDeps = task.dependsOn.map((u) => u.trim().toUpperCase()).filter(Boolean);
        for (const item of all) {
          if (item.id === task.id || !item.key) continue;
          const upperDeps = item.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean);
          if (!upperDeps.includes(skippedUpper)) continue;
          if (protectedClosure.directlyProtectedIds.has(item.id)) {
            throw new DynamicDagError(
              'PROTECTED_TASK',
              `PROTECTED_TASK: Cannot skip '${task.key}' because protected downstream task '${item.key}' depends on it.`,
              { conflictKeys: [task.key, item.key] },
            );
          }
          const nextDeps = [
            ...new Set(upperDeps.flatMap((d) => (d === skippedUpper ? upstreamDeps : [d]))),
          ].filter((d) => d && d !== item.key!.toUpperCase());
          downstreamDepUpdates.set(item.id, nextDeps);
        }
      }

      const candidateTasks: SessionTask[] = all.map((item) => {
        if (item.id === task.id) {
          return { ...item, status: 'skipped' as const, note: skipNote, finishedAt: now };
        }
        if (cascadedIds.has(item.id)) {
          return {
            ...item,
            status: 'skipped' as const,
            note: cascadedNotesById.get(item.id) ?? `Cascaded skip from ${task.key}`,
            finishedAt: now,
          };
        }
        if (downstreamDepUpdates.has(item.id)) {
          return { ...item, dependsOn: downstreamDepUpdates.get(item.id)! };
        }
        return item;
      });

      validateCandidateSessionTaskGraph({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: all,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        candidateTasks,
        options,
      );

      const skipped = this.store.updateSessionTask(task.id, {
        status: 'skipped',
        note: skipNote,
        finishedAt: now,
      });
      this.graphMutationCommitHook?.('after_first_write');

      for (const id of cascadedIds) {
        this.store.updateSessionTask(id, {
          status: 'skipped',
          note: cascadedNotesById.get(id) ?? `Cascaded skip from ${skipped.key}`,
          finishedAt: now,
        });
      }
      for (const [id, nextDeps] of downstreamDepUpdates.entries()) {
        this.store.updateSessionTask(id, { dependsOn: nextDeps });
      }

      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: all,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');

      const rewiredKeys = all
        .filter((t) => downstreamDepUpdates.has(t.id))
        .map((t) => t.key ?? t.id);
      const affectedKeys = Array.from(
        new Set([skipped.key ?? skipped.id, ...cascadedKeys, ...rewiredKeys]),
      );
      return {
        task: skipped,
        cascadedIds: Array.from(cascadedIds),
        cascadedKeys,
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        affectedKeys,
        waivedVerification: anyWaivedVerification,
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });

    this.cancelPendingApprovalForTask(committed.task.id, 'task_skipped');
    for (const cascadedId of committed.cascadedIds) {
      this.cancelPendingApprovalForTask(cascadedId, 'task_skipped');
    }
    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      committed.persisted,
      committed.graphVersion,
      committed.validatedAuth,
    );
    return {
      task: committed.task,
      cascadedKeys: committed.cascadedKeys,
      graphVersion: committed.graphVersion,
      affectedKeys: committed.affectedKeys,
      ...(committed.waivedVerification ? { waivedVerification: true } : {}),
    };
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

    const created = this.runGraphWriteTransaction(() => {
      const ws = this.assertWorkSessionWriteAccessInTx('work_session', session.id);
      const existing = this.store.listSessionTasks('work_session', session.id);
      const proposer = input.proposedByTaskRef
        ? this.resolveTaskInSnapshot(existing, session.id, input.proposedByTaskRef)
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

      const stepId =
        proposer?.stepId ?? getActiveWorkflowStep((ws ?? session).workflowSteps)?.id;
      return this.store.createSessionTask({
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
      readonly acceptanceSpec?: TaskAcceptanceSpec;
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): {
    readonly task: SessionTask;
    readonly rewiredTasks: readonly SessionTask[];
    readonly graphVersion: string;
    readonly affectedKeys: readonly string[];
  } {
    const session = this.workSessions.getWorkSession(sessionRef);

    const committed = this.runGraphWriteTransaction(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, decision.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      const protectedClosure = collectProtectedTaskAndAncestorIds(existing, { claimedTaskIds });

      const proposal = this.resolveTaskInSnapshot(existing, session.id, proposalRef);
      if (!proposal) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Proposal '${proposalRef}' not found in session '${liveSession.code}'.`,
          { conflictKeys: [proposalRef] },
        );
      }
      // Strictly require a pending worker proposal (taskKind='proposal' & status='waiting_approval');
      // normal worker tasks paused on human permission approval can NEVER be adopted/rejected as proposals.
      if (!isPendingWorkerProposal(proposal)) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Task '${proposalRef}' is not a pending proposal (kind=${proposal.taskKind ?? 'task'}, status=${proposal.status}).`,
          { conflictKeys: [proposal.key ?? proposal.id] },
        );
      }

      const allowedProposalTransitionIds = new Set<string>([proposal.id]);

      if (decision.action === 'reject') {
        // Phase 5 Q2: rejecting a reviewer remediation proposal requires an explicit non-empty note
        const proposer = proposal.proposedByTaskId
          ? this.resolveTaskInSnapshot(existing, session.id, proposal.proposedByTaskId)
          : undefined;
        const isReviewRemediationProposal = Boolean(
          proposer?.roleId === 'reviewer' || proposer?.stepId?.trim().toLowerCase() === 'review',
        );
        if (isReviewRemediationProposal && !decision.note?.trim()) {
          throw new Error(
            `Rejecting reviewer remediation proposal '${proposal.id}' requires a non-empty note with concrete reason and verifiable alternative evidence.`,
          );
        }
        const now = new Date().toISOString();
        const rejectNote = decision.note?.trim() || 'Rejected by WorkSession Sage';
        const candidateTasks = existing.map((t) =>
          t.id === proposal.id
            ? { ...t, status: 'cancelled' as const, note: rejectNote, finishedAt: now }
            : t,
        );
        validateCandidateSessionTaskGraph({
          scopeType: 'work_session',
          scopeId: session.id,
          previousTasks: existing,
          candidateTasks,
          protectedIds: protectedClosure.directlyProtectedIds,
          ancestorIds: protectedClosure.ancestorIds,
          allowedProposalTransitionIds,
        });
        const validatedAuth = this.validatePreCommitAuthorizationInTx(
          'work_session',
          session.id,
          liveSession,
          candidateTasks,
          decision,
        );
        const rejected = this.store.updateSessionTask(proposal.id, {
          status: 'cancelled',
          note: rejectNote,
          finishedAt: now,
        });
        this.graphMutationCommitHook?.('after_first_write');
        const persisted = this.verifyReadBackInTx({
          scopeType: 'work_session',
          scopeId: session.id,
          previousTasks: existing,
          candidateTasks,
          protectedIds: protectedClosure.directlyProtectedIds,
          ancestorIds: protectedClosure.ancestorIds,
          allowedProposalTransitionIds,
        });
        this.graphMutationCommitHook?.('before_commit');
        return {
          task: rejected,
          rewiredTasks: [],
          persisted,
          graphVersion: computeSessionTaskGraphVersion(persisted),
          affectedKeys: [rejected.key ?? rejected.id],
          ...(validatedAuth ? { validatedAuth } : {}),
        };
      }

      const key = (decision.key?.trim() || this.allocateNextTaskKey(existing)).toUpperCase();
      let dagPlan: ReturnType<typeof computeInsertTaskDependencyUpdates>;
      try {
        dagPlan = computeInsertTaskDependencyUpdates({
          existing: existing.filter((t) => t.id !== proposal.id && t.taskKind !== 'proposal'),
          newKey: key,
          ...(decision.afterTaskKeys ? { afterTaskKeys: decision.afterTaskKeys } : {}),
          ...(decision.beforeTaskKeys ? { beforeTaskKeys: decision.beforeTaskKeys } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new DynamicDagError('INVALID_DAG', `INVALID_DAG: ${msg}`, { conflictKeys: [key] });
      }

      const protectedDownstream = dagPlan.downstreamUpdates
        .filter((upd) => protectedClosure.directlyProtectedIds.has(upd.taskId))
        .map((upd) => upd.key);
      if (protectedDownstream.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot adopt proposal before protected/in-flight task(s): ${protectedDownstream.join(', ')}.`,
          { conflictKeys: protectedDownstream },
        );
      }

      let validatedProposalSpec: TaskAcceptanceSpec | undefined;
      if (decision.acceptanceSpec !== undefined) {
        const specCheck = validateAcceptanceSpec(decision.acceptanceSpec);
        if (!specCheck.ok) {
          throw new DynamicDagError('INVALID_DAG', `${specCheck.code}: ${specCheck.reason}`, {
            conflictKeys: [key],
          });
        }
        validatedProposalSpec = specCheck.spec;
      }

      const downstreamMap = new Map(
        dagPlan.downstreamUpdates.map((u) => [u.taskId, [...u.nextDependsOn]]),
      );
      const candidateTasks = existing.map((t) => {
        if (t.id === proposal.id) {
          return {
            ...t,
            key,
            taskKind: 'task' as const,
            status: 'pending' as const,
            dependsOn: [...dagPlan.dependsOn],
            ...(decision.roleId !== undefined ? { roleId: decision.roleId } : {}),
            ...(decision.priority !== undefined ? { priority: decision.priority } : {}),
            ...(decision.note?.trim() ? { note: decision.note.trim() } : {}),
            ...(validatedProposalSpec ? { acceptanceSpec: validatedProposalSpec } : {}),
          };
        }
        if (downstreamMap.has(t.id)) {
          return { ...t, dependsOn: downstreamMap.get(t.id)! };
        }
        return t;
      });

      validateCandidateSessionTaskGraph({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
        allowedProposalTransitionIds,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        candidateTasks,
        decision,
      );

      const adopted = this.store.updateSessionTask(proposal.id, {
        key,
        taskKind: 'task',
        status: 'pending',
        dependsOn: dagPlan.dependsOn,
        ...(decision.roleId !== undefined ? { roleId: decision.roleId } : {}),
        ...(decision.priority !== undefined ? { priority: decision.priority } : {}),
        ...(decision.note?.trim() ? { note: decision.note.trim() } : {}),
        ...(validatedProposalSpec ? { acceptanceSpec: validatedProposalSpec } : {}),
      });
      this.graphMutationCommitHook?.('after_first_write');

      const rewiredTasks: SessionTask[] = [];
      for (const upd of dagPlan.downstreamUpdates) {
        rewiredTasks.push(
          this.store.updateSessionTask(upd.taskId, { dependsOn: upd.nextDependsOn }),
        );
      }

      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
        allowedProposalTransitionIds,
      });
      this.graphMutationCommitHook?.('before_commit');

      const affectedKeys = Array.from(
        new Set([key, ...rewiredTasks.map((t) => t.key ?? t.id)]),
      );
      return {
        task: adopted,
        rewiredTasks,
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        affectedKeys,
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });

    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      committed.persisted,
      committed.graphVersion,
      committed.validatedAuth,
    );
    return {
      task: committed.task,
      rewiredTasks: committed.rewiredTasks,
      graphVersion: committed.graphVersion,
      affectedKeys: committed.affectedKeys,
    };
  }

  addExecutableTask(
    sessionRef: string,
    input: ExecutableSessionTaskInput & {
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const committed = this.runGraphWriteTransaction(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, input.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      const protectedClosure = collectProtectedTaskAndAncestorIds(existing, { claimedTaskIds });

      const title = input.title.trim();
      if (!title) {
        throw new DynamicDagError(
          'INVALID_DAG',
          'INVALID_DAG: Executable task requires a non-empty title.',
        );
      }
      const key = (input.key?.trim() || this.allocateNextTaskKey(existing)).toUpperCase();
      const dependsOn = (input.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean);

      let resolvedParentId: string | undefined;
      if (input.parentId?.trim()) {
        const parent = this.resolveTaskInSnapshot(existing, session.id, input.parentId.trim());
        if (!parent) {
          throw new DynamicDagError(
            'INVALID_DAG',
            `INVALID_DAG: Parent task '${input.parentId.trim()}' not found in session '${liveSession.code}'.`,
            { conflictKeys: [key, input.parentId.trim()] },
          );
        }
        resolvedParentId = parent.id;
      }

      const activeStepId = input.stepId?.trim() || getActiveWorkflowStep(liveSession.workflowSteps)?.id;
      const newId = this.allocateTaskId(
        'work_session',
        session.id,
        undefined,
        new Set(existing.map((t) => t.id)),
      );
      const now = new Date().toISOString();
      const newCandidate: SessionTask = {
        id: newId,
        scopeType: 'work_session',
        scopeId: session.id,
        key,
        ...(resolvedParentId ? { parentId: resolvedParentId } : {}),
        position: existing.length,
        ...(activeStepId ? { stepId: activeStepId } : {}),
        origin: input.origin ?? 'planned',
        taskKind: input.taskKind ?? (resolvedParentId ? 'subtask' : 'task'),
        ...(input.priority !== undefined && input.priority !== 0 ? { priority: input.priority } : {}),
        title,
        objective: (input.objective ?? title).trim(),
        acceptance: (input.acceptance ?? '').trim(),
        dependsOn,
        ...(input.roleId ? { roleId: input.roleId } : {}),
        ...(input.binding ? { binding: input.binding } : {}),
        ...(input.reuseWorkerFromTaskKey?.trim()
          ? { reuseWorkerFromTaskKey: input.reuseWorkerFromTaskKey.trim() }
          : {}),
        status: 'pending',
        ...(input.note ? { note: input.note.trim() } : {}),
        artifacts: [],
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      };
      const candidateTasks = [...existing, newCandidate];

      validateCandidateSessionTaskGraph({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });

      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        candidateTasks,
        input,
      );

      const created = this.store.createSessionTask({
        id: newId,
        scopeType: 'work_session',
        scopeId: session.id,
        key,
        ...(resolvedParentId ? { parentId: resolvedParentId } : {}),
        position: existing.length,
        ...(activeStepId ? { stepId: activeStepId } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        taskKind: input.taskKind ?? (resolvedParentId ? 'subtask' : 'task'),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        title,
        objective: (input.objective ?? title).trim(),
        acceptance: (input.acceptance ?? '').trim(),
        dependsOn,
        ...(input.roleId ? { roleId: input.roleId } : {}),
        ...(input.binding ? { binding: input.binding } : {}),
        ...(input.reuseWorkerFromTaskKey?.trim()
          ? { reuseWorkerFromTaskKey: input.reuseWorkerFromTaskKey.trim() }
          : {}),
        ...(input.note ? { note: input.note.trim() } : {}),
        status: 'pending',
      });
      this.graphMutationCommitHook?.('after_first_write');

      const ensured = this.ensureWorkerSession(liveSession, created).task;
      const finalCandidateTasks = candidateTasks.map((t) =>
        t.id === ensured.id ? ensured : t,
      );
      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks: finalCandidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');
      return {
        task: ensured,
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });

    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      committed.persisted,
      committed.graphVersion,
      committed.validatedAuth,
    );
    return committed.task;
  }

  replaceExecutableTasks(
    sessionRef: string,
    inputs: readonly ExecutableSessionTaskInput[],
    options?: { readonly force?: boolean; readonly expectedGraphVersion?: string },
  ): SessionTask[] {
    const session = this.workSessions.getWorkSession(sessionRef);
    const committed = this.runGraphWriteTransaction(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, options?.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);

      const hasActiveExecution =
        this.dispatchManager.getRunningDispatchIds(session.id).length > 0 ||
        existing.some(
          (t) =>
            t.status === 'in_progress' ||
            isTaskWaitingUserApproval(t) ||
            claimedTaskIds.has(t.id),
        );
      if (hasActiveExecution) {
        const activeKeys = existing
          .filter(
            (t) =>
              t.status === 'in_progress' ||
              isTaskWaitingUserApproval(t) ||
              claimedTaskIds.has(t.id),
          )
          .map((t) => t.key ?? t.id);
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot replace tasks in session '${liveSession.code}' while execution or approval is active (${activeKeys.join(', ') || 'active dispatch'}).`,
          { conflictKeys: activeKeys },
        );
      }

      if (
        !options?.force &&
        existing.some((t) => t.status === 'done' || isPendingWorkerProposal(t))
      ) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Session '${liveSession.code}' already has completed or pending-proposal tasks. Pass force=true to replace them.`,
          {
            conflictKeys: existing
              .filter((t) => t.status === 'done' || isPendingWorkerProposal(t))
              .map((t) => t.key ?? t.id),
          },
        );
      }

      const usedIds = new Set<string>();
      const now = new Date().toISOString();
      const normalized = inputs.map((item, idx) => {
        const title = item.title.trim();
        if (!title) {
          throw new DynamicDagError(
            'INVALID_DAG',
            'INVALID_DAG: Every task requires a non-empty title.',
          );
        }
        let validatedSpec: TaskAcceptanceSpec | undefined;
        if (item.acceptanceSpec !== undefined) {
          const specCheck = validateAcceptanceSpec(item.acceptanceSpec);
          if (!specCheck.ok) {
            throw new DynamicDagError('INVALID_DAG', `${specCheck.code}: ${specCheck.reason}`, {
              conflictKeys: [item.key ?? title],
            });
          }
          validatedSpec = specCheck.spec;
        }
        return {
          id: this.allocateTaskId('work_session', session.id, undefined, usedIds),
          key: (item.key?.trim() || `T${idx + 1}`).toUpperCase(),
          title,
          objective: (item.objective ?? title).trim(),
          acceptance: (item.acceptance ?? '').trim(),
          ...(validatedSpec ? { validatedSpec } : {}),
          dependsOn: (item.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean),
          ...(item.roleId ? { roleId: item.roleId } : {}),
          ...(item.binding ? { binding: item.binding } : {}),
          ...(item.note ? { note: item.note.trim() } : {}),
          position: idx,
        };
      });

      const candidateTasks: SessionTask[] = normalized.map((item) => ({
        id: item.id,
        scopeType: 'work_session',
        scopeId: session.id,
        key: item.key,
        position: item.position,
        origin: 'planned',
        taskKind: 'task',
        title: item.title,
        objective: item.objective,
        acceptance: item.acceptance,
        ...(item.validatedSpec ? { acceptanceSpec: item.validatedSpec } : {}),
        dependsOn: item.dependsOn,
        ...(item.roleId ? { roleId: item.roleId } : {}),
        ...(item.binding ? { binding: item.binding } : {}),
        status: 'pending',
        ...(item.note ? { note: item.note } : {}),
        artifacts: [],
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      }));

      validateCandidateSessionTaskGraph({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
      });
      this.validateCandidateAcceptanceAndDesignReviewInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
      });

      let firstWriteFired = false;
      const markFirstWrite = (): void => {
        if (firstWriteFired) return;
        firstWriteFired = true;
        this.graphMutationCommitHook?.('after_first_write');
      };

      if (existing.length > 0) {
        this.store.deleteSessionTasksForScopeInternal('work_session', session.id);
        markFirstWrite();
        this.graphMutationCommitHook?.('after_delete');
      }

      const created: SessionTask[] = [];
      for (const item of normalized) {
        created.push(
          this.store.createSessionTask({
            id: item.id,
            scopeType: 'work_session',
            scopeId: session.id,
            key: item.key,
            position: item.position,
            title: item.title,
            objective: item.objective,
            acceptance: item.acceptance,
            ...(item.validatedSpec ? { acceptanceSpec: item.validatedSpec } : {}),
            dependsOn: item.dependsOn,
            ...(item.roleId ? { roleId: item.roleId } : {}),
            ...(item.binding ? { binding: item.binding } : {}),
            ...(item.note ? { note: item.note } : {}),
            status: 'pending',
          }),
        );
        markFirstWrite();
      }

      this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
      });
      this.graphMutationCommitHook?.('before_commit');
      return created;
    });

    this.emitTasksChanged('work_session', session.id);
    return committed;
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
    options?: {
      readonly roleId?: SpecialistRoleId | null;
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    if (binding) {
      this.agents.resolveBinding({ domain, subtaskBinding: binding });
    }

    const outcome = this.runGraphWriteTransaction(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, options?.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      const task = this.resolveTaskInSnapshot(existing, session.id, taskRef);
      if (!task) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Task '${taskRef}' not found in session '${liveSession.code}'.`,
          { conflictKeys: [taskRef] },
        );
      }
      if (isDirectlyProtectedTask(task, { claimedTaskIds })) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot change worker binding of protected task '${task.key ?? task.id}' (status=${task.status}).`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      const nextPreview: SessionTask = {
        ...task,
        ...(binding ? { binding } : {}),
        ...(options?.roleId !== undefined ? (options.roleId ? { roleId: options.roleId } : {}) : {}),
      };
      if (binding === null) delete (nextPreview as { binding?: AgentBinding }).binding;
      if (options?.roleId === null) delete (nextPreview as { roleId?: SpecialistRoleId }).roleId;
      const previewTasks = existing.map((t) => (t.id === task.id ? nextPreview : t));
      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        previewTasks,
        options,
      );
      const next = this.store.updateSessionTask(task.id, {
        binding,
        ...(options?.roleId !== undefined ? { roleId: options.roleId } : {}),
      });
      this.graphMutationCommitHook?.('after_first_write');
      const candidateTasks = existing.map((t) => (t.id === next.id ? next : t));
      const protectedClosure = collectProtectedTaskAndAncestorIds(existing, { claimedTaskIds });
      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');
      return {
        task: next,
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });
    if (binding !== null) {
      this.explicitOverrideBindingTaskIds.add(outcome.task.id);
    } else {
      this.explicitOverrideBindingTaskIds.delete(outcome.task.id);
    }
    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      outcome.persisted,
      outcome.graphVersion,
      outcome.validatedAuth,
    );
    return outcome.task;
  }

  assignTaskRole(
    sessionRef: string,
    taskRef: string,
    roleId: SpecialistRoleId | null,
    options?: {
      readonly clearBinding?: boolean;
      readonly expectedGraphVersion?: string;
      readonly authorizeForRunId?: string;
      readonly approveKeys?: readonly string[];
    },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    if (roleId && this.roles) {
      this.resolveRoleExecutionWithFailover(session, roleId, domain, {
        callerPermissionMode: session.permissionMode ?? 'ask',
      });
    }

    const outcome = this.runGraphWriteTransaction(() => {
      const liveSession = this.assertWorkSessionWriteAccessInTx('work_session', session.id)!;
      const existing = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(existing, options?.expectedGraphVersion);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      const task = this.resolveTaskInSnapshot(existing, session.id, taskRef);
      if (!task) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Task '${taskRef}' not found in session '${liveSession.code}'.`,
          { conflictKeys: [taskRef] },
        );
      }
      if (isDirectlyProtectedTask(task, { claimedTaskIds })) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot change role of protected task '${task.key ?? task.id}' (status=${task.status}).`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      const nextPreview: SessionTask = {
        ...task,
        ...(roleId ? { roleId } : {}),
      };
      if (roleId === null) delete (nextPreview as { roleId?: SpecialistRoleId }).roleId;
      if (options?.clearBinding) delete (nextPreview as { binding?: AgentBinding }).binding;
      const previewTasks = existing.map((t) => (t.id === task.id ? nextPreview : t));
      const validatedAuth = this.validatePreCommitAuthorizationInTx(
        'work_session',
        session.id,
        liveSession,
        previewTasks,
        options,
      );
      const next = this.store.updateSessionTask(task.id, {
        roleId,
        ...(options?.clearBinding ? { binding: null } : {}),
      });
      this.graphMutationCommitHook?.('after_first_write');
      const candidateTasks = existing.map((t) => (t.id === next.id ? next : t));
      const protectedClosure = collectProtectedTaskAndAncestorIds(existing, { claimedTaskIds });
      const persisted = this.verifyReadBackInTx({
        scopeType: 'work_session',
        scopeId: session.id,
        previousTasks: existing,
        candidateTasks,
        protectedIds: protectedClosure.directlyProtectedIds,
        ancestorIds: protectedClosure.ancestorIds,
      });
      this.graphMutationCommitHook?.('before_commit');
      return {
        task: next,
        persisted,
        graphVersion: computeSessionTaskGraphVersion(persisted),
        ...(validatedAuth ? { validatedAuth } : {}),
      };
    });
    if (options?.clearBinding) {
      this.explicitOverrideBindingTaskIds.delete(outcome.task.id);
    }
    this.emitTasksChanged('work_session', session.id);
    this.applyPostCommitContinuousSync(
      'work_session',
      session.id,
      session.code,
      outcome.persisted,
      outcome.graphVersion,
      outcome.validatedAuth,
    );
    return outcome.task;
  }

  private resolveTaskEffectiveCwd(
    session: WorkSession,
    task: Pick<SessionTask, 'acceptanceSpec'>,
  ): string {
    const baseRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
    const resolvedBase = path.resolve(baseRoot);
    const specCwd = task.acceptanceSpec?.cwd?.trim();
    if (!specCwd) return resolvedBase;
    return path.isAbsolute(specCwd)
      ? path.resolve(specCwd)
      : path.resolve(resolvedBase, specCwd);
  }

  private canReuseWorkerSession(
    candidate: SessionTask,
    session: WorkSession,
    effectiveRoleId?: SpecialistRoleId,
    binding?: AgentBinding,
    allTasks?: readonly SessionTask[],
    options?: {
      readonly ignoreTaskCap?: boolean;
      readonly excludeTaskIdFromActiveCheck?: string;
      readonly targetTask?: Pick<SessionTask, 'acceptanceSpec'>;
    },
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
    if (options?.targetTask) {
      const candidateCwd = this.resolveTaskEffectiveCwd(session, candidate);
      const targetCwd = this.resolveTaskEffectiveCwd(session, options.targetTask);
      if (candidateCwd !== targetCwd) return false;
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
            { targetTask: task },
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
        !task.reuseWorkerOptOut &&
        (stickyOpts.stickyWorker === true || stickyOpts.stickyWorker !== false);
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
                { targetTask: task },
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
    const effectiveWorkspaceRoot = this.resolveTaskWorkspaceRoots(session, task).primaryRoot;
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
    const mandatoryConstraints = collectMandatoryBriefConstraints({
      task,
      allTasks,
      findings: this.store.listReviewFindings(session.id),
    });
    if (mandatoryConstraints.lines.length > 0) {
      headerLines.push(
        '',
        '## Mandatory Design & Review Constraints',
        ...mandatoryConstraints.lines,
      );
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
        this.knowledgeRetrieval?.getConfig(sessionDomainSlug).maxWorkerBriefChars ??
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
    const isReviewerBrief =
      isReviewerRoleOrStep({ roleId: effectiveRoleId, stepId: task.stepId }) ||
      isReviewerRoleOrStep(task);
    const reviewerOutputLines = isReviewerBrief
      ? [
          'Then end with a fenced `orc-review-result` JSON block matching this exact schema:',
          '```orc-review-result',
          '{"verdict":"PASS|FAIL|WARN","findings":[{"id":"F-1","severity":"P0|P1|P2","summary":"...","targetKeys":["TASK_KEY"]}],"verifiesFindingIds":[]}',
          '```',
        ]
      : [];
    if (contextBudgetEnabled) {
      // Dynamic Discovery & Scope Discipline is already declared in the task_worker system prompt (deduplicated).
      tailSections.push(
        [
          '## Output Format',
          'End with `## Summary` (changes & verification) and `## Artifacts` (`- path/to/changed-file`).',
          ...reviewerOutputLines,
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
          ...reviewerOutputLines,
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
      /** Internal continuous-scheduler pre-claimed state (combines pending->in_progress + attempts++ into one atomic short tx). */
      readonly preClaimed?: {
        readonly startedTask: SessionTask;
        readonly priorAttempts: number;
        readonly reusedFromKeys: readonly string[];
        readonly contextReuseDecision?: ContextReuseDecision;
        readonly runId?: string;
      };
      /** Optional continuous-scheduler compute slot yield/resume hooks invoked around any human approval prompt (TUI provider or callback). */
      readonly onApprovalYield?: () => void;
      readonly onApprovalResume?: () => Promise<unknown> | unknown;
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
    if (!options.preClaimed) {
      const gov = evaluateTaskDispatchGovernance({
        task: found,
        allTasks,
        findings: this.store.listReviewFindings(session.id),
      });
      if (!gov.runnable) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `${gov.blockCode ?? 'governance_blocked'}: ${gov.reason ?? `Task '${found.key ?? found.id}' is blocked by review governance.`}`,
          {
            conflictKeys: [
              ...(gov.blockingTaskKeys ?? []),
              ...(gov.blockingFindingIds ?? []),
            ],
          },
        );
      }
    }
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

    let failoverCtx: ReturnType<SessionTaskService['resolveRoleFailoverContext']>;
    let roleResolution: ResolvedRoleExecution | undefined;
    if (effectiveRoleId && this.roles) {
      const resolvedWithFailover = this.resolveRoleExecutionWithFailover(
        session,
        effectiveRoleId,
        domain,
        {
          callerPermissionMode: effectivePermissionMode,
          ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
          ...(found.binding ? { explicitTaskBinding: found.binding } : {}),
          taskId: found.id,
          ...(found.key ? { taskKey: found.key } : {}),
          taskAttempts: found.attempts,
        },
      );
      session = resolvedWithFailover.session;
      failoverCtx = resolvedWithFailover.failoverCtx;
      roleResolution = resolvedWithFailover.roleResolution;
    } else {
      failoverCtx = this.resolveRoleFailoverContext(
        session,
        effectiveRoleId,
        domain,
        found.binding,
        { taskId: found.id, taskAttempts: found.attempts },
      );
      roleResolution = undefined;
    }

    let resolved =
      roleResolution ??
      this.agents.resolveBinding({
        domain,
        ...(found.binding ? { subtaskBinding: found.binding } : {}),
        permissionModeOverride: effectivePermissionMode,
      });
    let bindingLabel = formatBinding(resolved.binding);
    const maxRetries = options.enforceRetryLimit
      ? Math.min(Math.max(0, options.maxRetries ?? MAX_TASK_RETRIES), MAX_TASK_RETRIES)
      : Math.max(0, options.maxRetries ?? MAX_TASK_RETRIES);
    const maxAttempts = 1 + maxRetries;

    if (options.enforceRetryLimit) {
      const preBudget = this.getTaskRetryBudgetForSession(session, found, domain, maxAttempts);
      const attemptedLabels = this.collectAttemptedBindingLabels(
        session,
        effectiveRoleId,
        bindingLabel,
      );
      if (session.status === 'paused') {
        const pauseReason =
          this.getLatestPauseReason(session.id) ||
          `会话 ${session.code} 已暂停，请等待用户处理问题并执行 $resume 后再继续。`;
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(found.key ? { taskKey: found.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          ...(attemptedLabels.length > 0 ? { attemptedBindings: attemptedLabels } : {}),
          attempts: found.attempts,
          maxAttempts: preBudget.maxAttempts,
          sessionPaused: true,
          pauseReason,
          ...(found.error ? { lastError: found.error } : {}),
        });
      }
      if (preBudget.exhausted) {
        const paused = this.pauseSessionOnRetryExhausted(session, {
          ...(found.key ? { taskKey: found.key } : {}),
          taskTitle: found.title,
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          ...(attemptedLabels.length > 0 ? { attemptedBindings: attemptedLabels } : {}),
          attempts: found.attempts,
          maxAttempts: preBudget.maxAttempts,
          error: found.error || '已达最大重试次数',
        });
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(found.key ? { taskKey: found.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          ...(paused.attemptedBindings.length > 0
            ? { attemptedBindings: paused.attemptedBindings }
            : {}),
          attempts: found.attempts,
          maxAttempts: preBudget.maxAttempts,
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
        const priorAttempts = options.preClaimed ? options.preClaimed.priorAttempts : found.attempts;
        const startedCheck = options.preClaimed
          ? options.preClaimed.startedTask
          : this.store.updateSessionTask(found.id, {
              status: 'in_progress',
              attempts: priorAttempts + 1,
              error: null,
              permissionDenials: null,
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
          const persistedLog = checkRes.fullRedactedLog ?? checkRes.redactedLog;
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
            ...(persistedLog ? ['', '## Log (Redacted)', persistedLog] : []),
          ].join('\n');

          this.consecutiveFailuresBySession.set(session.id, 0);
          this.taskFailureEvidenceByTaskId.delete(startedCheck.id);
          const snapAfterCheck = captureWorkspaceSnapshotSync({ cwd: effectiveWorkspaceRoot });
          const checkSnapToken = snapAfterCheck.ok
            ? snapAfterCheck.snapshotDigest
            : `proof_incomplete:${snapAfterCheck.reasonCode}`;
          const checkRunRef = `stdchk_${crypto.randomBytes(6).toString('hex')}`;
          const checkDecision: WorkerOutcomeDecision = {
            outcome: 'done',
            hasExternalSideEffect: false,
          };
          this.taskOutcomeByTaskId.set(startedCheck.id, checkDecision);
          const completed = this.store.commitTaskAttemptTerminalInTx({
            workSessionId: session.id,
            taskId: startedCheck.id,
            expectedAttempt: startedCheck.attempts,
            expectedStatus: 'in_progress',
            nextStatus: 'done',
            summary,
            artifacts: [],
            permissionDenials: null,
            finishedAt: new Date().toISOString(),
            acceptanceResults: [
              {
                resultKind: 'standard_check',
                checkId: effectiveSpec.templateId,
                runRef: checkRunRef,
                specVersion: startedCheck.acceptanceSpec?.specVersion ?? 1,
                workspaceSnapshot: checkSnapToken,
                status: 'passed',
                details: {
                  templateId: effectiveSpec.templateId,
                  command: checkRes.command,
                  args: checkRes.args ?? [],
                  executed: checkRes.executed,
                  exitCode: checkRes.exitCode,
                  timedOut: checkRes.timedOut,
                  durationMs: checkRes.durationMs,
                  cacheHit: checkRes.cacheHit,
                  fingerprint: checkRes.fingerprint?.fingerprint,
                  ...(persistedLog ? { redactedLog: persistedLog } : {}),
                  output: rawOutput,
                },
              },
              {
                resultKind: 'worker_outcome',
                checkId: '',
                runRef: checkRunRef,
                specVersion: startedCheck.acceptanceSpec?.specVersion ?? 1,
                workspaceSnapshot: checkSnapToken,
                status: 'done',
                details: { hasExternalSideEffect: false },
              },
            ],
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
        let capturedFailure: StructuredFailureEvidence | undefined;
        const logForParsing = checkRes.fullRedactedLog ?? checkRes.redactedLog;
        if (checkRes.status !== 'denied') {
          const isTaskReadOnly = Boolean(
            (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
              resolved.binding.permissionMode === 'readonly',
          );
          capturedFailure =
            partialRerunResult?.latestFailureEvidence ??
            (logForParsing
              ? extractStructuredFailureEvidence(logForParsing, {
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
        const detailError = formatStandardCheckFailureDetail({
          failureMsg,
          ...(capturedFailure ? { evidence: capturedFailure } : {}),
          ...(checkRes.redactedLog ? { rawLog: checkRes.redactedLog } : {}),
          maxChars: 600,
        });
        const failedRawOutput = [
          '## Summary',
          detailError,
          '',
          '## Evidence',
          `- command: ${checkRes.command ?? effectiveSpec.templateId}`,
          `- status: ${checkRes.status} (exitCode=${checkRes.exitCode ?? 'null'}, timedOut=${checkRes.timedOut}, durationMs=${checkRes.durationMs})`,
          ...(checkRes.fingerprint
            ? [
                `- fingerprint: ${checkRes.fingerprint.fingerprint} (proofComplete=${checkRes.fingerprint.proofComplete})`,
              ]
            : []),
          ...(logForParsing ? ['', '## Log (Redacted)', logForParsing] : []),
        ].join('\n');
        const snapAfterFail = captureWorkspaceSnapshotSync({ cwd: effectiveWorkspaceRoot });
        const failSnapToken = snapAfterFail.ok
          ? snapAfterFail.snapshotDigest
          : `proof_incomplete:${snapAfterFail.reasonCode}`;
        const failRunRef = `stdchk_${crypto.randomBytes(6).toString('hex')}`;
        const failedTask = this.store.commitTaskAttemptTerminalInTx({
          workSessionId: session.id,
          taskId: startedCheck.id,
          expectedAttempt: startedCheck.attempts,
          expectedStatus: 'in_progress',
          nextStatus: 'failed',
          error: detailError,
          finishedAt: new Date().toISOString(),
          acceptanceResults: [
            {
              resultKind: 'standard_check',
              checkId: effectiveSpec.templateId,
              runRef: failRunRef,
              specVersion: startedCheck.acceptanceSpec?.specVersion ?? 1,
              workspaceSnapshot: failSnapToken,
              status: checkRes.status,
              errorKind: checkRes.timedOut
                ? 'check_timeout'
                : checkRes.status === 'denied'
                  ? 'permission_denied'
                  : 'standard_check_failed',
              details: {
                templateId: effectiveSpec.templateId,
                command: checkRes.command,
                args: checkRes.args ?? [],
                executed: checkRes.executed,
                exitCode: checkRes.exitCode,
                timedOut: checkRes.timedOut,
                durationMs: checkRes.durationMs,
                reason: failureMsg,
                ...(logForParsing ? { redactedLog: logForParsing } : {}),
                output: failedRawOutput,
              },
            },
          ],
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

    const effectiveBatchId =
      options.batchId ?? `batch_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let currentPreClaimed = options.preClaimed;
    let currentTask = found;
    let currentAllTasks = allTasks;
    let failoverLoopCount = 0;
    const MAX_FAILOVER_LOOPS = 32;

    while (failoverLoopCount <= MAX_FAILOVER_LOOPS) {
      if (failoverLoopCount > 0) {
        session = this.store.getWorkSessionById(session.id) ?? session;
        currentAllTasks = this.store.listSessionTasks('work_session', session.id);
        currentTask =
          this.resolveScopedTask('work_session', session.id, found.id) ?? currentTask;
        if (effectiveRoleId && this.roles) {
          const resolvedWithFailover = this.resolveRoleExecutionWithFailover(
            session,
            effectiveRoleId,
            domain,
            {
              callerPermissionMode: effectivePermissionMode,
              ...(options.reasoningEffort
                ? { callerReasoningEffort: options.reasoningEffort }
                : {}),
              ...(currentTask.binding ? { explicitTaskBinding: currentTask.binding } : {}),
              taskId: currentTask.id,
              ...(currentTask.key ? { taskKey: currentTask.key } : {}),
              taskAttempts: currentTask.attempts,
            },
          );
          session = resolvedWithFailover.session;
          failoverCtx = resolvedWithFailover.failoverCtx;
          roleResolution = resolvedWithFailover.roleResolution;
        } else {
          failoverCtx = this.resolveRoleFailoverContext(
            session,
            effectiveRoleId,
            domain,
            currentTask.binding,
            { taskId: currentTask.id, taskAttempts: currentTask.attempts },
          );
          roleResolution = undefined;
        }
        resolved =
          roleResolution ??
          this.agents.resolveBinding({
            domain,
            ...(currentTask.binding ? { subtaskBinding: currentTask.binding } : {}),
            permissionModeOverride: effectivePermissionMode,
          });
        bindingLabel = formatBinding(resolved.binding);
      }

      const persistedExecutedBinding = toPersistedTaskBinding(resolved.binding);
      const preClaimedBindingMatches =
        !currentPreClaimed ||
        !currentPreClaimed.startedTask.binding ||
        bindingFingerprint(currentPreClaimed.startedTask.binding) ===
          bindingFingerprint(resolved.binding);

      const ensuredInfo =
        currentPreClaimed && preClaimedBindingMatches
          ? {
              task: currentPreClaimed.startedTask,
              reusedFromKeys: currentPreClaimed.reusedFromKeys,
              contextReuseDecision: currentPreClaimed.contextReuseDecision,
            }
          : this.ensureWorkerSession(
              session,
              currentPreClaimed ? currentPreClaimed.startedTask : currentTask,
              {
                ...(effectiveRoleId ? { effectiveRoleId } : {}),
                binding: resolved.binding,
                allTasks: currentAllTasks,
                ...(options.stickyWorker !== undefined
                  ? { stickyWorker: options.stickyWorker }
                  : {}),
                batchId: effectiveBatchId,
              },
            );
      const { task, reusedFromKeys, contextReuseDecision } = ensuredInfo;

      const startedAtMs = Date.now();
      const priorAttempts = currentPreClaimed ? currentPreClaimed.priorAttempts : task.attempts;
      let started = currentPreClaimed
        ? preClaimedBindingMatches
          ? currentPreClaimed.startedTask
          : this.store.updateSessionTask(task.id, {
              ...(effectiveRoleId && !failoverCtx.overrideBinding
                ? { binding: persistedExecutedBinding }
                : {}),
            })
        : this.store.updateSessionTask(task.id, {
            status: 'in_progress',
            attempts: priorAttempts + 1,
            error: null,
            permissionDenials: null,
            startedAt: new Date(startedAtMs).toISOString(),
            finishedAt: null,
            ...(!task.roleId && effectiveRoleId ? { roleId: effectiveRoleId } : {}),
            ...(effectiveRoleId && !failoverCtx.overrideBinding
              ? { binding: persistedExecutedBinding }
              : {}),
          });
      if (
        currentPreClaimed &&
        preClaimedBindingMatches &&
        effectiveRoleId &&
        !failoverCtx.overrideBinding &&
        (!started.binding ||
          bindingFingerprint(started.binding) !== bindingFingerprint(persistedExecutedBinding))
      ) {
        started = this.store.updateSessionTask(started.id, {
          binding: persistedExecutedBinding,
        });
      }

      const activeCandidateIdentity = this.getBindingIdentity(resolved.binding, domain);
      const prevCandidateAttempt = this.taskCandidateAttemptsByTaskId.get(started.id);
      const prevBudgetAttempts =
        failoverCtx.candidates.length <= 1 || failoverCtx.overrideBinding
          ? priorAttempts
          : prevCandidateAttempt
            ? prevCandidateAttempt.bindingIdentity === activeCandidateIdentity
              ? prevCandidateAttempt.attempts
              : 0
            : this.getTaskRetryBudgetForSession(
                session,
                { ...currentTask, attempts: priorAttempts },
                domain,
                maxAttempts,
              ).candidateAttempts;
      const nextCandidateAttempts = prevBudgetAttempts + 1;
      this.taskCandidateAttemptsByTaskId.set(started.id, {
        candidateIndex: failoverCtx.activeCandidateIndex,
        bindingIdentity: activeCandidateIdentity,
        attempts: nextCandidateAttempts,
      });

      const isCurrentAttemptOwner = (): boolean => {
        const cur = this.store.getSessionTaskById(started.id);
        if (!cur) return false;
        if (cur.attempts !== started.attempts) return false;
        if (cur.status !== 'in_progress' && cur.status !== 'waiting_approval') return false;
        if (!this.isWorkSessionLeaseValidForThisInstance(session.id)) return false;
        return true;
      };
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
        currentAllTasks,
        reusedFromKeys,
        effectiveRoleId,
        contextReuseDecision?.mode,
        contextReuseDecision?.basis,
      );
      let shouldFailoverContinue = false;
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
      this.cancelPendingApprovalForTask(started.id, reason ?? 'task_cancelled');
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

    const observedDeniedPermissions: Array<{
      readonly requestId?: string;
      readonly toolName?: string;
      readonly title?: string;
      readonly commandSummary?: string;
      readonly reason?: string;
    }> = [];
    const seenDeniedKeys = new Set<string>();
    const observedDeniedIndexByReqKey = new Map<string, number>();
    const askPromptDeniedReqKeys = new Set<string>();
    const getDenialReasonPriority = (reason?: string): number => {
      const trimmed = reason?.trim();
      if (!trimmed) return 0;
      const lower = trimmed.toLowerCase();
      if (
        lower.startsWith('user_denied') ||
        lower === 'approval_wait_timeout' ||
        lower === 'non_interactive_ask_denied' ||
        /denied\s+by\s+user|user\s+denied/iu.test(lower)
      ) {
        return 3;
      }
      return 2;
    };
    const recordDeniedPermission = (
      item: {
        readonly requestId?: string;
        readonly toolName?: string;
        readonly title?: string;
        readonly commandSummary?: string;
        readonly reason?: string;
      },
      source: 'ask_prompt' | 'resolved' = 'resolved',
    ): void => {
      const reqKey = item.requestId?.trim() ? `req:${item.requestId.trim()}` : undefined;
      const sigKey = `sig:${(item.toolName ?? '').toLowerCase()}|${(item.commandSummary ?? item.title ?? '').toLowerCase()}|${(item.reason ?? '').toLowerCase()}`;
      if (reqKey && observedDeniedIndexByReqKey.has(reqKey)) {
        const idx = observedDeniedIndexByReqKey.get(reqKey)!;
        const prev = observedDeniedPermissions[idx]!;
        const prevPriority = getDenialReasonPriority(prev.reason);
        const nextPriority = getDenialReasonPriority(item.reason);
        const prevIsAskProvisional = askPromptDeniedReqKeys.has(reqKey);
        const shouldReplaceReason =
          Boolean(item.reason?.trim()) &&
          (nextPriority > prevPriority ||
            (source === 'resolved' && prevIsAskProvisional && nextPriority >= prevPriority));
        const merged = {
          ...prev,
          ...(item.toolName ? { toolName: item.toolName } : {}),
          ...(item.title ? { title: item.title } : {}),
          ...(item.commandSummary ? { commandSummary: item.commandSummary } : {}),
          ...(shouldReplaceReason ? { reason: item.reason } : {}),
        };
        observedDeniedPermissions[idx] = merged;
        if (source === 'resolved') {
          askPromptDeniedReqKeys.delete(reqKey);
        }
        seenDeniedKeys.add(
          `sig:${(merged.toolName ?? '').toLowerCase()}|${(merged.commandSummary ?? merged.title ?? '').toLowerCase()}|${(merged.reason ?? '').toLowerCase()}`,
        );
        return;
      }
      if ((reqKey && seenDeniedKeys.has(reqKey)) || seenDeniedKeys.has(sigKey)) return;
      const nextIdx = observedDeniedPermissions.length;
      if (reqKey) {
        seenDeniedKeys.add(reqKey);
        observedDeniedIndexByReqKey.set(reqKey, nextIdx);
        if (source === 'ask_prompt') {
          askPromptDeniedReqKeys.add(reqKey);
        }
      }
      seenDeniedKeys.add(sigKey);
      observedDeniedPermissions.push(item);
    };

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
        observedDeniedIndexByReqKey.clear();
        askPromptDeniedReqKeys.clear();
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

      const isReviewerExecution =
        isReviewerRoleOrStep({ roleId: effectiveRoleId, stepId: started.stepId }) ||
        isReviewerRoleOrStep(started) ||
        started.acceptanceSpec?.kind === 'review' ||
        started.acceptanceSpec?.kind === 'design_review';
      const preReviewWorkspaceRoot =
        session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
      const preReviewSnapToken = isReviewerExecution
        ? (() => {
            const snapBefore = captureWorkspaceSnapshotSync({ cwd: preReviewWorkspaceRoot });
            return snapBefore.ok
              ? snapBefore.snapshotDigest
              : `proof_incomplete:${snapBefore.reasonCode}`;
          })()
        : undefined;

      const baseWorkerSystemPrompt = roleResolution?.roleSystemPrompt;
      const workerSystemPromptOverride =
        resolved.binding.permissionMode === 'readonly'
          ? baseWorkerSystemPrompt
            ? baseWorkerSystemPrompt.includes(READONLY_SHELL_GUIDELINE)
              ? baseWorkerSystemPrompt
              : `${READONLY_SHELL_GUIDELINE}\n\n${baseWorkerSystemPrompt}`
            : READONLY_SHELL_GUIDELINE
          : baseWorkerSystemPrompt;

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
              ...(workerSystemPromptOverride
                ? { systemPromptOverride: workerSystemPromptOverride }
                : {}),
            }
          : {
              ...(resolved.binding.reasoningEffort
                ? { reasoningEffort: resolved.binding.reasoningEffort }
                : options.reasoningEffort
                  ? { reasoningEffort: options.reasoningEffort }
                  : {}),
              ...(workerSystemPromptOverride
                ? { systemPromptOverride: workerSystemPromptOverride }
                : {}),
            }),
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
                options.onApprovalYield?.();
                try {
                  const decision = await effectiveOnAskPermission(req, kind, meta);
                  if (decision === 'deny') {
                    // Use canonical user_denied* reason instead of the UI prompt classification hint
                    // so direct-mock callers without permission.resolved still fail closed, while
                    // subsequent permission.resolved events can still refine this requestId in place.
                    const askDeniedReason = danger
                      ? `user_denied_dangerous:${danger.category}`
                      : 'user_denied';
                    recordDeniedPermission(
                      {
                        requestId: req.requestId,
                        toolName: req.toolName,
                        ...(req.title ? { title: req.title } : {}),
                        ...(commandSummary ? { commandSummary } : {}),
                        reason: askDeniedReason,
                      },
                      'ask_prompt',
                    );
                  }
                  return decision;
                } finally {
                  this.pendingApprovalsByTaskId.delete(started.id);
                  const liveAfter = this.activeTaskLiveByTaskId.get(started.id);
                  if (liveAfter) {
                    liveAfter.view.waitingApproval = false;
                    liveAfter.view.lastActivityAt = Date.now();
                  }
                  try {
                    await options.onApprovalResume?.();
                  } finally {
                    const cur = this.store.getSessionTaskById(started.id);
                    if (cur && cur.status === 'waiting_approval') {
                      this.store.updateSessionTask(started.id, { status: 'in_progress' });
                      this.emitTasksChanged('work_session', session.id);
                    }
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
          canRecover: (denied) =>
            isTaskReadOnlyForRecovery && isOnlyBenignReadOnlyShellDenials(denied),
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
            permissionDenials: null,
            finishedAt: null,
          });
          this.emitTasksChanged('work_session', session.id);
        }
        emitTaskCancelled('Task execution aborted by caller', { settled: true });
        throw new Error('Task execution aborted by caller');
      }

      if (emptyOrInterrupted) {
        const reason = recovered.failureReason ?? emptyOrInterrupted.reason;
        const emptyErr = new Error(reason);
        if (
          observedDeniedPermissions.length === 0 &&
          result.deniedPermissions &&
          result.deniedPermissions.length > 0
        ) {
          (
            emptyErr as { __permissionDenials?: readonly TaskPermissionDenial[] | null }
          ).__permissionDenials = normalizeTaskPermissionDenials(result.deniedPermissions) ?? null;
        }
        throw emptyErr;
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
                permissionDenials: null,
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
            for (const denied of contResult.deniedPermissions) {
              recordDeniedPermission({
                ...(denied.requestId ? { requestId: denied.requestId } : {}),
                ...(denied.toolName ? { toolName: denied.toolName } : {}),
                ...(denied.toolTitle ? { title: denied.toolTitle } : {}),
                ...(denied.commandSummary ? { commandSummary: denied.commandSummary } : {}),
                ...(denied.reason ? { reason: denied.reason } : {}),
              });
            }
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
      let verifiedStandardCheckResults: EvaluatedStandardCheckEvidence[] = [];
      let standardCheckResultRows: Array<{
        readonly resultKind: TaskAcceptanceResultKind;
        readonly checkId: string;
        readonly runRef: string;
        readonly specVersion: number;
        readonly workspaceSnapshot: string;
        readonly status: string;
        readonly errorKind?: string;
        readonly details: Readonly<Record<string, unknown>>;
      }> = [];

      let remotePushVerification:
        | { readonly status: 'synced' | 'not_synced' | 'unknown'; readonly detail?: string }
        | undefined;

      const evaluateCurrentOutcome = (): WorkerOutcomeDecision =>
        evaluateWorkerOutcome({
          taskKey: taskKeyOrId,
          taskTitle: started.title,
          taskObjective: started.objective,
          ...(started.acceptance ? { taskAcceptance: started.acceptance } : {}),
          ...(started.acceptanceSpec ? { acceptanceSpec: started.acceptanceSpec } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          ...(started.stepId ? { stepId: started.stepId } : {}),
          replyText: finalOutput,
          ...(finalStopReason ? { stopReason: finalStopReason } : {}),
          toolExecutions: observedToolExecutions as readonly WorkerToolExecutionRecord[],
          ...(verifiedStandardCheckResults.length > 0
            ? { verifiedStandardCheckResults }
            : {}),
          deniedPermissions: allDeniedPermissions,
          hasPendingApproval: checkPendingApproval(),
          prematureProgressContinuationAttempted: prematureContinuationAttempted,
          declaredArtifacts: extractArtifactsFromOutput(finalOutput),
          ...(remotePushVerification ? { remotePushVerification } : {}),
        });

      const resolvedTaskRootsBeforeChecks = this.resolveTaskWorkspaceRoots(session, started);
      let outcomeDecision = evaluateCurrentOutcome();

      // Reconcile ambiguous/truncated push outcomes via read-only git rev-parse / ls-remote.
      if (outcomeDecision.ambiguousPushOutcome && !options.signal?.aborted) {
        const fallbackCwd = session.worktree?.repoRoot ?? session.cwd;
        const verifiedRemote = await verifyRemoteRefSynced(
          resolvedTaskRootsBeforeChecks.primaryRoot,
          {
            ...(outcomeDecision.ambiguousPushOutcome.command
              ? { command: outcomeDecision.ambiguousPushOutcome.command }
              : {}),
            ...(fallbackCwd ? { fallbackCwd } : {}),
          },
        ).catch(() => ({ status: 'unknown' as const, detail: 'Remote sync check failed.' }));
        remotePushVerification = {
          status: verifiedRemote.status,
          detail: verifiedRemote.detail,
        };
        outcomeDecision = evaluateCurrentOutcome();
      }

      // P2 A4: When structured acceptanceSpec.checks exist and the worker finished without
      // fatal failure/waiting/premature progress, execute missing checks via StandardCheckExecutor
      // while the task is still `in_progress`, verifying pre/post workspace snapshot consistency.
      if (
        started.acceptanceSpec?.checks &&
        started.acceptanceSpec.checks.length > 0 &&
        (outcomeDecision.outcome === 'done' ||
          (outcomeDecision.outcome === 'blocked' &&
            outcomeDecision.errorCategory === 'missing_verification_evidence')) &&
        !options.signal?.aborted
      ) {
        const effectiveWorkspaceRoot = resolvedTaskRootsBeforeChecks.primaryRoot;
        const ranChecks = await this.executeAcceptanceSpecChecks({
          session,
          task: started,
          workspaceRoot: effectiveWorkspaceRoot,
          permissionMode: resolved.binding.permissionMode ?? effectivePermissionMode,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          ...(options.callbacks?.onAskPermission
            ? { onAskPermission: options.callbacks.onAskPermission }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        verifiedStandardCheckResults = [...ranChecks.evidence];
        standardCheckResultRows = [...ranChecks.resultRows];
        outcomeDecision = evaluateCurrentOutcome();
      }
      const isReviewerTask =
        isReviewerRoleOrStep({ roleId: effectiveRoleId, stepId: started.stepId }) ||
        isReviewerRoleOrStep(started);
      const hasAnyWriteToolExecuted = hasWriteToolExecution(
        observedToolExecutions as readonly WorkerToolExecutionRecord[],
      );
      const isReviewerPrematureProgress =
        isReviewerTask &&
        outcomeDecision.outcome === 'blocked' &&
        outcomeDecision.errorCategory === 'premature_progress' &&
        !prematureContinuationAttempted &&
        !hasAnyWriteToolExecuted &&
        !options.signal?.aborted &&
        started.attempts <= maxAttempts &&
        (allDeniedPermissions.length === 0 ||
          isOnlyBenignReadOnlyShellDenials(allDeniedPermissions));
      const shouldRunReadOnlyProgressContinuation =
        isReviewerPrematureProgress ||
        (outcomeDecision.outcome === 'blocked' &&
          outcomeDecision.eligibleForReadOnlyContinuation === true &&
          !options.signal?.aborted &&
          started.attempts <= maxAttempts &&
          (!effectiveRoleId || PREMATURE_PROGRESS_GUARD_ROLES.has(effectiveRoleId)));

      if (shouldRunReadOnlyProgressContinuation) {
        prematureContinuationAttempted = true;
        const progressContinuationPrompt = isReviewerPrematureProgress
          ? [
              'Your previous response stopped with intermediate progress instead of the required final structured review result.',
              'Do NOT repeat exploration or narrate further steps. Emit your final review result directly now:',
              '- Include `## Summary` and `## Artifacts`.',
              '- End with a fenced `orc-review-result` JSON block matching this exact schema:',
              '```orc-review-result',
              '{"verdict":"PASS|FAIL|WARN","summary":"...","findings":[{"id":"F-1","severity":"P0|P1|P2","summary":"...","targetKeys":["TASK_KEY"]}],"verifiesFindingIds":[]}',
              '```',
            ].join('\n')
          : [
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
                permissionDenials: null,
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
            for (const denied of contResult.deniedPermissions) {
              recordDeniedPermission({
                ...(denied.requestId ? { requestId: denied.requestId } : {}),
                ...(denied.toolName ? { toolName: denied.toolName } : {}),
                ...(denied.toolTitle ? { title: denied.toolTitle } : {}),
                ...(denied.commandSummary ? { commandSummary: denied.commandSummary } : {}),
                ...(denied.reason ? { reason: denied.reason } : {}),
              });
            }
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
        if (isReviewerPrematureProgress) {
          const hasParsedStructuredReview =
            outcomeDecision.reviewVerdict !== undefined ||
            (outcomeDecision.structuredFindings?.length ?? 0) > 0 ||
            (outcomeDecision.verifiesFindingIds?.length ?? 0) > 0;
          if (outcomeDecision.outcome === 'done' && !hasParsedStructuredReview) {
            outcomeDecision = {
              outcome: 'blocked',
              errorCategory: 'premature_progress',
              reason: `[premature_progress] Reviewer task '${taskKeyOrId}' continuation did not produce a valid structured orc-review-result JSON block (verdict/findings missing). Task marked blocked; inspect via task_get_output before continuing.`,
              missingItems: ['terminal_review_verdict'],
              hasExternalSideEffect: false,
              eligibleForReadOnlyContinuation: false,
            };
          }
          const recovered = outcomeDecision.outcome === 'done' && hasParsedStructuredReview;
          const recoveryDomainSlug = this.store.getDomainById(session.domainId)?.slug;
          this.issueLog?.recordRuntimeError({
            level: 'warn',
            source: 'session_task',
            code: 'REVIEWER_PREMATURE_PROGRESS_RECOVERY',
            message: recovered
              ? `Reviewer task '${taskKeyOrId}' recovered from premature_progress via 1 automatic continuation turn (${outcomeDecision.reviewVerdict ?? 'structured_findings'}).`
              : `Reviewer task '${taskKeyOrId}' remained ${outcomeDecision.outcome} (${outcomeDecision.errorCategory ?? 'premature_progress'}) after 1 automatic continuation turn.`,
            ...(recoveryDomainSlug ? { domainSlug: recoveryDomainSlug } : {}),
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
              continuationTurns: 1,
              recovered,
              hasParsedStructuredReview,
              finalOutcome: outcomeDecision.outcome,
              ...(outcomeDecision.reviewVerdict
                ? { reviewVerdict: outcomeDecision.reviewVerdict }
                : {}),
              ...(outcomeDecision.errorCategory
                ? { errorCategory: outcomeDecision.errorCategory }
                : {}),
            },
          });
          if (recovered) {
            allWarnings.push(
              `[recovery:reviewer_premature_progress] Reviewer task '${taskKeyOrId}' recovered via 1 automatic continuation turn (${outcomeDecision.reviewVerdict ?? 'structured_findings'}).`,
            );
          }
        }
        if (
          outcomeDecision.outcome === 'blocked' &&
          outcomeDecision.errorCategory === 'premature_progress'
        ) {
          prematureProgressWarning =
            `Worker output still appears to be an intermediate progress message after 1 read-only continuation (premature_progress). Task marked blocked; inspect via task_get_output or verify artifacts before continuing.`;
          allWarnings.push(prematureProgressWarning);
        }
      }

      const effectiveWorkspaceRootForSnap = resolvedTaskRootsBeforeChecks.primaryRoot;
      const terminalSnap = captureWorkspaceSnapshotSync({ cwd: effectiveWorkspaceRootForSnap });
      const terminalSnapToken = terminalSnap.ok
        ? terminalSnap.snapshotDigest
        : `proof_incomplete:${terminalSnap.reasonCode}`;
      const latestRunForTask = this.store.listRunsBySessionTaskId(started.id, 1)[0];
      const terminalRunRef =
        latestRunForTask?.id ?? `run_task_${started.id}_a${started.attempts}`;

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
        const failReason =
          outcomeDecision.reason ??
          `[${outcomeDecision.errorCategory ?? 'provider_error_envelope'}] Task '${taskKeyOrId}' failed outcome validation.`;
        const failPayload = this.buildTerminalPersistencePayload({
          task: started,
          decision: outcomeDecision,
          runRef: terminalRunRef,
          workspaceSnapshot: terminalSnapToken,
          ...(terminalSnap.ok ? { workspaceContentDigest: terminalSnap.contentDigest } : {}),
          standardCheckRows: standardCheckResultRows,
        });
        const failErr = new WorkerOutcomeFailureError({
          message: failReason,
          errorCategory: outcomeDecision.errorCategory ?? 'provider_error_envelope',
          taskKey: taskKeyOrId,
          hasExternalSideEffect: outcomeDecision.hasExternalSideEffect,
          ...(outcomeDecision.sideEffectReason
            ? { sideEffectReason: outcomeDecision.sideEffectReason }
            : {}),
        });
        (failErr as { __p2PersistencePayload?: typeof failPayload }).__p2PersistencePayload =
          failPayload;
        (
          failErr as { __permissionDenials?: readonly TaskPermissionDenial[] | null }
        ).__permissionDenials = normalizeTaskPermissionDenials(allDeniedPermissions) ?? null;
        throw failErr;
      }

      let summary = extractSummaryFromOutput(finalOutput);
      const artifacts = await enrichArtifactsWithWorktreeCommonRoots(
        extractArtifactsFromOutput(finalOutput),
        resolvedTaskRootsBeforeChecks.primaryRoot,
        session.worktree?.repoRoot ?? session.cwd,
      );
      const preflightTaskRoots = this.resolveTaskWorkspaceRoots(session, started, artifacts);
      const checkFilesystem = !(
        effectiveRoleId && STRICT_READONLY_PREFLIGHT_ROLES.has(effectiveRoleId)
      );
      const preflight = runDeliveryPreflightCheck({
        cwd: preflightTaskRoots.primaryRoot,
        ...(preflightTaskRoots.fallbackRoots.length > 0
          ? { fallbackCwds: preflightTaskRoots.fallbackRoots }
          : {}),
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

      if (!isCurrentAttemptOwner()) {
        // Late callback or lost lease: never overwrite a newer retry attempt or foreign owner's state
        this.finalizeTaskLiveView(started.id, 'cancelled');
        const currentRow = this.store.getSessionTaskById(started.id) ?? started;
        return {
          task: currentRow,
          warnings: allWarnings,
          rawOutput: finalOutput,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
          agentRef: resolved.agentRef,
          bindingLabel,
          ...(contextReuseDecision ? { contextReuseDecision } : {}),
        };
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
        const blockedPayload = this.buildTerminalPersistencePayload({
          task: started,
          decision: outcomeDecision,
          runRef: terminalRunRef,
          workspaceSnapshot: terminalSnapToken,
          ...(terminalSnap.ok ? { workspaceContentDigest: terminalSnap.contentDigest } : {}),
          standardCheckRows: standardCheckResultRows,
        });
        const normalizedBlockedDenials = normalizeTaskPermissionDenials(allDeniedPermissions);
        const blockedTask = this.store.commitTaskAttemptTerminalInTx({
          workSessionId: session.id,
          taskId: started.id,
          expectedAttempt: started.attempts,
          nextStatus: 'blocked',
          summary: summary || clipHeadTail(finalOutput, 240),
          artifacts,
          error: blockReason,
          permissionDenials: normalizedBlockedDenials ?? null,
          finishedAt: new Date().toISOString(),
          acceptanceResults: blockedPayload.acceptanceResults,
          reviewFindings: blockedPayload.reviewFindings,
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
        this.surfaceAsyncReviewFailureIfUnattended({
          session,
          task: blockedTask,
          decision: outcomeDecision,
          insertedFindings: blockedPayload.reviewFindings,
          ...(effectiveRoleId ? { effectiveRoleId } : {}),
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
      if (outcomeDecision.advisoryWarnings && outcomeDecision.advisoryWarnings.length > 0) {
        for (const w of outcomeDecision.advisoryWarnings) {
          if (w && !allWarnings.includes(w)) {
            allWarnings.push(w);
          }
        }
      }
      this.consecutiveFailuresBySession.set(session.id, 0);
      this.taskFailureEvidenceByTaskId.delete(started.id);
      this.taskOutcomeByTaskId.set(started.id, outcomeDecision);

      const donePayload = this.buildTerminalPersistencePayload({
        task: started,
        decision: outcomeDecision,
        runRef: terminalRunRef,
        workspaceSnapshot: terminalSnapToken,
        ...(terminalSnap.ok ? { workspaceContentDigest: terminalSnap.contentDigest } : {}),
        standardCheckRows: standardCheckResultRows,
      });
      const normalizedDoneDenials = normalizeTaskPermissionDenials(allDeniedPermissions);
      const completed = this.store.commitTaskAttemptTerminalInTx({
        workSessionId: session.id,
        taskId: started.id,
        expectedAttempt: started.attempts,
        nextStatus: 'done',
        summary,
        artifacts,
        permissionDenials: normalizedDoneDenials ?? null,
        finishedAt: new Date().toISOString(),
        acceptanceResults: donePayload.acceptanceResults,
        reviewFindings: donePayload.reviewFindings,
      });
      this.syncReviewFindingsAfterTaskDone({
        session,
        completedTask: completed,
        decision: outcomeDecision,
        runRef: terminalRunRef,
        workspaceSnapshot: terminalSnapToken,
        rawOutput: finalOutput,
        ...(preReviewSnapToken ? { preReviewSnapToken } : {}),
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
        ...(outcomeDecision.reviewVerdict ? { reviewVerdict: outcomeDecision.reviewVerdict } : {}),
      });
      this.surfaceAsyncReviewFailureIfUnattended({
        session,
        task: completed,
        decision: outcomeDecision,
        insertedFindings: donePayload.reviewFindings,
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
        if (isCurrentAttemptOwner()) {
          this.store.updateSessionTask(started.id, {
            status: 'pending',
            attempts: priorAttempts,
            error: null,
            permissionDenials: null,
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
      const isOwnerForFailure = isCurrentAttemptOwner();
      if (!isOwnerForFailure) {
        this.finalizeTaskLiveView(started.id, 'error', { errorMessage: message });
        throw err;
      }

      const immediateFailoverReason =
        err instanceof PartialRerunSideEffectBlockedError ||
        (err instanceof WorkerOutcomeFailureError &&
          err.errorCategory !== 'provider_error_envelope')
          ? undefined
          : classifyRoleFailoverError(err);

      const failoverCandidates =
        effectiveRoleId && this.roles && !failoverCtx.overrideBinding
          ? this.roles.getRoleCandidateBindings(effectiveRoleId, domain)
          : [];
      const currentCandidateIdx =
        failoverCandidates.length > 0
          ? findCandidateIndexByIdentity(
              failoverCandidates,
              activeCandidateIdentity,
              (c) => this.getBindingIdentity(c, domain),
              failoverCtx.activeCandidateIndex,
            )
          : 0;
      const hasNextFailoverCandidate =
        failoverCandidates.length > 1 &&
        currentCandidateIdx >= 0 &&
        currentCandidateIdx + 1 < failoverCandidates.length;

      const failoverTriggerReason: RoleFailoverReason | undefined = hasNextFailoverCandidate
        ? immediateFailoverReason ??
          (nextCandidateAttempts >= maxAttempts ? 'retry_exhausted' : undefined)
        : undefined;

      if (
        failoverTriggerReason &&
        effectiveRoleId &&
        !(err instanceof PartialRerunSideEffectBlockedError) &&
        failoverLoopCount < MAX_FAILOVER_LOOPS
      ) {
        const switched = this.advanceRoleFailoverState(
          session.id,
          effectiveRoleId,
          currentCandidateIdx,
          failoverCandidates,
          failoverTriggerReason,
          message,
          started.key,
          nextCandidateAttempts,
          domain,
        );
        this.consecutiveFailuresBySession.set(session.id, 0);
        this.taskFailureEvidenceByTaskId.delete(started.id);
        this.taskOutcomeByTaskId.delete(started.id);
        currentPreClaimed = undefined;
        shouldFailoverContinue = true;
        this.issueLog?.recordRuntimeError({
          level: 'warn',
          source: 'session_task',
          code: 'ROLE_FAILOVER_SWITCHED',
          message: `Role @${effectiveRoleId} failed over (${failoverTriggerReason}): ${formatBinding(switched.fromBinding)} -> ${formatBinding(switched.toBinding)}`,
          ...(taskDomainSlugOnError ? { domainSlug: taskDomainSlugOnError } : {}),
          workSessionId: session.id,
          workSessionCode: session.code,
          ...(started.key ? { taskKey: started.key } : {}),
          agentRef: formatBinding(switched.toBinding),
          metadata: {
            roleId: effectiveRoleId,
            reason: failoverTriggerReason,
            fromBinding: formatBinding(switched.fromBinding),
            toBinding: formatBinding(switched.toBinding),
            error: message,
            switchedNow: switched.switchedNow,
          },
        });
      } else {
        let failedTask = this.store.getSessionTaskById(started.id) ?? started;
        if (failedTask.status !== 'failed') {
          const attachedPayload = (
            err as {
              readonly __p2PersistencePayload?: ReturnType<
                SessionTaskService['buildTerminalPersistencePayload']
              >;
            }
          )?.__p2PersistencePayload;
          const attachedDenials = (
            err as {
              readonly __permissionDenials?: readonly TaskPermissionDenial[] | null;
            }
          )?.__permissionDenials;
          const resolvedFailDenials =
            attachedDenials !== undefined
              ? attachedDenials
              : (normalizeTaskPermissionDenials(observedDeniedPermissions) ?? null);
          const failSnap = captureWorkspaceSnapshotSync({ cwd: effectiveWorkspaceRoot });
          const failSnapToken = failSnap.ok
            ? failSnap.snapshotDigest
            : `proof_incomplete:${failSnap.reasonCode}`;
          const latestFailRun = this.store.listRunsBySessionTaskId(started.id, 1)[0];
          const fallbackResults = [
            {
              resultKind: 'worker_outcome' as const,
              checkId: '',
              runRef: latestFailRun?.id ?? `run_task_${started.id}_a${started.attempts}`,
              specVersion: started.acceptanceSpec?.specVersion ?? 1,
              workspaceSnapshot: failSnapToken,
              status: 'failed',
              ...(err instanceof WorkerOutcomeFailureError
                ? { errorKind: err.errorCategory }
                : { errorKind: 'runtime_error' }),
              details: {
                ...(failSnap.ok ? { contentDigest: failSnap.contentDigest } : {}),
                ...(err instanceof WorkerOutcomeFailureError
                  ? {
                      errorCategory: err.errorCategory,
                      hasExternalSideEffect: err.hasExternalSideEffect,
                      ...(err.sideEffectReason ? { sideEffectReason: err.sideEffectReason } : {}),
                    }
                  : { hasExternalSideEffect: enrichedFailure.hasExternalSideEffect }),
                reason: message,
              },
            },
          ];
          failedTask = this.store.commitTaskAttemptTerminalInTx({
            workSessionId: session.id,
            taskId: started.id,
            expectedAttempt: started.attempts,
            nextStatus: 'failed',
            error: message,
            permissionDenials: resolvedFailDenials,
            finishedAt: new Date().toISOString(),
            acceptanceResults: attachedPayload?.acceptanceResults ?? fallbackResults,
            reviewFindings: attachedPayload?.reviewFindings ?? [],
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
        const exhaustedAllCandidatesNow =
          !hasNextFailoverCandidate &&
          (nextCandidateAttempts >= maxAttempts ||
            nextStreak >= maxAttempts ||
            (failoverCandidates.length > 1 && immediateFailoverReason !== undefined));
        if (options.enforceRetryLimit && exhaustedAllCandidatesNow) {
          const postBudget = this.getTaskRetryBudgetForSession(
            session,
            failedTask,
            domain,
            maxAttempts,
          );
          const attemptedLabels = this.collectAttemptedBindingLabels(
            session,
            effectiveRoleId,
            bindingLabel,
          );
          const paused = this.pauseSessionOnRetryExhausted(session, {
            ...(failedTask.key ? { taskKey: failedTask.key } : {}),
            taskTitle: failedTask.title,
            ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
            bindingLabel,
            ...(attemptedLabels.length > 0 ? { attemptedBindings: attemptedLabels } : {}),
            attempts: Math.max(failedTask.attempts, nextStreak),
            maxAttempts: postBudget.maxAttempts,
            error: message,
          });
          throw new TaskRetryExhaustedError({
            sessionCode: session.code,
            ...(failedTask.key ? { taskKey: failedTask.key } : {}),
            ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
            bindingLabel,
            ...(paused.attemptedBindings.length > 0
              ? { attemptedBindings: paused.attemptedBindings }
              : {}),
            attempts: failedTask.attempts,
            maxAttempts: postBudget.maxAttempts,
            sessionPaused: true,
            pauseReason: paused.pauseReason,
            lastError: message,
          });
        }
        throw err;
      }
    } finally {
      if (shouldFailoverContinue) {
        this.activeTaskLiveByTaskId.delete(started.id);
      } else if (this.activeTaskLiveByTaskId.has(started.id)) {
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
        const taskDone = !shouldFailoverContinue && latestTask?.status === 'done';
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
          !shouldFailoverContinue &&
          (options.retainWorkerSession === true ||
            (options.retainWorkerSession !== false &&
              taskDone &&
              executedCount < MAX_STICKY_WORKER_TASKS &&
              (hasExplicitReuseTarget || (autoStickyActive && !overAutoReuseBudget))));
        if (!keepWarmForSticky) {
          await Promise.resolve(this.bridge.closeSession(started.workerSessionId)).catch(() => {});
        }
      }
    }
      if (!shouldFailoverContinue) {
        break;
      }
      failoverLoopCount += 1;
    }
    throw new Error(`Task '${found.key ?? found.id}' exited failover loop unexpectedly.`);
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
      const artifacts = await enrichArtifactsWithWorktreeCommonRoots(
        extractArtifactsFromOutput(res.reply.content),
        active.cwd,
        active.worktree?.repoRoot ?? active.cwd,
      );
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
      const runnable = this.getGovernanceRunnableTasks(session.id, nonProposalKeyed);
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
      let outcomeDecision: WorkerOutcomeDecision | undefined = this.getTaskOutcomeDecision(fresh.id);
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
      }
      const liveWsForBudget = this.store.getWorkSessionById(session.id) ?? session;
      const budgetDomain = this.store.getDomainById(liveWsForBudget.domainId);
      const taskBudget = this.getTaskRetryBudgetForSession(
        liveWsForBudget,
        fresh,
        budgetDomain,
        MAX_TASK_ATTEMPTS,
      );
      let rejectedError: string | undefined;
      if (res.status === 'rejected' && !isAbortError(res.reason, options.signal)) {
        const keyOrId = fresh.key ?? fresh.id;
        failedKeys.push(keyOrId);
        rejectedError =
          res.reason instanceof Error
            ? res.reason.message.trim()
            : typeof res.reason === 'string'
              ? res.reason.trim()
              : res.reason !== undefined && res.reason !== null
                ? String(res.reason).trim()
                : undefined;
        if (res.reason instanceof TaskRetryExhaustedError) {
          exhausted = true;
          bindingLabel = res.reason.bindingLabel;
          retryBudgetExhaustedKeys.push(keyOrId);
          if (res.reason.sessionPaused) {
            sessionPaused = true;
            pauseReason = pauseReason ?? res.reason.pauseReason;
          }
        } else if (taskBudget.exhausted) {
          exhausted = true;
          retryBudgetExhaustedKeys.push(keyOrId);
        }
      }
      const effectiveError = fresh.error?.trim() || rejectedError || undefined;
      const remainingRetries = taskBudget.remainingRetries;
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
        maxAttempts: taskBudget.maxAttempts,
        remainingRetries,
        ...(exhausted ? { retryBudgetExhausted: true } : {}),
        ...(fresh.summary ? { summary: fresh.summary } : {}),
        ...(outputExcerpt ? { outputExcerpt } : {}),
        artifacts: sanitizeArtifacts(fresh.artifacts),
        ...(preflightWarnings ? { preflightWarnings } : {}),
        ...(prematureProgressWarning ? { prematureProgressWarning } : {}),
        ...(effectiveError ? { error: effectiveError } : {}),
        ...(outcomeDecision?.errorCategory ? { errorCategory: outcomeDecision.errorCategory } : {}),
        ...(fresh.permissionDenials && fresh.permissionDenials.length > 0
          ? { permissionDenials: fresh.permissionDenials }
          : {}),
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

          // 2. Recompute ready tasks strictly within the approved batch `targets` using unified DAG readiness
          const freshAll = this.store.listSessionTasks('work_session', session.id);
          const freshKeyed = freshAll.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
          const freshById = new Map(freshAll.map((t) => [t.id, t]));
          const readyIdSet = new Set(
            this.getGovernanceRunnableTasks(session.id, freshKeyed).map((t) => t.id),
          );

          while (activeComputeCount < concurrency && !shouldStopBackfill()) {
            const activeProfiles = Array.from(activeOwned.values()).map((x) => x.profile);
            let picked: { readonly task: SessionTask; readonly profile: TaskConcurrencyProfile } | undefined;

            for (const orig of targets) {
              if (startedIds.has(orig.id)) continue;
              const cur = freshById.get(orig.id);
              if (!cur || !readyIdSet.has(cur.id)) continue;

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
      : this.getGovernanceRunnableTasks(session.id, latestKeyed).map((t) => t.key!);
    const governanceBlocked = sessionPaused
      ? []
      : this.collectGovernanceBlockedTasks(session.id, latestKeyed);
    const blockedKeys = Array.from(
      new Set([
        ...latestKeyed
          .filter(
            (t) =>
              t.status === 'blocked' ||
              (t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed)),
          )
          .map((t) => t.key!),
        ...governanceBlocked.map((g) => g.key),
      ]),
    );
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
      const preClaimErrors = executed
        .filter((e) => e.status !== 'failed' && Boolean(e.error))
        .map((e) => `${e.key ?? e.id}: ${e.error}`);
      guidanceParts.push(
        `Failed task(s): ${failedKeys.join(', ')}${budgetSummary ? ` [${budgetSummary}]` : ''}.${preClaimErrors.length > 0 ? ` Rejection detail(s): ${preClaimErrors.join('; ')}.` : ''}${blockedKeys.length > 0 ? ` Blocked downstream: ${blockedKeys.join(', ')}.` : ''} Strictly keep each role's configured model — NEVER override with arbitrary providers/models. Diagnose the error and retry with task_retry (max ${MAX_TASK_RETRIES} retries total; exhausting retries will automatically pause the session), or use task_insert(taskKind="remediation") / task_replan / task_skip.`,
      );
    }
    if (!sessionPaused && governanceBlocked.length > 0) {
      const govDetail = governanceBlocked
        .map((g) => `${g.key} (${g.blockCode}: ${g.reason})`)
        .join('; ');
      guidanceParts.push(
        `Governance-blocked task(s): ${govDetail}. Resolve blocking review findings or complete pending verification/review tasks before dispatching these tasks.`,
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
      readonly mode: 'next_wave' | 'single' | 'batch' | 'all' | 'continuous';
      readonly taskRef?: string;
      readonly taskKeys?: readonly string[];
      readonly runId?: string;
      readonly expectedGraphVersion?: string;
      readonly concurrency?: number;
      readonly maxTasksBudget?: number;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly stickyWorker?: boolean;
      readonly dynamicBackfill?: boolean;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<TaskDispatchResult> {
    if (options.mode === 'continuous') {
      return this.dispatchContinuousWave(sessionRef, options);
    }

    const session = this.workSessions.getWorkSession(sessionRef);
    const activeContinuousRunId = this.dispatchManager.getActiveContinuousRunId(session.id);
    if (activeContinuousRunId) {
      throw new ContinuousDispatchError(
        'CONCURRENT_RUN_ACTIVE',
        `CONCURRENT_RUN_ACTIVE: WorkSession '${session.code}' has an active continuous dispatch (${activeContinuousRunId}). Expand it via mode="continuous" with runId or wait for it to finish.`,
        { activeRunId: activeContinuousRunId },
      );
    }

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
      const runnable = this.getGovernanceRunnableTasks(session.id, nonProposalKeyed).filter(
        (t) => !this.dispatchManager.isTaskRunning(t.id),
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
    const nextRunnableKeys = this.getGovernanceRunnableTasks(session.id, nonProposalKeyed)
      .filter(
        (t) => !this.dispatchManager.isTaskRunning(t.id) && !seenTargetIds.has(t.id),
      )
      .map((t) => t.key!);

    const dispatchResult = this.dispatchManager.startDispatch({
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
    if (dispatchResult.status === 'idle' && remainingCount > 0) {
      const governanceBlocked = this.collectGovernanceBlockedTasks(session.id, nonProposalKeyed);
      if (governanceBlocked.length > 0) {
        return {
          ...dispatchResult,
          blockedReasons: governanceBlocked.map((g) => ({
            key: g.key,
            reason: 'waiting_dependencies' as const,
            detail: `${g.blockCode}: ${g.reason}`,
          })),
          waitingReason: `Governance-blocked task(s): ${governanceBlocked
            .map((g) => `${g.key} (${g.blockCode}: ${g.reason})`)
            .join('; ')}`,
        };
      }
    }
    return dispatchResult;
  }

  private async dispatchContinuousWave(
    sessionRef: string,
    options: {
      readonly taskRef?: string;
      readonly taskKeys?: readonly string[];
      readonly runId?: string;
      readonly expectedGraphVersion?: string;
      readonly concurrency?: number;
      readonly maxTasksBudget?: number;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly stickyWorker?: boolean;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<TaskDispatchResult> {
    if (!this.isContinuousDagEnabled()) {
      throw new ContinuousDispatchError(
        'CONTINUOUS_DISABLED',
        'CONTINUOUS_DISABLED: Continuous DAG scheduling is disabled (ORC_EXP_CONTINUOUS_DAG=0). Use next_wave, batch, single, or all mode instead.',
      );
    }
    if (!this.isDynamicBackfillEnabled()) {
      throw new ContinuousDispatchError(
        'CONTINUOUS_DISABLED',
        'CONTINUOUS_DISABLED: Continuous DAG scheduling requires dynamic backfill (ORC_EXP_DYNAMIC_BACKFILL=0 disables continuous backfill).',
      );
    }
    if (options.taskRef && options.taskRef.trim()) {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        'INVALID_CONTINUOUS_ARGS: mode="continuous" cannot be combined with taskRef; pass explicit taskKeys instead.',
      );
    }

    const expectedGraphVersion = options.expectedGraphVersion?.trim();
    if (!expectedGraphVersion) {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        'INVALID_CONTINUOUS_ARGS: mode="continuous" requires expectedGraphVersion from task_list.',
      );
    }

    const rawTaskKeys = Array.from(
      new Set((options.taskKeys ?? []).map((k) => k.trim()).filter(Boolean)),
    );
    if (rawTaskKeys.length === 0) {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        'INVALID_CONTINUOUS_ARGS: mode="continuous" requires non-empty explicit taskKeys.',
      );
    }

    let concurrency = DEFAULT_CONTINUOUS_CONCURRENCY;
    if (options.concurrency !== undefined) {
      if (
        !Number.isInteger(options.concurrency) ||
        options.concurrency < MIN_CONTINUOUS_CONCURRENCY ||
        options.concurrency > MAX_CONTINUOUS_CONCURRENCY
      ) {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: mode="continuous" concurrency must be an integer between ${MIN_CONTINUOUS_CONCURRENCY} and ${MAX_CONTINUOUS_CONCURRENCY}.`,
        );
      }
      concurrency = options.concurrency;
    }

    const session = this.workSessions.getWorkSession(sessionRef);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    if (!this.isWorkSessionLeaseValidForThisInstance(session.id)) {
      throw new ContinuousDispatchError(
        'LEASE_LOST',
        `LEASE_LOST: WorkSession '${session.code}' lease is held by another active process.`,
      );
    }

    if (session.status === 'paused' || session.status === 'cancelled') {
      throw new ContinuousDispatchError(
        'INVALID_CONTINUOUS_ARGS',
        `INVALID_CONTINUOUS_ARGS: WorkSession '${session.code}' is ${session.status} and cannot start or expand continuous dispatch.`,
      );
    }

    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const currentGraphVersion = computeSessionTaskGraphVersion(allTasks);
    if (expectedGraphVersion !== currentGraphVersion) {
      throw new DynamicDagError(
        'GRAPH_STALE',
        `GRAPH_STALE: Task graph version mismatch (expected=${expectedGraphVersion}, current=${currentGraphVersion}). Re-read task_list before dispatching.`,
        { expectedGraphVersion, currentGraphVersion },
      );
    }

    const nonProposalKeyed = allTasks.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
    if (nonProposalKeyed.length > 0) {
      const check = validateSessionTaskDag(
        nonProposalKeyed.map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      );
      if (!check.valid) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Invalid task DAG: ${check.errors.join('; ')}`,
        );
      }
    }

    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options.permissionMode,
    );

    const resolvedTargets: SessionTask[] = [];
    const seenIds = new Set<string>();
    for (const ref of rawTaskKeys) {
      const found = this.resolveTaskInSnapshot(allTasks, session.id, ref);
      if (!found) {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Task '${ref}' not found in session '${session.code}'.`,
        );
      }
      if (isPendingWorkerProposal(found) || found.taskKind === 'proposal') {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Task '${ref}' is an unadopted proposal. Call task_adopt_proposal first.`,
        );
      }
      if (!found.key) {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Lightweight unkeyed task '${ref}' cannot enter continuous worker scheduling.`,
        );
      }
      if (found.status === 'cancelled' || found.status === 'skipped') {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Cannot approve ${found.status} task '${found.key}'.`,
        );
      }
      if (seenIds.has(found.id)) continue;
      seenIds.add(found.id);
      this.assertTaskPermissionForContinuous(session, found, effectivePermissionMode);
      resolvedTargets.push(found);
    }

    const approvals = resolvedTargets.map((t) => buildContinuousTaskApprovalSnapshot(t, allTasks));

    // Expansion path: attach approvals to an already-active continuous runId in the same WorkSession
    const requestedRunId = options.runId?.trim();
    if (requestedRunId) {
      const meta = this.dispatchManager.getDispatchMeta(requestedRunId);
      if (!meta) {
        throw new ContinuousDispatchError(
          'RUN_CLOSED',
          `RUN_CLOSED: Continuous dispatch run '${requestedRunId}' is not active or has already ended.`,
          { runId: requestedRunId, currentGraphVersion },
        );
      }
      if (meta.workSessionId !== session.id) {
        throw new ContinuousDispatchError(
          'CROSS_SESSION_RUN',
          `CROSS_SESSION_RUN: Dispatch run '${requestedRunId}' does not belong to WorkSession '${session.code}'.`,
          { runId: requestedRunId, currentGraphVersion },
        );
      }
      if (
        meta.mode !== 'continuous' ||
        meta.status !== 'running' ||
        meta.stopDispatchingReason !== undefined
      ) {
        const reason = meta.stopReason ?? meta.stopDispatchingReason;
        throw new ContinuousDispatchError(
          'RUN_CLOSED',
          `RUN_CLOSED: Dispatch run '${requestedRunId}' has already ended or stopped accepting new work${reason ? ` (stopReason=${reason})` : ''}.`,
          { runId: requestedRunId, currentGraphVersion },
        );
      }
      if (
        options.concurrency !== undefined &&
        meta.concurrency !== undefined &&
        options.concurrency > meta.concurrency
      ) {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Cannot raise concurrency from ${meta.concurrency} to ${options.concurrency} on an active continuous run.`,
          { runId: requestedRunId, currentGraphVersion },
        );
      }
      if (
        options.permissionMode !== undefined &&
        meta.permissionMode !== undefined &&
        this.permissionStrictnessRank(options.permissionMode) >
          this.permissionStrictnessRank(meta.permissionMode as PermissionMode)
      ) {
        throw new ContinuousDispatchError(
          'INVALID_CONTINUOUS_ARGS',
          `INVALID_CONTINUOUS_ARGS: Cannot loosen permissionMode from '${meta.permissionMode}' to '${options.permissionMode}' on an active continuous run.`,
          { runId: requestedRunId, currentGraphVersion },
        );
      }
      return this.dispatchManager.authorizeContinuousRun(
        session.id,
        session.code,
        requestedRunId,
        approvals,
        currentGraphVersion,
      );
    }

    // New continuous run path: forbid concurrent active single tasks / dispatches on this session
    const activeRunIds = this.dispatchManager.getRunningDispatchIds(session.id);
    if (activeRunIds.length > 0) {
      throw new ContinuousDispatchError(
        'CONCURRENT_RUN_ACTIVE',
        `CONCURRENT_RUN_ACTIVE: WorkSession '${session.code}' already has an active dispatch (${activeRunIds[0]}).`,
        { activeRunId: activeRunIds[0]!, currentGraphVersion },
      );
    }
    const activeWorkerTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
    if (activeWorkerTaskIds.size > 0) {
      throw new ContinuousDispatchError(
        'CONCURRENT_RUN_ACTIVE',
        `CONCURRENT_RUN_ACTIVE: WorkSession '${session.code}' already has active task execution(s) in flight.`,
        { currentGraphVersion },
      );
    }

    const effectiveStickyWorker = options.stickyWorker ?? true;

    return this.dispatchManager.startContinuousDispatch({
      workSessionId: session.id,
      sessionCode: session.code,
      concurrency,
      permissionMode: effectivePermissionMode,
      ...(options.maxTasksBudget !== undefined ? { maxTasksBudget: options.maxTasksBudget } : {}),
      initialGraphVersion: currentGraphVersion,
      initialApprovals: approvals,
      inspectState: () => {
        const liveWs = this.store.getWorkSessionById(session.id);
        const freshTasks = this.store.listSessionTasks('work_session', session.id);
        const freshFindings = this.store.listReviewFindings(session.id);
        const leaseValid = this.isWorkSessionLeaseValidForThisInstance(session.id);
        const status = liveWs?.status ?? 'cancelled';
        const pauseReason =
          status === 'paused' ? this.getLatestPauseReason(session.id) : undefined;
        return {
          sessionStatus: status,
          leaseValid,
          allTasks: freshTasks,
          graphVersion: computeSessionTaskGraphVersion(freshTasks),
          ...(pauseReason ? { pauseReason } : {}),
          isTaskGovernanceRunnable: (candidate, all) => {
            const gov = evaluateTaskDispatchGovernance({
              task: candidate,
              allTasks: all,
              findings: freshFindings,
            });
            return {
              runnable: gov.runnable,
              ...(gov.reason ? { reason: gov.reason } : {}),
            };
          },
        };
      },
      classifyTask: (task) => classifyTaskForDynamicBackfill(task),
      hasConflict: (candidate, activeProfiles) =>
        hasConcurrencyConflictWithActive(candidate, activeProfiles),
      claimTaskInStore: (task, approval, expectedGv, _runId): ContinuousClaimTaskResult => {
        return this.runGraphWriteTransaction<ContinuousClaimTaskResult>(() => {
          if (!this.isWorkSessionLeaseValidForThisInstance(session.id)) {
            return { claimed: false, reason: 'lease_lost' };
          }
          const liveWs = this.store.getWorkSessionById(session.id);
          if (!liveWs || liveWs.status === 'paused' || liveWs.status === 'cancelled') {
            const reason = liveWs ? this.getLatestPauseReason(liveWs.id) : undefined;
            return {
              claimed: false,
              reason: 'session_paused',
              ...(reason ? { detail: reason } : {}),
            };
          }
          const freshAll = this.store.listSessionTasks('work_session', session.id);
          const freshGv = computeSessionTaskGraphVersion(freshAll);
          if (expectedGv && freshGv !== expectedGv) {
            return { claimed: false, reason: 'snapshot_stale' };
          }
          const freshTask = freshAll.find((t) => t.id === task.id);
          if (!freshTask || freshTask.status !== 'pending') {
            return { claimed: false, reason: 'already_started' };
          }
          if (!isApprovalSnapshotStillValid(approval, freshTask, freshAll)) {
            return { claimed: false, reason: 'snapshot_stale' };
          }
          const freshKeyed = freshAll.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
          if (
            !isSessionTaskReady(freshTask, freshKeyed) ||
            isSessionTaskBlockedByFailure(freshTask, freshKeyed)
          ) {
            return { claimed: false, reason: 'not_ready' };
          }
          const claimGov = evaluateTaskDispatchGovernance({
            task: freshTask,
            allTasks: freshAll,
            findings: this.store.listReviewFindings(session.id),
          });
          if (!claimGov.runnable) {
            return {
              claimed: false,
              reason: 'not_ready',
              ...(claimGov.reason ? { detail: claimGov.reason } : {}),
            };
          }

          // Re-verify tighten-only permission policy against live WorkSession before claiming
          const liveResolvedPerm = this.workSessions.resolvePermissionMode(
            liveWs.id,
            effectivePermissionMode,
          );
          const tightenedPerm: PermissionMode =
            this.permissionStrictnessRank(liveResolvedPerm) <=
            this.permissionStrictnessRank(effectivePermissionMode)
              ? liveResolvedPerm
              : effectivePermissionMode;
          try {
            this.assertTaskPermissionForContinuous(liveWs, freshTask, tightenedPerm);
          } catch (err) {
            return {
              claimed: false,
              reason: 'permission_denied',
              detail: err instanceof Error ? err.message : String(err),
            };
          }

          const effectiveRoleId: SpecialistRoleId | undefined =
            freshTask.roleId ??
            (!freshTask.binding
              ? inferDefaultSpecialistRole({
                  title: freshTask.title,
                  objective: freshTask.objective,
                  ...(freshTask.taskKind ? { taskKind: freshTask.taskKind } : {}),
                  ...(freshTask.stepId ? { stepId: freshTask.stepId } : {}),
                })
              : undefined);
          let claimFailoverCtx: ReturnType<SessionTaskService['resolveRoleFailoverContext']>;
          let roleResolution: ResolvedRoleExecution | undefined;
          if (effectiveRoleId && this.roles) {
            const resolvedWithFailover = this.resolveRoleExecutionWithFailover(
              liveWs,
              effectiveRoleId,
              domain,
              {
                callerPermissionMode: tightenedPerm,
                ...(options.reasoningEffort
                  ? { callerReasoningEffort: options.reasoningEffort }
                  : {}),
                ...(freshTask.binding ? { explicitTaskBinding: freshTask.binding } : {}),
                taskId: freshTask.id,
                ...(freshTask.key ? { taskKey: freshTask.key } : {}),
                taskAttempts: freshTask.attempts,
              },
            );
            claimFailoverCtx = resolvedWithFailover.failoverCtx;
            roleResolution = resolvedWithFailover.roleResolution;
          } else {
            claimFailoverCtx = this.resolveRoleFailoverContext(
              liveWs,
              effectiveRoleId,
              domain,
              freshTask.binding,
              { taskId: freshTask.id, taskAttempts: freshTask.attempts },
            );
            roleResolution = undefined;
          }
          const resolvedBinding =
            roleResolution ??
            this.agents.resolveBinding({
              domain,
              ...(freshTask.binding ? { subtaskBinding: freshTask.binding } : {}),
              permissionModeOverride: tightenedPerm,
            });

          const ensured = this.ensureWorkerSession(liveWs, freshTask, {
            ...(effectiveRoleId ? { effectiveRoleId } : {}),
            binding: resolvedBinding.binding,
            allTasks: freshAll,
            stickyWorker: effectiveStickyWorker,
          });
          const priorAttempts = ensured.task.attempts;
          const startedTask = this.store.updateSessionTask(ensured.task.id, {
            status: 'in_progress',
            attempts: priorAttempts + 1,
            error: null,
            permissionDenials: null,
            startedAt: new Date().toISOString(),
            finishedAt: null,
            ...(!ensured.task.roleId && effectiveRoleId ? { roleId: effectiveRoleId } : {}),
            ...(effectiveRoleId && !claimFailoverCtx.overrideBinding
              ? { binding: toPersistedTaskBinding(resolvedBinding.binding) }
              : {}),
          });

          return {
            claimed: true,
            task: startedTask,
            priorAttempts,
            attemptNumber: startedTask.attempts,
            reusedFromKeys: ensured.reusedFromKeys,
            ...(ensured.contextReuseDecision
              ? { contextReuseDecision: ensured.contextReuseDecision }
              : {}),
          };
        });
      },
      executeClaimedTask: async ({
        runId,
        task,
        priorAttempts,
        reusedFromKeys,
        contextReuseDecision,
        signal,
        onApprovalYield,
        onApprovalResume,
      }) => {
        const startedAtMs = Date.now();
        const taskKey = task.key ?? task.id;

        try {
          const val = await this.runTask(session.id, taskKey, {
            permissionMode: effectivePermissionMode,
            enforceRetryLimit: true,
            maxRetries: MAX_TASK_RETRIES,
            ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            stickyWorker: effectiveStickyWorker,
            signal,
            ...(options.callbacks ? { callbacks: options.callbacks } : {}),
            onApprovalYield,
            onApprovalResume,
            preClaimed: {
              startedTask: task,
              priorAttempts,
              reusedFromKeys,
              ...(contextReuseDecision
                ? { contextReuseDecision: contextReuseDecision as ContextReuseDecision }
                : {}),
              runId,
            },
          });

          const fresh = this.store.getSessionTaskById(task.id) ?? val.task;
          const durationMs =
            fresh.startedAt && fresh.finishedAt
              ? Math.max(0, Date.parse(fresh.finishedAt) - Date.parse(fresh.startedAt))
              : Math.max(0, Date.now() - startedAtMs);
          const rawOutput = val.rawOutput?.trim();
          const outputExcerpt =
            rawOutput && rawOutput.length > 0
              ? rawOutput.length <= 2400
                ? rawOutput
                : `${rawOutput.slice(0, 2397).trimEnd()}...`
              : undefined;
          const taskTokenUsage = this.store.getSessionTaskTokenUsage(fresh.id);
          const leaseLost = !this.isWorkSessionLeaseValidForThisInstance(session.id);
          const doneBudget = this.getTaskRetryBudgetForSession(
            this.store.getWorkSessionById(session.id) ?? session,
            fresh,
            domain,
            MAX_TASK_ATTEMPTS,
          );

          return {
            outcome: leaseLost ? 'cancelled' : 'done',
            ...(leaseLost ? { leaseLost: true } : {}),
            report: {
              id: fresh.id,
              ...(fresh.key ? { key: fresh.key } : {}),
              title: fresh.title,
              status: fresh.status,
              ...(fresh.stepId ? { stepId: fresh.stepId } : {}),
              ...(fresh.origin ? { origin: fresh.origin } : {}),
              ...(fresh.roleId ? { roleId: fresh.roleId } : {}),
              ...(val.effectiveRoleId ? { effectiveRoleId: val.effectiveRoleId } : {}),
              agentRef: val.agentRef,
              bindingLabel: val.bindingLabel,
              attempts: fresh.attempts,
              maxAttempts: doneBudget.maxAttempts,
              remainingRetries: doneBudget.remainingRetries,
              ...(fresh.summary ? { summary: fresh.summary } : {}),
              ...(outputExcerpt ? { outputExcerpt } : {}),
              artifacts: sanitizeArtifacts(fresh.artifacts),
              ...(val.preflightWarnings && val.preflightWarnings.length > 0
                ? { preflightWarnings: val.preflightWarnings }
                : {}),
              ...(val.prematureProgressWarning
                ? { prematureProgressWarning: val.prematureProgressWarning }
                : {}),
              durationMs,
              ...(taskTokenUsage.totalTokens > 0 ? { tokenUsage: taskTokenUsage } : {}),
            },
          };
        } catch (err) {
          const fresh = this.store.getSessionTaskById(task.id) ?? task;
          const durationMs = Math.max(0, Date.now() - startedAtMs);
          if (isAbortError(err, signal)) {
            return { outcome: 'cancelled' };
          }
          const exhausted = err instanceof TaskRetryExhaustedError;
          const sessionPaused =
            (exhausted && err.sessionPaused) ||
            this.store.getWorkSessionById(session.id)?.status === 'paused';
          const pauseReason = exhausted
            ? err.pauseReason
            : sessionPaused
              ? this.getLatestPauseReason(session.id)
              : undefined;
          const leaseLost = !this.isWorkSessionLeaseValidForThisInstance(session.id);
          const failBudget = this.getTaskRetryBudgetForSession(
            this.store.getWorkSessionById(session.id) ?? session,
            fresh,
            domain,
            MAX_TASK_ATTEMPTS,
          );

          return {
            outcome: 'failed',
            ...(sessionPaused ? { sessionPaused: true } : {}),
            ...(pauseReason ? { pauseReason } : {}),
            ...(leaseLost ? { leaseLost: true } : {}),
            report: {
              id: fresh.id,
              ...(fresh.key ? { key: fresh.key } : {}),
              title: fresh.title,
              status: fresh.status,
              ...(fresh.stepId ? { stepId: fresh.stepId } : {}),
              ...(fresh.origin ? { origin: fresh.origin } : {}),
              ...(fresh.roleId ? { roleId: fresh.roleId } : {}),
              attempts: fresh.attempts,
              maxAttempts: failBudget.maxAttempts,
              remainingRetries: failBudget.remainingRetries,
              ...(exhausted || failBudget.exhausted ? { retryBudgetExhausted: true } : {}),
              artifacts: sanitizeArtifacts(fresh.artifacts),
              error: fresh.error ?? (err instanceof Error ? err.message : String(err)),
              durationMs,
            },
          };
        }
      },
      buildWaveResult: ({ executed, failedKeys, stopReason, sessionPaused, pauseReason }) => {
        const latestAll = this.store.listSessionTasks('work_session', session.id);
        const latestKeyed = latestAll.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
        const blockedKeys = latestKeyed
          .filter((t) => t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed))
          .map((t) => t.key!);
        const nextRunnableKeys = sessionPaused
          ? []
          : this.getGovernanceRunnableTasks(session.id, latestKeyed).map((t) => t.key!);
        const remainingTasks: TaskWaveRemainingTaskSummary[] = latestKeyed
          .filter(
            (t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled',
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
                t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed),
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
        const allDone =
          latestKeyed.length > 0 && remainingTasks.length === 0 && pendingProposals.length === 0;
        return {
          mode: 'batch',
          executed: [...executed],
          failedKeys: [...failedKeys],
          blockedKeys,
          ...(sessionPaused ? { sessionPaused: true } : {}),
          ...(pauseReason ? { pauseReason } : {}),
          pendingProposals,
          nextRunnableKeys,
          remainingTasks,
          remainingCount: remainingTasks.length,
          allDone,
          adaptationGuidance: `Continuous dispatch settled (stopReason=${stopReason}).`,
          dynamicBackfillUsed: true,
        };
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
          : this.getGovernanceRunnableTasks(session.id, latestKeyed)
              .filter((t) => !this.dispatchManager.isTaskRunning(t.id))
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
      const outcomeMeta = taskRow ? this.getTaskOutcomeDecision(taskRow.id) : undefined;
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
      const permissionDenials = execItem?.permissionDenials ?? taskRow?.permissionDenials;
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
        ...(permissionDenials && permissionDenials.length > 0 ? { permissionDenials } : {}),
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
      ...(result.graphVersion ? { graphVersion: result.graphVersion } : {}),
      ...(result.approvedKeys ? { approvedKeys: result.approvedKeys } : {}),
      ...(result.awaitingAuthorizationKeys
        ? { awaitingAuthorizationKeys: result.awaitingAuthorizationKeys }
        : {}),
      ...(result.stopReason ? { stopReason: result.stopReason } : {}),
      ...(result.blockedReasons && result.blockedReasons.length > 0
        ? { blockedReasons: result.blockedReasons }
        : {}),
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
      const outcomeMeta = this.getTaskOutcomeDecision(task.id);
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
        const failBudget = this.getTaskRetryBudgetForSession(
          session,
          task,
          this.store.getDomainById(session.domainId),
          MAX_TASK_ATTEMPTS,
        );
        completedItems.push({
          key,
          status: 'failed',
          outputRef: `task_get_output({ taskRef: "${key}" })`,
          ...(error ? { error } : {}),
          ...(outcomeMeta?.errorCategory ? { errorCategory: outcomeMeta.errorCategory } : {}),
          ...(task.permissionDenials && task.permissionDenials.length > 0
            ? { permissionDenials: task.permissionDenials }
            : {}),
          ...(outcomeMeta?.hasExternalSideEffect ? { hasExternalSideEffect: true } : {}),
          attempts: task.attempts,
          remainingRetries: failBudget.remainingRetries,
        });
      } else if (
        task.status === 'blocked' ||
        (task.status === 'pending' && isSessionTaskBlockedByFailure(task, keyedTasks))
      ) {
        blockedKeys.push(key);
        if (task.status === 'blocked') {
          const error = task.error?.trim() ? clipHeadTail(task.error.trim(), 240) : undefined;
          const blockBudget = this.getTaskRetryBudgetForSession(
            session,
            task,
            this.store.getDomainById(session.domainId),
            MAX_TASK_ATTEMPTS,
          );
          completedItems.push({
            key,
            status: 'blocked',
            outputRef: `task_get_output({ taskRef: "${key}" })`,
            ...(error ? { error } : {}),
            ...(outcomeMeta?.errorCategory ? { errorCategory: outcomeMeta.errorCategory } : {}),
            ...(task.permissionDenials && task.permissionDenials.length > 0
              ? { permissionDenials: task.permissionDenials }
              : {}),
            ...(outcomeMeta?.hasExternalSideEffect ? { hasExternalSideEffect: true } : {}),
            attempts: task.attempts,
            remainingRetries: blockBudget.remainingRetries,
          });
        }
      } else if (task.status === 'done') {
        let reviewVerdict = outcomeMeta?.reviewVerdict;
        let rawBlockingFindings = outcomeMeta?.blockingFindings;
        if (!reviewVerdict && isReviewerRoleOrStep(task)) {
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
            ...(task.permissionDenials && task.permissionDenials.length > 0
              ? { permissionDenials: task.permissionDenials }
              : {}),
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
        : this.getGovernanceRunnableTasks(session.id, keyedTasks)
            .filter((t) => !activeManagerIds.has(t.id))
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
      graphVersion: computeSessionTaskGraphVersion(allTasks),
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
            readonly attemptedBindings?: readonly string[];
            readonly attempts: number;
            readonly maxAttempts?: number;
            readonly error: string;
          }
        | undefined;

      const executeTaskWithRetries = async (initialTask: SessionTask): Promise<void> => {
        const keyOrId = initialTask.key ?? initialTask.id;
        const domain = this.store.getDomainById(currentSession.domainId);
        const initRoleId = this.resolveEffectiveRoleForTask(initialTask);
        const initCandidates =
          initRoleId && this.roles && domain
            ? this.roles.getRoleCandidateBindings(initRoleId, domain)
            : [];
        const maxLoopIterations = Math.max(
          1,
          maxTaskAttempts * Math.max(1, initCandidates.length),
        );
        for (let iterIdx = 0; iterIdx < maxLoopIterations; iterIdx += 1) {
          if (options.signal?.aborted) {
            throw new Error('Task execution aborted by caller');
          }
          if (iterIdx > 0) {
            const liveWs = this.store.getWorkSessionById(currentSession.id) ?? currentSession;
            const cur = this.store.getSessionTaskById(initialTask.id);
            if (!cur) {
              throw new Error('Task not found during retry');
            }
            const curBudget = this.getTaskRetryBudgetForSession(
              liveWs,
              cur,
              domain,
              maxTaskAttempts,
            );
            if (curBudget.exhausted) {
              throw new Error(cur.error ?? 'Max retry attempts exhausted');
            }
            this.store.updateSessionTask(initialTask.id, {
              status: 'pending',
              error: null,
              permissionDenials: null,
              finishedAt: null,
            });
            this.emitTasksChanged('work_session', currentSession.id);
          }
          try {
            await this.runTask(currentSession.id, keyOrId, {
              permissionMode: effectivePermissionMode,
              maxRetries: maxTaskRetries,
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              ...(options.signal ? { signal: options.signal } : {}),
              callbacks: options,
            });
            return;
          } catch (err) {
            if (isAbortError(err, options.signal)) throw err;
            const liveWs = this.store.getWorkSessionById(currentSession.id) ?? currentSession;
            const latestTask = this.store.getSessionTaskById(initialTask.id) ?? initialTask;
            const latestEffectiveRoleId = this.resolveEffectiveRoleForTask(latestTask);
            const isLatestReadOnly = Boolean(
              (latestEffectiveRoleId && isReadOnlyRole(latestEffectiveRoleId)) ||
                latestTask.binding?.permissionMode === 'readonly',
            );
            const sideEffectBlocked =
              err instanceof PartialRerunSideEffectBlockedError ||
              this.detectTaskSideEffectReplayBlock(latestTask, {
                isReadOnly: isLatestReadOnly,
              }).blocked;
            const latestBudget = this.getTaskRetryBudgetForSession(
              liveWs,
              latestTask,
              domain,
              maxTaskAttempts,
            );
            const latestFailoverCandidates =
              latestEffectiveRoleId && this.roles && domain
                ? this.roles.getRoleCandidateBindings(latestEffectiveRoleId, domain)
                : [];
            const immediateUnrecoverableOnLastCandidate =
              latestFailoverCandidates.length > 1 &&
              !latestBudget.hasNextCandidate &&
              !(err instanceof PartialRerunSideEffectBlockedError) &&
              !(
                err instanceof WorkerOutcomeFailureError &&
                err.errorCategory !== 'provider_error_envelope'
              ) &&
              classifyRoleFailoverError(err) !== undefined;
            const hasMoreRetries =
              !sideEffectBlocked &&
              !(err instanceof TaskRetryExhaustedError) &&
              !immediateUnrecoverableOnLastCandidate &&
              !latestBudget.exhausted &&
              iterIdx + 1 < maxLoopIterations;
            if (!hasMoreRetries) {
              if (!firstExhaustedDetail) {
                let resolvedLabel: string | undefined;
                if (domain) {
                  try {
                    const effRole = latestEffectiveRoleId;
                    const failoverCtx = this.resolveRoleFailoverContext(
                      liveWs,
                      effRole,
                      domain,
                      latestTask.binding,
                      { taskId: latestTask.id, taskAttempts: latestTask.attempts },
                    );
                    const resolvedCfg =
                      effRole && this.roles
                        ? this.roles.resolveRoleExecution(effRole, {
                            domain,
                            callerPermissionMode: effectivePermissionMode,
                            ...(failoverCtx.overrideBinding
                              ? { overrideBinding: failoverCtx.overrideBinding }
                              : failoverCtx.preferredBinding
                                ? { preferredBinding: failoverCtx.preferredBinding }
                                : {}),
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
                const attemptedBindings = this.collectAttemptedBindingLabels(
                  liveWs,
                  latestEffectiveRoleId,
                  resolvedLabel,
                );
                firstExhaustedDetail = {
                  ...(latestTask.key ? { taskKey: latestTask.key } : {}),
                  taskTitle: latestTask.title,
                  ...(latestEffectiveRoleId ? { roleId: latestEffectiveRoleId } : {}),
                  ...(resolvedLabel ? { bindingLabel: resolvedLabel } : {}),
                  ...(attemptedBindings.length > 0 ? { attemptedBindings } : {}),
                  attempts: latestTask.attempts,
                  maxAttempts: latestBudget.maxAttempts,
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
        const runnable = this.getGovernanceRunnableTasks(currentSession.id, current);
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
          maxAttempts: detail.maxAttempts ?? maxTaskAttempts,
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
      let outcomeDecision: WorkerOutcomeDecision | undefined = this.getTaskOutcomeDecision(fresh.id);
      let exhausted = false;

      const liveWsForRetryBudget = this.store.getWorkSessionById(session.id) ?? session;
      const retryBudget = this.getTaskRetryBudgetForSession(
        liveWsForRetryBudget,
        fresh,
        this.store.getDomainById(liveWsForRetryBudget.domainId),
        MAX_TASK_ATTEMPTS,
      );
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
        if (retryBudget.exhausted) {
          exhausted = true;
          retryBudgetExhaustedKeys.push(keyOrId);
        }
      }

      const remainingRetries = retryBudget.remainingRetries;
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
        maxAttempts: retryBudget.maxAttempts,
        remainingRetries,
        ...(exhausted ? { retryBudgetExhausted: true } : {}),
        ...(fresh.summary ? { summary: fresh.summary } : {}),
        ...(outputExcerpt ? { outputExcerpt } : {}),
        artifacts: fresh.artifacts,
        ...(preflightWarnings ? { preflightWarnings } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(outcomeDecision?.errorCategory ? { errorCategory: outcomeDecision.errorCategory } : {}),
        ...(fresh.permissionDenials && fresh.permissionDenials.length > 0
          ? { permissionDenials: fresh.permissionDenials }
          : {}),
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
      : this.getGovernanceRunnableTasks(session.id, latestKeyed)
          .filter((t) => !this.dispatchManager.isTaskRunning(t.id))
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
    const activeContinuousRunId = this.dispatchManager.getActiveContinuousRunId(session.id);
    if (activeContinuousRunId) {
      throw new ContinuousDispatchError(
        'CONCURRENT_RUN_ACTIVE',
        `CONCURRENT_RUN_ACTIVE: Cannot dispatch retry while continuous run '${activeContinuousRunId}' is active on WorkSession '${session.code}'.`,
        { activeRunId: activeContinuousRunId },
      );
    }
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
          : this.getGovernanceRunnableTasks(session.id, nonProposalKeyed)
              .filter((t) => t.id !== excludeTaskId && !this.dispatchManager.isTaskRunning(t.id))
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

    let retryFailoverCtx: ReturnType<SessionTaskService['resolveRoleFailoverContext']>;
    let roleResolution: ResolvedRoleExecution | undefined;
    if (effectiveRoleId && this.roles) {
      const resolvedWithFailover = this.resolveRoleExecutionWithFailover(
        session,
        effectiveRoleId,
        domain,
        {
          callerPermissionMode: effectivePermissionMode,
          ...(options?.reasoningEffort
            ? { callerReasoningEffort: options.reasoningEffort }
            : {}),
          ...(nextBinding ? { explicitTaskBinding: nextBinding } : {}),
          taskId: task.id,
          ...(task.key ? { taskKey: task.key } : {}),
          taskAttempts: task.attempts,
          forceOverrideBinding: Boolean(options?.newBinding),
        },
      );
      retryFailoverCtx = resolvedWithFailover.failoverCtx;
      roleResolution = resolvedWithFailover.roleResolution;
    } else {
      retryFailoverCtx = this.resolveRoleFailoverContext(
        session,
        effectiveRoleId,
        domain,
        nextBinding,
        {
          taskId: task.id,
          taskAttempts: task.attempts,
          forceOverrideBinding: Boolean(options?.newBinding),
        },
      );
      roleResolution = undefined;
    }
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

    // 3. Paused state, external side-effect replay guard, and per-candidate retry budget pre-validation.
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
    const preRetryBudget = this.getTaskRetryBudgetForSession(
      session,
      task,
      domain,
      MAX_TASK_ATTEMPTS,
    );
    if (options?.enforceRetryLimit) {
      const attemptedLabels = this.collectAttemptedBindingLabels(
        session,
        effectiveRoleId,
        bindingLabel,
      );
      if (session.status === 'paused') {
        const pauseReason =
          this.getLatestPauseReason(session.id) ||
          `会话 ${session.code} 已暂停，等待用户处理问题并执行 $resume 后继续。`;
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          ...(attemptedLabels.length > 0 ? { attemptedBindings: attemptedLabels } : {}),
          attempts: task.attempts,
          maxAttempts: preRetryBudget.maxAttempts,
          sessionPaused: true,
          pauseReason,
          ...(task.error ? { lastError: task.error } : {}),
        });
      }
      if (preRetryBudget.exhausted) {
        const paused = this.pauseSessionOnRetryExhausted(session, {
          ...(task.key ? { taskKey: task.key } : {}),
          taskTitle: task.title,
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          ...(attemptedLabels.length > 0 ? { attemptedBindings: attemptedLabels } : {}),
          attempts: task.attempts,
          maxAttempts: preRetryBudget.maxAttempts,
          error: task.error || '已达最大重试次数',
        });
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          bindingLabel,
          ...(paused.attemptedBindings.length > 0
            ? { attemptedBindings: paused.attemptedBindings }
            : {}),
          attempts: task.attempts,
          maxAttempts: preRetryBudget.maxAttempts,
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
      (preRetryBudget.exhausted ||
        session.status === 'paused' ||
        session.status === 'failed')
    ) {
      this.resetSessionFailureStreak(session.id);
    }

    const shouldResetUserAttempts =
      !options?.enforceRetryLimit && preRetryBudget.exhausted;
    if (shouldResetUserAttempts) {
      this.taskCandidateAttemptsByTaskId.delete(task.id);
    }
    if (options?.newBinding !== undefined) {
      if (options.newBinding === null) {
        this.explicitOverrideBindingTaskIds.delete(task.id);
      } else {
        this.explicitOverrideBindingTaskIds.add(task.id);
      }
    }

    let nextAsyncRetryReuseKey: string | null | undefined;
    let nextAsyncRetryReuseOptOut: boolean | undefined;
    if (options?.reuseWorkerFromTaskKey !== undefined) {
      const trimmed =
        options.reuseWorkerFromTaskKey === null ? '' : options.reuseWorkerFromTaskKey.trim();
      nextAsyncRetryReuseKey = trimmed || null;
      nextAsyncRetryReuseOptOut = !trimmed;
    }

    this.store.updateSessionTask(task.id, {
      status: 'pending',
      error: null,
      permissionDenials: null,
      finishedAt: null,
      ...(shouldResetUserAttempts ? { attempts: 0 } : {}),
      ...(options?.newBinding !== undefined ? { binding: options.newBinding } : {}),
      ...(options?.roleId !== undefined ? { roleId: options.roleId } : {}),
      ...(nextAsyncRetryReuseKey !== undefined
        ? { reuseWorkerFromTaskKey: nextAsyncRetryReuseKey }
        : {}),
      ...(nextAsyncRetryReuseOptOut !== undefined
        ? { reuseWorkerOptOut: nextAsyncRetryReuseOptOut }
        : {}),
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
      readonly reuseWorkerFromTaskKey?: string | null;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly note?: string | null;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly enforceRetryLimit?: boolean;
      readonly relatedFiles?: readonly string[];
      readonly allowSideEffectReplay?: boolean;
      /** P2 A4: re-run ONLY structured acceptanceSpec.checks without re-running the fixer LLM/writes. */
      readonly checksOnly?: boolean;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<{
    readonly task: SessionTask;
    readonly warnings: readonly string[];
    readonly standardCheckResult?: StandardCheckExecutionResult;
    readonly partialRerunResult?: PartialRerunExecutionResult;
  }> {
    if (options?.checksOnly) {
      return this.verifyTaskChecksOnly(sessionRef, taskRef, {
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.callbacks ? { callbacks: options.callbacks } : {}),
      });
    }
    const session = this.workSessions.getWorkSession(sessionRef);
    const activeContinuousRunId = this.dispatchManager.getActiveContinuousRunId(session.id);
    if (activeContinuousRunId) {
      throw new ContinuousDispatchError(
        'CONCURRENT_RUN_ACTIVE',
        `CONCURRENT_RUN_ACTIVE: Cannot retry task while continuous run '${activeContinuousRunId}' is active on WorkSession '${session.code}'.`,
        { activeRunId: activeContinuousRunId },
      );
    }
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

    const syncRetryDomain = this.store.getDomainById(session.domainId);
    const syncRetryBudget = this.getTaskRetryBudgetForSession(
      session,
      task,
      syncRetryDomain,
      MAX_TASK_ATTEMPTS,
    );
    if (options?.enforceRetryLimit) {
      const attemptedLabels = this.collectAttemptedBindingLabels(session, effectiveRoleId);
      if (session.status === 'paused') {
        const pauseReason =
          this.getLatestPauseReason(session.id) ||
          `会话 ${session.code} 已暂停，等待用户处理问题并执行 $resume 后继续。`;
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          ...(attemptedLabels.length > 0 ? { attemptedBindings: attemptedLabels } : {}),
          attempts: task.attempts,
          maxAttempts: syncRetryBudget.maxAttempts,
          sessionPaused: true,
          pauseReason,
          ...(task.error ? { lastError: task.error } : {}),
        });
      }
      if (syncRetryBudget.exhausted) {
        const paused = this.pauseSessionOnRetryExhausted(session, {
          ...(task.key ? { taskKey: task.key } : {}),
          taskTitle: task.title,
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          ...(attemptedLabels.length > 0 ? { attemptedBindings: attemptedLabels } : {}),
          attempts: task.attempts,
          maxAttempts: syncRetryBudget.maxAttempts,
          error: task.error || '已达最大重试次数',
        });
        throw new TaskRetryExhaustedError({
          sessionCode: session.code,
          ...(task.key ? { taskKey: task.key } : {}),
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          ...(paused.attemptedBindings.length > 0
            ? { attemptedBindings: paused.attemptedBindings }
            : {}),
          attempts: task.attempts,
          maxAttempts: syncRetryBudget.maxAttempts,
          sessionPaused: true,
          pauseReason: paused.pauseReason,
          ...(task.error ? { lastError: task.error } : {}),
        });
      }
    } else if (
      syncRetryBudget.exhausted ||
      session.status === 'paused' ||
      session.status === 'failed'
    ) {
      this.resetSessionFailureStreak(session.id);
    }

    const shouldResetUserAttempts = !options?.enforceRetryLimit && syncRetryBudget.exhausted;
    if (shouldResetUserAttempts) {
      this.taskCandidateAttemptsByTaskId.delete(task.id);
    }

    if (options?.newBinding !== undefined) {
      if (options.newBinding === null) {
        this.explicitOverrideBindingTaskIds.delete(task.id);
      } else {
        this.explicitOverrideBindingTaskIds.add(task.id);
      }
    }

    let nextRetryReuseKey: string | null | undefined;
    let nextRetryReuseOptOut: boolean | undefined;
    if (options?.reuseWorkerFromTaskKey !== undefined) {
      const trimmed =
        options.reuseWorkerFromTaskKey === null ? '' : options.reuseWorkerFromTaskKey.trim();
      nextRetryReuseKey = trimmed || null;
      nextRetryReuseOptOut = !trimmed;
    }

    this.store.updateSessionTask(task.id, {
      status: 'pending',
      error: null,
      permissionDenials: null,
      finishedAt: null,
      ...(shouldResetUserAttempts ? { attempts: 0 } : {}),
      ...(options?.newBinding !== undefined ? { binding: options.newBinding } : {}),
      ...(options?.roleId !== undefined ? { roleId: options.roleId } : {}),
      ...(nextRetryReuseKey !== undefined ? { reuseWorkerFromTaskKey: nextRetryReuseKey } : {}),
      ...(nextRetryReuseOptOut !== undefined
        ? { reuseWorkerOptOut: nextRetryReuseOptOut }
        : {}),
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

  /**
   * P2 A4 check-only recovery entrypoint: executes ONLY the task's structured `acceptanceSpec.checks`
   * via `StandardCheckExecutor` (ZERO LLM / fixer write calls), verifies pre/post workspace snapshot
   * consistency, and atomically commits the resulting evidence & terminal task state in SQLite.
   */
  async verifyTaskChecksOnly(
    sessionRef: string,
    taskRef: string,
    options?: {
      readonly permissionMode?: PermissionMode;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<{
    readonly task: SessionTask;
    readonly warnings: readonly string[];
    readonly outcomeDecision: WorkerOutcomeDecision;
  }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const checks = task.acceptanceSpec?.checks ?? [];
    if (checks.length === 0) {
      throw new Error(
        `missing_check_spec: Task '${task.key ?? task.id}' has no structured acceptanceSpec.checks to run in checksOnly recovery mode.`,
      );
    }

    const effectiveWorkspaceRoot = this.resolveTaskWorkspaceRoots(session, task).primaryRoot;
    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options?.permissionMode,
    );
    const started = this.store.updateSessionTask(task.id, {
      status: 'in_progress',
      attempts: task.attempts + 1,
      error: null,
      permissionDenials: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    });
    this.emitTasksChanged('work_session', session.id);

    const ran = await this.executeAcceptanceSpecChecks({
      session,
      task: started,
      workspaceRoot: effectiveWorkspaceRoot,
      permissionMode: effectivePermissionMode,
      ...(started.roleId ? { effectiveRoleId: started.roleId } : {}),
      ...(options?.callbacks?.onAskPermission
        ? { onAskPermission: options.callbacks.onAskPermission }
        : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    const decision = evaluateWorkerOutcome({
      taskKey: started.key ?? started.id,
      taskTitle: started.title,
      taskObjective: started.objective,
      ...(started.acceptance ? { taskAcceptance: started.acceptance } : {}),
      ...(started.acceptanceSpec ? { acceptanceSpec: started.acceptanceSpec } : {}),
      ...(started.roleId ? { roleId: started.roleId } : {}),
      ...(started.stepId ? { stepId: started.stepId } : {}),
      replyText: started.summary ?? 'Check-only verification recovery.',
      stopReason: 'completed',
      verifiedStandardCheckResults: ran.evidence,
    });

    const snapAfter = captureWorkspaceSnapshotSync({ cwd: effectiveWorkspaceRoot });
    const snapToken = snapAfter.ok
      ? snapAfter.snapshotDigest
      : `proof_incomplete:${snapAfter.reasonCode}`;
    const runRef = `chkonly_${crypto.randomBytes(6).toString('hex')}`;
    const payload = this.buildTerminalPersistencePayload({
      task: started,
      decision,
      runRef,
      workspaceSnapshot: snapToken,
      ...(snapAfter.ok ? { workspaceContentDigest: snapAfter.contentDigest } : {}),
      standardCheckRows: ran.resultRows,
    });

    const nextStatus: SessionTaskStatus =
      decision.outcome === 'done'
        ? 'done'
        : decision.outcome === 'failed'
          ? 'failed'
          : 'blocked';
    const nextSummary =
      nextStatus === 'done'
        ? `${started.summary ? `${started.summary}\n` : ''}[checks-only] Verified ${checks.length}/${checks.length} acceptance checks cleanly.`
        : started.summary ?? null;

    this.taskOutcomeByTaskId.set(started.id, decision);
    const committed = this.store.commitTaskAttemptTerminalInTx({
      workSessionId: session.id,
      taskId: started.id,
      expectedAttempt: started.attempts,
      expectedStatus: 'in_progress',
      nextStatus,
      summary: nextSummary,
      artifacts: started.artifacts,
      error: nextStatus === 'done' ? null : (decision.reason ?? 'Check-only verification did not pass.'),
      permissionDenials: null,
      finishedAt: new Date().toISOString(),
      acceptanceResults: payload.acceptanceResults,
      reviewFindings: payload.reviewFindings,
    });
    this.emitTasksChanged('work_session', session.id);
    if (committed.status === 'done') {
      this.syncReviewFindingsAfterTaskDone({
        session,
        completedTask: committed,
        decision,
        runRef,
        workspaceSnapshot: snapToken,
      });
      this.reconcileSessionAfterRetrySuccess(session.id, committed);
    }
    this.surfaceAsyncReviewFailureIfUnattended({
      session,
      task: committed,
      decision,
      insertedFindings: payload.reviewFindings,
      ...(committed.roleId ? { effectiveRoleId: committed.roleId } : {}),
    });
    return {
      task: committed,
      warnings: [],
      outcomeDecision: decision,
    };
  }

  private resolveTaskWorkspaceRoots(
    session: WorkSession,
    task: SessionTask,
    artifactHints?: readonly string[],
  ): { readonly primaryRoot: string; readonly fallbackRoots: readonly string[] } {
    const baseRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
    const resolvedBase = path.resolve(baseRoot);
    let primaryRoot = resolvedBase;
    const fallbackRoots: string[] = [];
    const pushFallback = (dir: string): void => {
      const norm = path.resolve(dir);
      if (norm === primaryRoot || fallbackRoots.includes(norm)) return;
      fallbackRoots.push(norm);
    };

    const specCwd = task.acceptanceSpec?.cwd?.trim();
    if (specCwd) {
      const candidate = path.isAbsolute(specCwd)
        ? path.resolve(specCwd)
        : path.resolve(resolvedBase, specCwd);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          primaryRoot = candidate;
          pushFallback(resolvedBase);
        }
      } catch {
        // Non-fatal; fall back to session base root
      }
    }

    if (session.cwd && path.resolve(session.cwd) !== primaryRoot) {
      pushFallback(session.cwd);
    }

    if (artifactHints && artifactHints.length > 0) {
      for (const rawEntry of artifactHints) {
        let candidate = rawEntry.trim();
        const mdLink = /^\[[^\]]+\]\(([^)]+)\)$/u.exec(candidate);
        if (mdLink?.[1]) {
          candidate = mdLink[1].trim();
          if (candidate.startsWith('file://')) {
            candidate = candidate.slice('file://'.length);
          }
        }
        candidate = candidate
          .replace(/^['"`]+|['"`]+$/gu, '')
          .replace(/#L\d+(?:-L?\d+)?$/iu, '')
          .replace(/:\d+(?::\d+)?(?:-\d+)?$/u, '')
          .trim();
        if (!candidate || !path.isAbsolute(candidate)) continue;
        let cur = candidate;
        try {
          if (fs.existsSync(cur) && !fs.statSync(cur).isDirectory()) {
            cur = path.dirname(cur);
          } else if (!fs.existsSync(cur)) {
            cur = path.dirname(cur);
          }
        } catch {
          continue;
        }
        for (let depth = 0; depth < 12; depth += 1) {
          try {
            if (fs.existsSync(path.join(cur, '.git'))) {
              pushFallback(cur);
              break;
            }
          } catch {
            break;
          }
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    }

    return { primaryRoot, fallbackRoots };
  }

  private async executeAcceptanceSpecChecks(params: {
    readonly session: WorkSession;
    readonly task: SessionTask;
    readonly workspaceRoot: string;
    readonly permissionMode: PermissionMode;
    readonly effectiveRoleId?: SpecialistRoleId;
    readonly onAskPermission?: InteractivePermissionPrompt;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly evidence: EvaluatedStandardCheckEvidence[];
    readonly resultRows: Array<{
      readonly resultKind: TaskAcceptanceResultKind;
      readonly checkId: string;
      readonly runRef: string;
      readonly specVersion: number;
      readonly workspaceSnapshot: string;
      readonly status: string;
      readonly errorKind?: string;
      readonly details: Readonly<Record<string, unknown>>;
    }>;
  }> {
    const checks = params.task.acceptanceSpec?.checks ?? [];
    const specVersion = params.task.acceptanceSpec?.specVersion ?? 1;
    const evidence: EvaluatedStandardCheckEvidence[] = [];
    const resultRows: Array<{
      readonly resultKind: TaskAcceptanceResultKind;
      readonly checkId: string;
      readonly runRef: string;
      readonly specVersion: number;
      readonly workspaceSnapshot: string;
      readonly status: string;
      readonly errorKind?: string;
      readonly details: Readonly<Record<string, unknown>>;
    }> = [];

    const latestAnyResult = this.store.getLatestTaskAcceptanceResult(params.task.id);
    const isPostResetAttemptWindow =
      latestAnyResult !== undefined &&
      (latestAnyResult.attempt > params.task.attempts ||
        (latestAnyResult.attempt === params.task.attempts &&
          latestAnyResult.resultKind !== 'standard_check'));
    const existingSameAttempt = isPostResetAttemptWindow
      ? []
      : this.store.listTaskAcceptanceResults({
          taskId: params.task.id,
          attempt: params.task.attempts,
          resultKind: 'standard_check',
        });
    const existingByCheckId = new Map(existingSameAttempt.map((r) => [r.checkId, r]));

    for (const chk of checks) {
      const snapBefore = captureWorkspaceSnapshotSync({ cwd: params.workspaceRoot });
      const snapBeforeToken = snapBefore.ok
        ? snapBefore.snapshotDigest
        : `proof_incomplete:${snapBefore.reasonCode}`;

      // Reuse already-valid same-attempt same-snapshot check result without re-running
      const prev = existingByCheckId.get(chk.id);
      if (
        prev &&
        prev.status === 'passed' &&
        prev.workspaceSnapshot === snapBeforeToken &&
        snapBefore.ok &&
        !chk.forceFullVerify &&
        !chk.isFinalVerification
      ) {
        evidence.push({
          checkId: chk.id,
          templateId: chk.templateId,
          status: 'passed',
          executed: true,
          exitCode: 0,
          timedOut: false,
          snapshotMatch: true,
          taskIdMatch: true,
        });
        continue;
      }

      const runRef = `stdchk_${crypto.randomBytes(6).toString('hex')}`;
      const execSpec: StandardCheckSpec = {
        templateId: chk.templateId,
        ...(chk.args ? { args: chk.args } : {}),
        ...(chk.relativeCwd ? { relativeCwd: chk.relativeCwd } : {}),
        ...(chk.inputFiles ? { inputFiles: chk.inputFiles } : {}),
        ...(chk.timeoutMs !== undefined ? { timeoutMs: chk.timeoutMs } : {}),
        ...(chk.maxOutputBytes !== undefined ? { maxOutputBytes: chk.maxOutputBytes } : {}),
        // Always execute freshly for a task's own acceptance check (never reuse a foreign task's session cache hit!)
        forceFullVerify: true,
        ...(chk.isFinalVerification ? { isFinalVerification: true } : {}),
      };

      const res = await this.standardCheckExecutor.execute(execSpec, {
        workSessionId: params.session.id,
        domainId: params.session.domainId,
        workspaceRoot: params.workspaceRoot,
        permissionMode: params.permissionMode,
        ...(params.effectiveRoleId ? { effectiveRoleId: params.effectiveRoleId } : {}),
        isWorkspaceReadOnly: isWorkSessionWriteGatedForStore(this.store, params.session.id),
        ...(this.turnDangerGrants ? { turnDangerGrants: this.turnDangerGrants } : {}),
        ...(params.onAskPermission ? { onAskPermission: params.onAskPermission } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });

      const snapAfter = captureWorkspaceSnapshotSync({ cwd: params.workspaceRoot });
      const snapAfterToken = snapAfter.ok
        ? snapAfter.snapshotDigest
        : `proof_incomplete:${snapAfter.reasonCode}`;
      const snapshotMatch =
        snapBefore.ok &&
        snapAfter.ok &&
        snapBeforeToken === snapAfterToken &&
        !res.changedDuringRun;

      const effectiveStatus =
        res.status === 'passed' && !snapshotMatch ? 'unknown' : res.status;
      const effectiveReason =
        res.status === 'passed' && !snapshotMatch
          ? 'Workspace snapshot changed during acceptance check execution.'
          : res.reason;

      evidence.push({
        checkId: chk.id,
        templateId: chk.templateId,
        status: effectiveStatus,
        executed: res.executed,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        snapshotMatch,
        taskIdMatch: true,
        ...(effectiveReason ? { reason: effectiveReason } : {}),
      });

      resultRows.push({
        resultKind: 'standard_check',
        checkId: chk.id,
        runRef,
        specVersion,
        workspaceSnapshot: snapAfterToken,
        status: effectiveStatus,
        ...(effectiveStatus !== 'passed'
          ? {
              errorKind:
                res.timedOut
                  ? 'check_timeout'
                  : !snapshotMatch
                    ? 'snapshot_mismatch'
                    : res.status === 'denied'
                      ? 'permission_denied'
                      : res.status === 'disabled'
                        ? 'standard_check_disabled'
                        : 'acceptance_check_failed',
            }
          : {}),
        details: {
          templateId: chk.templateId,
          command: res.command,
          args: res.args ?? [],
          executed: res.executed,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          durationMs: res.durationMs,
          snapshotBefore: snapBeforeToken,
          snapshotAfter: snapAfterToken,
          snapshotMatch,
          ...(effectiveReason ? { reason: effectiveReason } : {}),
        },
      });
    }

    return { evidence, resultRows };
  }

  private buildTerminalPersistencePayload(params: {
    readonly task: SessionTask;
    readonly decision: WorkerOutcomeDecision;
    readonly runRef: string;
    readonly workspaceSnapshot: string;
    readonly workspaceContentDigest?: string;
    readonly standardCheckRows: readonly {
      readonly resultKind: TaskAcceptanceResultKind;
      readonly checkId: string;
      readonly runRef: string;
      readonly specVersion: number;
      readonly workspaceSnapshot: string;
      readonly status: string;
      readonly errorKind?: string;
      readonly details: Readonly<Record<string, unknown>>;
    }[];
  }): {
    readonly acceptanceResults: Array<{
      readonly resultKind: TaskAcceptanceResultKind;
      readonly checkId?: string;
      readonly runRef?: string;
      readonly specVersion?: number;
      readonly workspaceSnapshot?: string;
      readonly status: string;
      readonly verdict?: 'PASS' | 'FAIL' | 'WARN';
      readonly errorKind?: string;
      readonly details?: Readonly<Record<string, unknown>>;
    }>;
    readonly reviewFindings: Array<{
      readonly findingId: string;
      readonly localId: string;
      readonly severity: 'P0' | 'P1' | 'P2';
      readonly status?: 'open';
      readonly summary: string;
      readonly targetKeys?: readonly string[];
      readonly caseIds?: readonly string[];
      readonly evidenceRef?: string;
    }>;
  } {
    const { task, decision, runRef, workspaceSnapshot, workspaceContentDigest, standardCheckRows } = params;
    const specVersion = task.acceptanceSpec?.specVersion ?? 1;
    const acceptanceResults: Array<{
      readonly resultKind: TaskAcceptanceResultKind;
      readonly checkId?: string;
      readonly runRef?: string;
      readonly specVersion?: number;
      readonly workspaceSnapshot?: string;
      readonly status: string;
      readonly verdict?: 'PASS' | 'FAIL' | 'WARN';
      readonly errorKind?: string;
      readonly details?: Readonly<Record<string, unknown>>;
    }> = [...standardCheckRows];

    acceptanceResults.push({
      resultKind: 'worker_outcome',
      checkId: '',
      runRef,
      specVersion,
      workspaceSnapshot,
      status: decision.outcome,
      ...(decision.reviewVerdict ? { verdict: decision.reviewVerdict } : {}),
      ...(decision.errorCategory ? { errorKind: decision.errorCategory } : {}),
      details: {
        ...(workspaceContentDigest ? { contentDigest: workspaceContentDigest } : {}),
        ...(decision.errorCategory ? { errorCategory: decision.errorCategory } : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(decision.missingItems && decision.missingItems.length > 0
          ? { missingItems: decision.missingItems }
          : {}),
        hasExternalSideEffect: decision.hasExternalSideEffect,
        ...(decision.sideEffectReason ? { sideEffectReason: decision.sideEffectReason } : {}),
        ...(decision.blockingFindings && decision.blockingFindings.length > 0
          ? { blockingFindings: decision.blockingFindings }
          : {}),
        ...(decision.advisoryWarnings && decision.advisoryWarnings.length > 0
          ? { advisoryWarnings: decision.advisoryWarnings }
          : {}),
      },
    });

    const isReviewer = isReviewerRoleOrStep(task);
    const reviewFindings: Array<{
      readonly findingId: string;
      readonly localId: string;
      readonly severity: 'P0' | 'P1' | 'P2';
      readonly status?: 'open';
      readonly summary: string;
      readonly targetKeys?: readonly string[];
      readonly caseIds?: readonly string[];
      readonly evidenceRef?: string;
    }> = [];

    if (
      isReviewer ||
      decision.reviewVerdict !== undefined ||
      (decision.blockingFindings && decision.blockingFindings.length > 0)
    ) {
      acceptanceResults.push({
        resultKind: 'review_verdict',
        checkId: '',
        runRef,
        specVersion,
        workspaceSnapshot,
        status: decision.outcome,
        ...(decision.reviewVerdict ? { verdict: decision.reviewVerdict } : {}),
        details: {
          ...(workspaceContentDigest ? { contentDigest: workspaceContentDigest } : {}),
          ...(decision.verifiesFindingIds && decision.verifiesFindingIds.length > 0
            ? { verifiesFindingIds: decision.verifiesFindingIds }
            : {}),
          blockingFindings: decision.blockingFindings ?? [],
          findingCount: decision.structuredFindings?.length ?? decision.blockingFindings?.length ?? 0,
        },
      });

      const structured = (decision.structuredFindings ?? []).slice(
        0,
        MAX_REVIEW_FINDINGS_PER_REVIEW,
      );
      if (structured.length > 0) {
        for (const f of structured) {
          reviewFindings.push({
            findingId: `${task.id}:${task.attempts}:${f.localId}`,
            localId: f.localId,
            severity: f.severity,
            status: 'open',
            summary: f.summary,
            ...(f.targetKeys && f.targetKeys.length > 0 ? { targetKeys: f.targetKeys } : {}),
            ...(f.caseIds && f.caseIds.length > 0 ? { caseIds: f.caseIds } : {}),
            ...(f.evidenceRef ? { evidenceRef: f.evidenceRef } : {}),
          });
        }
      } else {
        const fallbackList = (decision.blockingFindings ?? []).slice(
          0,
          MAX_REVIEW_FINDINGS_PER_REVIEW,
        );
        for (let i = 0; i < fallbackList.length; i += 1) {
          const summary = fallbackList[i]!;
          const localId = `F-${i + 1}`;
          reviewFindings.push({
            findingId: `${task.id}:${task.attempts}:${localId}`,
            localId,
            severity: /\bP0\b|BLOCKER|CRITICAL/iu.test(summary) ? 'P0' : 'P1',
            status: 'open',
            summary,
          });
        }
      }
    }

    return { acceptanceResults, reviewFindings };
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

  private collectGovernanceBlockedTasks(
    workSessionId: string,
    tasks: readonly SessionTask[],
  ): Array<{
    readonly task: SessionTask;
    readonly key: string;
    readonly blockCode: string;
    readonly reason: string;
  }> {
    const dagRunnable = getRunnableSessionTasks(tasks).filter(
      (t) => !isSessionTaskBlockedByFailure(t, tasks),
    );
    if (dagRunnable.length === 0) return [];
    const findings = this.store.listReviewFindings(workSessionId);
    const allSessionTasks = this.store.listSessionTasks('work_session', workSessionId);
    const scopeTasks = allSessionTasks.length >= tasks.length ? allSessionTasks : tasks;
    const blocked: Array<{
      readonly task: SessionTask;
      readonly key: string;
      readonly blockCode: string;
      readonly reason: string;
    }> = [];
    for (const task of dagRunnable) {
      const gov = evaluateTaskDispatchGovernance({
        task,
        allTasks: scopeTasks,
        findings,
      });
      if (!gov.runnable) {
        const key = task.key ?? task.id;
        const blockCode = gov.blockCode ?? 'governance_blocked';
        const reason =
          gov.reason ?? `Task '${key}' is blocked by review governance (${blockCode}).`;
        blocked.push({ task, key, blockCode, reason });
      }
    }
    return blocked;
  }

  private getGovernanceRunnableTasks(
    workSessionId: string,
    tasks: readonly SessionTask[],
  ): SessionTask[] {
    const dagRunnable = getRunnableSessionTasks(tasks).filter(
      (t) => !isSessionTaskBlockedByFailure(t, tasks),
    );
    if (dagRunnable.length === 0) return [];
    const findings = this.store.listReviewFindings(workSessionId);
    const allSessionTasks = this.store.listSessionTasks('work_session', workSessionId);
    return dagRunnable.filter(
      (t) =>
        evaluateTaskDispatchGovernance({
          task: t,
          allTasks: allSessionTasks.length >= tasks.length ? allSessionTasks : tasks,
          findings,
        }).runnable,
    );
  }

  private hasTaskGovernanceConstraints(
    task: SessionTask,
    reviewFindings?: readonly ReviewFindingRecord[],
  ): boolean {
    const spec = task.acceptanceSpec;
    if (
      isDesignReviewTask(task) ||
      Boolean(spec?.enforced) ||
      (spec?.checks?.length ?? 0) > 0 ||
      Boolean(spec?.designReviewKey?.trim()) ||
      (spec?.remediationForFindingIds?.length ?? 0) > 0 ||
      (spec?.verifiesFindingIds?.length ?? 0) > 0
    ) {
      return true;
    }
    if (
      task.roleId &&
      !isReadOnlyRole(task.roleId) &&
      resolveTaskAcceptanceRequirements({ task }).hasMachineCheckRequirement
    ) {
      return true;
    }
    if (reviewFindings && reviewFindings.length > 0) {
      const hasOpenFindingLink = reviewFindings.some(
        (f) =>
          f.status !== 'verified' &&
          f.status !== 'waived' &&
          (f.sourceTaskId === task.id ||
            f.remediationTaskId === task.id ||
            f.reviewTaskId === task.id),
      );
      if (hasOpenFindingLink) return true;
    }
    return false;
  }

  private assertNoAcceptanceDowngradeInTx(
    existing: SessionTask,
    nextSpec: TaskAcceptanceSpec | undefined,
    nextRoleId: SpecialistRoleId | undefined,
    options?: {
      readonly explicitSpecCleared?: boolean;
      readonly nextTitle?: string;
      readonly nextAcceptance?: string;
    },
  ): void {
    const prevSpec = existing.acceptanceSpec;
    const prevEnforced = Boolean(prevSpec?.enforced);
    const prevChecks = prevSpec?.checks ?? [];
    const prevIsDesignReview = isDesignReviewTask(existing);
    const prevRemIds = prevSpec?.remediationForFindingIds ?? [];
    const prevVerIds = prevSpec?.verifiesFindingIds ?? [];
    const prevHasTextMachineCheck = Boolean(
      existing.roleId &&
        !isReadOnlyRole(existing.roleId) &&
        resolveTaskAcceptanceRequirements({ task: existing }).hasMachineCheckRequirement,
    );
    const hadGovernance =
      prevEnforced ||
      prevChecks.length > 0 ||
      Boolean(prevSpec?.designReviewKey) ||
      prevIsDesignReview ||
      prevRemIds.length > 0 ||
      prevVerIds.length > 0 ||
      prevHasTextMachineCheck;
    if (!hadGovernance) return;

    const key = existing.key ?? existing.id;
    if (options?.explicitSpecCleared || (prevEnforced && !nextSpec?.enforced)) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `cannot_downgrade_acceptance_spec: Cannot clear or weaken enforced acceptanceSpec on task '${key}'.`,
        { conflictKeys: [key] },
      );
    }
    if (prevIsDesignReview) {
      const nextStillDesignReview = isDesignReviewTask({
        ...(existing.key ? { key: existing.key } : {}),
        title: options?.nextTitle !== undefined ? options.nextTitle : existing.title,
        ...(nextSpec ? { acceptanceSpec: nextSpec } : {}),
        ...(nextRoleId !== undefined
          ? { roleId: nextRoleId }
          : existing.roleId
            ? { roleId: existing.roleId }
            : {}),
      });
      if (!nextStillDesignReview) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `cannot_downgrade_acceptance_spec: Cannot downgrade or strip design review classification from task '${key}'.`,
          { conflictKeys: [key] },
        );
      }
    }
    if (prevChecks.length > 0) {
      const nextCheckIds = new Set((nextSpec?.checks ?? []).map((c) => c.id));
      const missingChecks = prevChecks.filter((c) => !nextCheckIds.has(c.id)).map((c) => c.id);
      if (missingChecks.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `cannot_downgrade_acceptance_spec: Cannot remove required acceptance check(s) [${missingChecks.join(', ')}] from task '${key}'.`,
          { conflictKeys: [key] },
        );
      }
    }
    if (
      prevSpec?.designReviewKey &&
      nextSpec?.designReviewKey?.trim().toUpperCase() !== prevSpec.designReviewKey.trim().toUpperCase()
    ) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `cannot_downgrade_acceptance_spec: Cannot drop designReviewKey '${prevSpec.designReviewKey}' from task '${key}'.`,
        { conflictKeys: [key] },
      );
    }
    if (prevRemIds.length > 0) {
      const nextRemSet = new Set(nextSpec?.remediationForFindingIds ?? []);
      const missingRem = prevRemIds.filter((id) => !nextRemSet.has(id));
      if (missingRem.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `cannot_downgrade_acceptance_spec: Cannot remove remediationForFindingIds [${missingRem.join(', ')}] from task '${key}'.`,
          { conflictKeys: [key] },
        );
      }
    }
    if (prevVerIds.length > 0) {
      const nextVerSet = new Set(nextSpec?.verifiesFindingIds ?? []);
      const missingVer = prevVerIds.filter((id) => !nextVerSet.has(id));
      if (missingVer.length > 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `cannot_downgrade_acceptance_spec: Cannot remove verifiesFindingIds [${missingVer.join(', ')}] from task '${key}'.`,
          { conflictKeys: [key] },
        );
      }
    }
    if (prevHasTextMachineCheck && options?.nextAcceptance !== undefined) {
      const nextReq = resolveTaskAcceptanceRequirements({
        task: {
          ...existing,
          acceptance: options.nextAcceptance,
          ...(nextSpec ? { acceptanceSpec: nextSpec } : {}),
        },
      });
      if (!nextReq.hasMachineCheckRequirement && (nextSpec?.checks?.length ?? 0) === 0) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `cannot_downgrade_acceptance_spec: Cannot strip machine-check acceptance requirements from task '${key}'.`,
          { conflictKeys: [key] },
        );
      }
    }
    if (
      existing.roleId &&
      !isReadOnlyRole(existing.roleId) &&
      nextRoleId &&
      isReadOnlyRole(nextRoleId) &&
      hadGovernance
    ) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `cannot_downgrade_task_role: Cannot downgrade governed write task '${key}' from '${existing.roleId}' to read-only role '${nextRoleId}'.`,
        { conflictKeys: [key] },
      );
    }
  }

  private mergeSubtaskAcceptanceSpec(
    parentSpec: TaskAcceptanceSpec | undefined,
    subSpec: TaskAcceptanceSpec | undefined,
  ): TaskAcceptanceSpec | undefined {
    if (!parentSpec) return subSpec;
    if (!subSpec) return parentSpec;
    const mergedChecks =
      subSpec.checks && subSpec.checks.length > 0
        ? subSpec.checks
        : parentSpec.checks;
    const mergedCaseIds = Array.from(
      new Set([...(parentSpec.caseIds ?? []), ...(subSpec.caseIds ?? [])]),
    );
    const mergedRemIds = Array.from(
      new Set([
        ...(parentSpec.remediationForFindingIds ?? []),
        ...(subSpec.remediationForFindingIds ?? []),
      ]),
    );
    const mergedVerIds = Array.from(
      new Set([
        ...(parentSpec.verifiesFindingIds ?? []),
        ...(subSpec.verifiesFindingIds ?? []),
      ]),
    );
    return {
      ...parentSpec,
      ...subSpec,
      version: 1,
      ...(parentSpec.designReviewKey && !subSpec.designReviewKey
        ? { designReviewKey: parentSpec.designReviewKey }
        : {}),
      ...(parentSpec.enforced || subSpec.enforced ? { enforced: true } : {}),
      ...(mergedCaseIds.length > 0 ? { caseIds: mergedCaseIds } : {}),
      ...(mergedRemIds.length > 0 ? { remediationForFindingIds: mergedRemIds } : {}),
      ...(mergedVerIds.length > 0 ? { verifiesFindingIds: mergedVerIds } : {}),
      ...(mergedChecks && mergedChecks.length > 0 ? { checks: mergedChecks } : {}),
    };
  }

  private validateCandidateAcceptanceAndDesignReviewInTx(params: {
    readonly scopeType: SessionTaskScopeType;
    readonly scopeId: string;
    readonly previousTasks: readonly SessionTask[];
    readonly candidateTasks: readonly SessionTask[];
  }): void {
    const { scopeType, scopeId, previousTasks, candidateTasks } = params;
    const nonProposals = candidateTasks.filter((t) => t.taskKind !== 'proposal');
    const byUpperKey = new Map<string, SessionTask>();
    for (const t of nonProposals) {
      if (t.key) byUpperKey.set(t.key.trim().toUpperCase(), t);
    }
    const prevById = new Map(previousTasks.map((t) => [t.id, t]));

    let hasDesignReviewEdges = false;
    for (const t of nonProposals) {
      if (t.acceptanceSpec) {
        const res = validateAcceptanceSpec(t.acceptanceSpec);
        if (!res.ok) {
          throw new DynamicDagError('INVALID_DAG', `${res.code}: ${res.reason}`, {
            conflictKeys: [t.key ?? t.id],
          });
        }
      }
      const drKey = t.acceptanceSpec?.designReviewKey?.trim().toUpperCase();
      if (!drKey) continue;
      hasDesignReviewEdges = true;

      if (scopeType !== 'work_session') {
        throw new DynamicDagError(
          'INVALID_DAG',
          `design_review_cross_session: designReviewKey '${drKey}' is only valid inside a work_session.`,
          { conflictKeys: [t.key ?? t.id, drKey] },
        );
      }
      const target = byUpperKey.get(drKey);
      if (!target || target.scopeId !== scopeId) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `design_review_target_not_found: Task '${t.key ?? t.id}' references designReviewKey '${drKey}' which does not exist in this WorkSession.`,
          { conflictKeys: [t.key ?? t.id, drKey] },
        );
      }
      if (target.id === t.id) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `design_review_cycle: Task '${t.key ?? t.id}' cannot reference itself as designReviewKey.`,
          { conflictKeys: [t.key ?? t.id] },
        );
      }
      const prev = prevById.get(t.id);
      const prevDrKey = prev?.acceptanceSpec?.designReviewKey?.trim().toUpperCase();
      if (
        prev &&
        prevDrKey !== drKey &&
        (prev.status === 'in_progress' || prev.status === 'done' || prev.status === 'waiting_approval') &&
        target.status !== 'done'
      ) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `design_review_retroactive_attach: Cannot attach unfinished designReviewKey '${drKey}' to already started/completed task '${t.key ?? t.id}' (status=${prev.status}).`,
          { conflictKeys: [t.key ?? t.id, drKey] },
        );
      }
    }

    if (hasDesignReviewEdges) {
      const augmentedNodes = nonProposals
        .filter((t): t is SessionTask & { readonly key: string } => Boolean(t.key))
        .map((t) => {
          const drKey = t.acceptanceSpec?.designReviewKey?.trim().toUpperCase();
          const deps = new Set(t.dependsOn.map((d) => d.trim().toUpperCase()));
          if (drKey) deps.add(drKey);
          return { key: t.key.trim().toUpperCase(), dependsOn: [...deps] };
        });
      const dagRes = validateSessionTaskDag(augmentedNodes);
      if (!dagRes.valid) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `design_review_cycle: ${dagRes.errors.join('; ')}`,
        );
      }
    }
  }

  private surfaceAsyncReviewFailureIfUnattended(params: {
    readonly session: WorkSession;
    readonly task: SessionTask;
    readonly decision: WorkerOutcomeDecision;
    readonly insertedFindings: readonly {
      readonly findingId: string;
      readonly localId: string;
      readonly severity: 'P0' | 'P1' | 'P2';
      readonly summary: string;
    }[];
    readonly effectiveRoleId?: SpecialistRoleId;
  }): void {
    const { session, task, decision, insertedFindings, effectiveRoleId } = params;
    const openBlockingFindings = insertedFindings.filter(
      (f) => f.severity === 'P0' || f.severity === 'P1',
    );
    const hasReviewFailure =
      decision.reviewVerdict === 'FAIL' || openBlockingFindings.length > 0;
    if (!hasReviewFailure) return;

    const liveSession = this.store.getWorkSessionById(session.id) ?? session;
    if (liveSession.status === 'done' || liveSession.status === 'cancelled') return;

    const hasActiveYieldWait = Boolean(this.getPendingYieldWait(liveSession.id));
    const hasActiveRunnerTurn = this.getActiveRunnerTurn(liveSession.id) !== undefined;
    const isUnattended =
      liveSession.status === 'waiting' || (!hasActiveYieldWait && !hasActiveRunnerTurn);
    if (!isUnattended) return;

    const findingIds = openBlockingFindings.map((f) => f.findingId);
    const summaries =
      openBlockingFindings.length > 0
        ? openBlockingFindings.map((f) => `[${f.severity}] ${f.localId}: ${f.summary}`)
        : (decision.blockingFindings ?? []).slice(0, 6);
    const taskLabel = task.key ?? task.id;
    const findingsSummary =
      openBlockingFindings.length > 0
        ? `${openBlockingFindings.length} open P0/P1 finding(s) [${findingIds.join(', ')}]`
        : `verdict=${decision.reviewVerdict ?? 'FAIL'}`;
    const reason = `Async review task '${taskLabel}' completed with ${findingsSummary} while session '${liveSession.code}' was ${liveSession.status}. Remediate and re-verify before delivery or completion.`;

    if (
      liveSession.transcriptSessionId &&
      this.store.getSession(liveSession.transcriptSessionId)
    ) {
      const detailLines =
        summaries.length > 0
          ? summaries
              .slice(0, 6)
              .map((s) => `- ${s}`)
              .join('\n')
          : '- Review returned FAIL verdict with no structured finding details.';
      this.store.appendMessage({
        sessionId: liveSession.transcriptSessionId,
        role: 'system',
        content: `[Review FAIL Surfaced] ${reason}\n${detailLines}`,
      });
    }

    this.emit({
      kind: 'review_findings_surfaced',
      workSessionId: liveSession.id,
      sessionCode: liveSession.code,
      task,
      ...(effectiveRoleId ? { effectiveRoleId } : {}),
      ...(decision.reviewVerdict ? { reviewVerdict: decision.reviewVerdict } : {}),
      findingIds,
      summaries,
      sessionStatus: liveSession.status,
      reason,
    });
  }

  private syncReviewFindingsAfterTaskDone(params: {
    readonly session: WorkSession;
    readonly completedTask: SessionTask;
    readonly decision: WorkerOutcomeDecision;
    readonly runRef: string;
    readonly workspaceSnapshot: string;
    readonly rawOutput?: string;
    readonly preReviewSnapToken?: string;
  }): void {
    const { session, completedTask, decision, runRef, workspaceSnapshot } = params;
    const allFindings = this.store.listReviewFindings(session.id);
    if (allFindings.length === 0) return;

    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const byUpperKey = new Map<string, SessionTask>();
    const byId = new Map<string, SessionTask>();
    for (const t of allTasks) {
      byId.set(t.id, t);
      if (t.key) byUpperKey.set(t.key.trim().toUpperCase(), t);
    }

    const collectTransitiveDeps = (start: SessionTask): Set<string> => {
      const visitedKeys = new Set<string>();
      const visitedIds = new Set<string>([start.id]);
      const stack: SessionTask[] = [start];

      const enqueueRef = (ref: string | undefined): void => {
        const cleaned = ref?.trim();
        if (!cleaned) return;
        const nextById = byId.get(cleaned);
        if (nextById) {
          if (nextById.key?.trim()) visitedKeys.add(nextById.key.trim().toUpperCase());
          if (!visitedIds.has(nextById.id)) {
            visitedIds.add(nextById.id);
            stack.push(nextById);
          }
          return;
        }
        const upper = cleaned.toUpperCase();
        visitedKeys.add(upper);
        const nextByKey = byUpperKey.get(upper);
        if (nextByKey && !visitedIds.has(nextByKey.id)) {
          visitedIds.add(nextByKey.id);
          stack.push(nextByKey);
        }
      };

      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const dep of cur.dependsOn) enqueueRef(dep);
        enqueueRef(cur.proposedByTaskId);
        enqueueRef(cur.parentId);
      }
      return visitedKeys;
    };

    const isReviewerTask =
      isReviewerRoleOrStep(completedTask) ||
      completedTask.acceptanceSpec?.kind === 'review' ||
      completedTask.acceptanceSpec?.kind === 'design_review';

    // 1) Remediation task completed done -> open findings advance to fixed_pending_review
    const explicitRemRefs = completedTask.acceptanceSpec?.remediationForFindingIds ?? [];
    if (explicitRemRefs.length > 0) {
      for (const f of allFindings) {
        if (f.status !== 'open') continue;
        if (explicitRemRefs.some((ref) => findingMatchesRef(f, ref))) {
          this.store.updateReviewFindingCas({
            workSessionId: session.id,
            findingId: f.findingId,
            expectedRowVersion: f.rowVersion,
            status: 'fixed_pending_review',
            remediationTaskId: completedTask.id,
            evidenceRef: runRef,
          });
        }
      }
    } else if (
      !isReviewerTask &&
      (completedTask.taskKind === 'remediation' ||
        completedTask.acceptanceSpec?.kind === 'remediation' ||
        /\b(?:fix|rem|remediat)\b|整改|修复/iu.test(
          `${completedTask.key ?? ''} ${completedTask.title}`,
        ))
    ) {
      const transitive = collectTransitiveDeps(completedTask);
      for (const f of allFindings) {
        if (f.status !== 'open') continue;
        const src = byId.get(f.sourceTaskId);
        if (src?.key && transitive.has(src.key.trim().toUpperCase())) {
          this.store.updateReviewFindingCas({
            workSessionId: session.id,
            findingId: f.findingId,
            expectedRowVersion: f.rowVersion,
            status: 'fixed_pending_review',
            remediationTaskId: completedTask.id,
            evidenceRef: runRef,
          });
        }
      }
    }

    // 2) Re-review task completed done with verdict=PASS on current workspace snapshot -> verify covered findings
    if (
      isReviewerTask &&
      decision.reviewVerdict === 'PASS' &&
      !(decision.blockingFindings && decision.blockingFindings.length > 0)
    ) {
      if (session.worktree?.status === 'cleaned') {
        // When the session's dedicated worktree has already been cleanly merged & removed,
        // do NOT compare against the shared main repo (`session.cwd`) live snapshot (which
        // advances independently). Instead, apply the same fail-closed task-timeline guard as
        // `evaluateSessionVerificationGate`: only allow advancing findings to `verified` when
        // no code-mutating task in this session executed/completed after this review started.
        const reviewStartMs = Date.parse(completedTask.startedAt ?? completedTask.createdAt);
        const reviewFinishMs = completedTask.finishedAt
          ? Date.parse(completedTask.finishedAt)
          : NaN;
        const reviewAnchorMs = Number.isFinite(reviewStartMs) ? reviewStartMs : reviewFinishMs;
        if (!Number.isFinite(reviewAnchorMs)) {
          return; // Fail closed when review timestamp is unavailable
        }
        const containerIds = new Set<string>();
        const taskTree = buildSessionTaskTree(allTasks);
        const collectContainers = (nodes: readonly (typeof taskTree)[number][]): void => {
          for (const node of nodes) {
            if (node.isContainer) containerIds.add(node.id);
            if (node.children.length > 0) collectContainers(node.children);
          }
        };
        collectContainers(taskTree);
        const hasPostReviewMutation = allTasks.some((t) => {
          if (t.id === completedTask.id) return false;
          if (containerIds.has(t.id)) return false; // Exclude genuine container tasks only
          if (!isPostReviewCodeMutationTask(t)) return false;
          if (t.status === 'in_progress' || t.status === 'waiting_approval') {
            return true;
          }
          if (t.status === 'pending' || t.status === 'skipped' || t.status === 'cancelled') {
            return false;
          }
          const execTimes = [t.startedAt, t.finishedAt]
            .map((raw) => (raw ? Date.parse(raw) : NaN))
            .filter(Number.isFinite);
          const taskTimeMs =
            execTimes.length > 0 ? Math.max(...execTimes) : Date.parse(t.updatedAt);
          return !Number.isFinite(taskTimeMs) || taskTimeMs > reviewAnchorMs;
        });
        if (hasPostReviewMutation) {
          return; // Post-review code mutation detected; fail closed and do NOT clear findings
        }
      } else {
        if (workspaceSnapshot.startsWith('proof_incomplete:')) return;
        if (
          params.preReviewSnapToken &&
          (params.preReviewSnapToken.startsWith('proof_incomplete:') ||
            params.preReviewSnapToken !== workspaceSnapshot)
        ) {
          return; // Candidate code drifted during review execution; do NOT clear findings
        }
        const effectiveWorkspaceRoot =
          session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;
        const liveSnap = captureWorkspaceSnapshotSync({ cwd: effectiveWorkspaceRoot });
        if (
          !liveSnap.ok ||
          liveSnap.snapshotDigest !== workspaceSnapshot ||
          (params.preReviewSnapToken && liveSnap.snapshotDigest !== params.preReviewSnapToken)
        ) {
          return; // Candidate code drifted since review ran; do NOT clear findings
        }
      }

      const freshFindings = this.store.listReviewFindings(session.id);
      const specVerRefs = completedTask.acceptanceSpec?.verifiesFindingIds ?? [];
      const workerVerRefs = decision.verifiesFindingIds ?? [];
      const transitive = collectTransitiveDeps(completedTask);
      const hasCompletedRemInLineage = [...transitive].some((k) => {
        const dep = byUpperKey.get(k);
        return (
          dep &&
          dep.status === 'done' &&
          !isReviewerRoleOrStep(dep) &&
          !isDesignReviewTask(dep)
        );
      });

      const taskTimestampMs = (
        t: Pick<SessionTask, 'finishedAt' | 'updatedAt' | 'createdAt'>,
      ): number => {
        const raw = t.finishedAt ?? t.updatedAt ?? t.createdAt;
        const ms = Date.parse(raw);
        return Number.isFinite(ms) ? ms : 0;
      };
      const passTsMs = taskTimestampMs(completedTask);
      const doneMutatingTasks = allTasks.filter(
        (t) =>
          t.status === 'done' &&
          t.id !== completedTask.id &&
          !(t.roleId && isReadOnlyRole(t.roleId)) &&
          !isDesignReviewTask(t),
      );
      const hasInterveningDoneFixForSource = (src: SessionTask | undefined): boolean => {
        if (!src) return false;
        const srcTsMs = taskTimestampMs(src);
        return doneMutatingTasks.some((t) => {
          if (t.id === src.id) return false;
          const tMs = taskTimestampMs(t);
          return tMs >= srcTsMs && tMs <= passTsMs;
        });
      };

      if (specVerRefs.length > 0 || workerVerRefs.length > 0) {
        const openCandidates = freshFindings.filter(
          (f) => f.status !== 'verified' && f.status !== 'waived' && f.sourceTaskId !== completedTask.id,
        );
        const matchedFindingIds = new Set<string>();
        // Explicit orchestrator-declared refs on acceptanceSpec retain existing matching semantics.
        for (const f of openCandidates) {
          if (specVerRefs.some((ref) => findingMatchesRef(f, ref))) {
            matchedFindingIds.add(f.findingId);
          }
        }
        // Worker-emitted refs: full global `findingId` matches across the session; bare `localId`
        // only matches unambiguously inside the transitive dependency lineage (never across
        // unrelated review tasks or ambiguous duplicate local IDs).
        for (const rawRef of workerVerRefs) {
          const refLower = rawRef.trim().toLowerCase();
          if (!refLower) continue;
          const exactGlobal = openCandidates.filter(
            (f) => f.findingId.toLowerCase() === refLower,
          );
          if (exactGlobal.length > 0) {
            for (const f of exactGlobal) matchedFindingIds.add(f.findingId);
            continue;
          }
          const inLineageMatches = openCandidates.filter((f) => {
            if (f.localId.toLowerCase() !== refLower) return false;
            const srcKey = byId.get(f.sourceTaskId)?.key?.trim().toUpperCase();
            return Boolean(srcKey && transitive.has(srcKey));
          });
          if (inLineageMatches.length === 1) {
            matchedFindingIds.add(inLineageMatches[0]!.findingId);
          }
        }

        for (const f of openCandidates) {
          if (!matchedFindingIds.has(f.findingId)) continue;
          const src = byId.get(f.sourceTaskId);
          // Require remediation completed first (fixed_pending_review, completed non-reviewer dep in lineage, or intervening done fix)
          if (
            f.status !== 'fixed_pending_review' &&
            !hasCompletedRemInLineage &&
            !hasInterveningDoneFixForSource(src)
          ) {
            continue;
          }
          this.store.updateReviewFindingCas({
            workSessionId: session.id,
            findingId: f.findingId,
            expectedRowVersion: f.rowVersion,
            status: 'verified',
            reviewTaskId: completedTask.id,
            evidenceRef: runRef,
          });
        }
      } else {
        // Lineage-based re-review (when verifiesFindingIds is omitted): only ancestor review tasks
        // in the transitive dependency graph may clear findings (no prose token scraping).
        for (const f of freshFindings) {
          if (f.status === 'verified' || f.status === 'waived') continue;
          if (f.sourceTaskId === completedTask.id) continue;
          const src = byId.get(f.sourceTaskId);
          const srcKey = src?.key?.trim().toUpperCase();
          if (!srcKey || !transitive.has(srcKey)) continue;
          if (
            f.status !== 'fixed_pending_review' &&
            !hasCompletedRemInLineage &&
            !hasInterveningDoneFixForSource(src)
          ) {
            continue;
          }
          this.store.updateReviewFindingCas({
            workSessionId: session.id,
            findingId: f.findingId,
            expectedRowVersion: f.rowVersion,
            status: 'verified',
            reviewTaskId: completedTask.id,
            evidenceRef: runRef,
          });
        }
      }
    }
  }

  completeTask(
    sessionRef: string,
    taskRef: string,
    summary?: string,
    options?: { readonly expectedGraphVersion?: string },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const committed = this.runGraphWriteTransaction(() => {
      this.assertWorkSessionWriteAccessInTx('work_session', session.id);
      const currentTasks = this.store.listSessionTasks('work_session', session.id);
      this.assertExpectedGraphVersionInTx(currentTasks, options?.expectedGraphVersion);
      const task = this.resolveTaskInSnapshot(currentTasks, session.id, taskRef);
      if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
      const claimedTaskIds = this.getClaimedTaskIdsForScope('work_session', session.id);
      if (isPendingWorkerProposal(task) || task.taskKind === 'proposal') {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot complete unadopted proposal '${task.key ?? task.id}' directly; adopt or reject it first.`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      if (
        task.status === 'in_progress' ||
        isTaskWaitingUserApproval(task) ||
        claimedTaskIds.has(task.id)
      ) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot complete active or claimed task '${task.key ?? task.id}' (status=${task.status}) while worker execution is in flight.`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      if (task.status === 'failed' || task.status === 'blocked') {
        const hasStructuredChecks = (task.acceptanceSpec?.checks?.length ?? 0) > 0;
        const recoveryHint = hasStructuredChecks
          ? 'use task_retry / checksOnly, task_insert remediation, or resolve blocker'
          : 'use task_retry to re-run verification, configure acceptanceSpec.checks via task_upsert before checksOnly, or task_insert remediation';
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `cannot_bypass_acceptance_checks: Cannot mark ${task.status} task '${task.key ?? task.id}' as done directly via completeTask (${recoveryHint}).`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      const reqInfo = resolveTaskAcceptanceRequirements({ task });
      if (
        task.acceptanceSpec?.enforced ||
        (task.acceptanceSpec?.checks?.length ?? 0) > 0 ||
        reqInfo.hasMachineCheckRequirement ||
        isDesignReviewTask(task)
      ) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `cannot_bypass_acceptance_checks: Task '${task.key ?? task.id}' has governed acceptance/review requirements and cannot be manually marked done via completeTask.`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      const isReviewOrVerifyTask =
        isReviewerRoleOrStep(task) ||
        task.stepId?.trim().toLowerCase() === 'verify' ||
        task.acceptanceSpec?.kind === 'review' ||
        (task.acceptanceSpec?.verifiesFindingIds?.length ?? 0) > 0;
      if (isReviewOrVerifyTask) {
        const persistedResults = this.store.listTaskAcceptanceResults({ taskId: task.id });
        if (task.attempts <= 0 && persistedResults.length === 0) {
          throw new DynamicDagError(
            'PROTECTED_TASK',
            `cannot_bypass_acceptance_checks: Verification/review task '${task.key ?? task.id}' has not been executed (attempts=0) and cannot be manually marked done via completeTask.`,
            { conflictKeys: [task.key ?? task.id] },
          );
        }
      }
      const reviewFindings = this.store.listReviewFindings(session.id);
      const gov = evaluateTaskDispatchGovernance({
        task,
        allTasks: currentTasks,
        findings: reviewFindings,
      });
      if (!gov.runnable) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `${gov.blockCode ?? 'design_review_pending'}: Cannot manually complete task '${task.key ?? task.id}': ${gov.reason ?? 'Blocked by review governance.'}`,
          { conflictKeys: [task.key ?? task.id, ...(gov.blockingTaskKeys ?? [])] },
        );
      }
      const updated = this.store.updateSessionTask(task.id, {
        status: 'done',
        ...(summary?.trim() ? { summary: summary.trim() } : {}),
        error: null,
        permissionDenials: null,
        finishedAt: new Date().toISOString(),
      });
      const persistedTasks = this.store.listSessionTasks('work_session', session.id);
      return {
        updated,
        persistedTasks,
        graphVersion: computeSessionTaskGraphVersion(persistedTasks),
      };
    });
    this.emitTasksChanged('work_session', session.id);
    this.dispatchManager.onGraphCommittedForSession(
      session.id,
      committed.graphVersion,
      committed.persistedTasks,
    );
    return committed.updated;
  }

  pauseSession(sessionRef: string, reason?: string): WorkSession {
    const session = this.workSessions.getWorkSession(sessionRef);
    const updated = this.workSessions.transitionWorkSession(session.id, 'paused', {
      reason: reason?.trim() || 'Paused by user',
      actor: 'user',
    }).session;
    this.dispatchManager.notifySessionPaused(session.id, reason?.trim() || 'Paused by user');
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

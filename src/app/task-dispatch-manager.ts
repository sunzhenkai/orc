import crypto from 'node:crypto';
import {
  getRunnableSessionTasks,
  isApprovalSnapshotStillValid,
  isSessionTaskBlockedByFailure,
  type ContinuousTaskApprovalSnapshot,
} from '../domain/dag.js';
import { isPendingWorkerProposal } from '../domain/session-task-tree.js';
import type { SessionTask, TaskPermissionDenial } from '../domain/types.js';
import type {
  TaskConcurrencyProfile,
  TaskPendingApprovalInfo,
  TaskWaveRemainingTaskSummary,
  TaskWaveResult,
  TaskWaveTaskReport,
} from './session-task-service.js';

export type TaskWaveRunResult = TaskWaveResult;
export type TaskDispatchMode = 'next_wave' | 'single' | 'batch' | 'all' | 'continuous';

export type ContinuousStopReason =
  | 'completed'
  | 'needs_authorization'
  | 'blocked'
  | 'failed'
  | 'paused'
  | 'cancelled'
  | 'lease_lost'
  | 'budget_exhausted';

export type ContinuousDispatchErrorCode =
  | 'RUN_CLOSED'
  | 'CONCURRENT_RUN_ACTIVE'
  | 'CONTINUOUS_DISABLED'
  | 'INVALID_CONTINUOUS_ARGS'
  | 'CROSS_SESSION_RUN'
  | 'LEASE_LOST';

export class ContinuousDispatchError extends Error {
  readonly code: ContinuousDispatchErrorCode;
  readonly activeRunId?: string;
  readonly runId?: string;
  readonly currentGraphVersion?: string;

  constructor(
    code: ContinuousDispatchErrorCode,
    message: string,
    details?: {
      readonly activeRunId?: string;
      readonly runId?: string;
      readonly currentGraphVersion?: string;
    },
  ) {
    super(message);
    this.name = 'ContinuousDispatchError';
    this.code = code;
    if (details?.activeRunId !== undefined) this.activeRunId = details.activeRunId;
    if (details?.runId !== undefined) this.runId = details.runId;
    if (details?.currentGraphVersion !== undefined) {
      this.currentGraphVersion = details.currentGraphVersion;
    }
  }
}

export const DEFAULT_CONTINUOUS_CONCURRENCY = 2;
export const MIN_CONTINUOUS_CONCURRENCY = 1;
export const MAX_CONTINUOUS_CONCURRENCY = 8;
export const MAX_CONTINUOUS_TASKS_PER_RUN = 128;

export interface TaskBlockedReasonItem {
  readonly key: string;
  readonly reason:
    | 'awaiting_authorization'
    | 'waiting_dependencies'
    | 'blocked_by_failure'
    | 'concurrency_conflict'
    | 'waiting_approval'
    | 'budget_exhausted'
    | 'session_paused'
    | 'pending_proposal';
  readonly detail?: string;
}

export interface TaskDispatchResult {
  readonly runId: string;
  readonly sessionCode: string;
  readonly mode: TaskDispatchMode;
  readonly status: 'running' | 'completed' | 'idle';
  readonly dispatchedKeys: readonly string[];
  readonly alreadyRunningKeys: readonly string[];
  readonly inProgressKeys: readonly string[];
  readonly remainingCount: number;
  readonly nextRunnableKeys: readonly string[];
  readonly dynamicBackfill?: boolean;
  readonly graphVersion?: string;
  readonly approvedKeys?: readonly string[];
  readonly awaitingAuthorizationKeys?: readonly string[];
  readonly stopReason?: ContinuousStopReason;
  readonly blockedReasons?: readonly TaskBlockedReasonItem[];
  readonly waitingReason?: string;
  readonly expanded?: boolean;
}

export interface RetryIdempotencyRecord {
  readonly workSessionId: string;
  readonly taskId: string;
  readonly requestId: string;
  readonly fingerprint: string;
  readonly runId: string;
  readonly dispatchedKeys: readonly string[];
  readonly createdAt: number;
}

export interface TaskRetryDispatchResult extends TaskDispatchResult {
  readonly requestId?: string;
  readonly replayed?: boolean;
}

export interface TaskWaitOptions {
  readonly runId?: string;
  readonly maxWaitMs?: number;
  readonly waitFor?: 'all' | 'any';
  readonly signal?: AbortSignal;
}

export interface CompactTaskCompletedDeltaItem {
  readonly key: string;
  readonly status: 'done' | 'failed' | 'blocked';
  readonly summary?: string;
  readonly outputRef?: string;
  readonly artifacts?: readonly string[];
  readonly error?: string;
  readonly errorCategory?: string;
  readonly permissionDenials?: readonly TaskPermissionDenial[];
  readonly hasExternalSideEffect?: boolean;
  readonly reviewVerdict?: 'PASS' | 'FAIL' | 'WARN';
  readonly blockingFindings?: readonly string[];
  readonly attempts?: number;
  readonly remainingRetries?: number;
}

export interface CompactTaskWaitResult {
  readonly runId: string;
  readonly status: 'running' | 'completed' | 'unknown';
  readonly timedOut: boolean;
  readonly yieldAccepted?: boolean;
  readonly autoYieldedOnTimeout?: boolean;
  readonly cancelledWait?: boolean;
  readonly snapshotMissing?: boolean;
  readonly authoritativeFallback?: boolean;
  readonly runningKeys?: readonly string[];
  readonly staleInProgressKeys?: readonly string[];
  readonly waitingApprovalTasks?: readonly {
    readonly key: string;
    readonly title: string;
    readonly pendingApproval?: TaskPendingApprovalInfo;
  }[];
  readonly failedKeys: readonly string[];
  readonly blockedKeys: readonly string[];
  readonly completed: readonly CompactTaskCompletedDeltaItem[];
  readonly settledRefs?: readonly {
    readonly key: string;
    readonly status: 'done' | 'failed' | 'blocked';
    readonly outputRef: string;
  }[];
  readonly hasPermissionDenial?: boolean;
  readonly nextRunnableKeys?: readonly string[];
  readonly remainingCount?: number;
  readonly sessionPaused?: boolean;
  readonly pauseReason?: string;
  readonly pendingProposals?: readonly {
    readonly id: string;
    readonly key?: string;
    readonly title: string;
  }[];
  readonly nextAction?: string;
  readonly hint?: string;
  readonly graphVersion?: string;
  readonly approvedKeys?: readonly string[];
  readonly awaitingAuthorizationKeys?: readonly string[];
  readonly stopReason?: ContinuousStopReason;
  readonly blockedReasons?: readonly TaskBlockedReasonItem[];
}

export interface YieldWaitAcceptedResult {
  readonly yieldAccepted: true;
  readonly autoYieldedOnTimeout?: boolean;
  readonly runId: string;
  readonly status: 'running';
  readonly runningKeys: readonly string[];
  readonly failedKeys?: readonly string[];
  readonly blockedKeys?: readonly string[];
  readonly pendingProposals?: readonly {
    readonly id: string;
    readonly key?: string;
    readonly title: string;
  }[];
  readonly nextAction?: string;
  readonly hint: string;
}

export interface PendingYieldWait {
  readonly workSessionId: string;
  readonly runId: string;
  readonly turnSeq: number;
  readonly registeredAt: number;
  readonly settledPromise: Promise<void>;
  isSettled(): boolean;
  isConsumed(): boolean;
}

export type RegisterYieldWaitResult =
  | {
      readonly accepted: true;
      readonly entry: PendingYieldWait;
      readonly alreadyRegistered?: boolean;
      readonly runningKeys: readonly string[];
    }
  | {
      readonly accepted: false;
      readonly reason:
        | 'missing_run_id'
        | 'wait_for_any'
        | 'no_active_runner_turn'
        | 'multiple_active_batches'
        | 'already_completed'
        | 'yield_already_registered'
        | 'yield_already_consumed'
        | 'session_not_active'
        | 'waiting_approval';
    };

export interface TaskWaitResult {
  readonly runId: string;
  readonly sessionCode: string;
  readonly status: 'running' | 'completed';
  readonly timedOut: boolean;
  readonly cancelledWait?: boolean;
  readonly completedKeys: readonly string[];
  readonly runningKeys: readonly string[];
  readonly failedKeys: readonly string[];
  readonly blockedKeys?: readonly string[];
  readonly waveResult?: TaskWaveRunResult;
  readonly remainingTasks: readonly TaskWaveRemainingTaskSummary[];
  readonly nextRunnableKeys: readonly string[];
  readonly hint?: string;
  readonly graphVersion?: string;
  readonly approvedKeys?: readonly string[];
  readonly awaitingAuthorizationKeys?: readonly string[];
  readonly stopReason?: ContinuousStopReason;
  readonly blockedReasons?: readonly TaskBlockedReasonItem[];
}

export type TaskSettledCallback = (
  taskId: string,
  taskKey: string,
  outcome: 'done' | 'failed' | 'blocked',
) => void;

export interface DynamicDispatchControls {
  /**
   * Atomically claims a task within the active dispatch run before launching it.
   * Returns `false` if already claimed/started in this run or currently running in another dispatch,
   * guaranteeing zero duplicate execution during dynamic backfill.
   */
  claimTask(taskId: string, taskKey: string, options?: { readonly isBackfill?: boolean }): boolean;
  /**
   * Marks a task as yielding for interactive approval while preserving its execution identity
   * (`taskId`, `runId`, and `runningTaskIds` reservation).
   */
  setApprovalYield(taskId: string, taskKey: string, yielding: boolean): void;
}

export interface StartDispatchInput {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly mode: TaskDispatchMode;
  readonly targetTaskIds: readonly string[];
  readonly targetKeys: readonly string[];
  readonly alreadyRunningKeys: readonly string[];
  readonly remainingCount: number;
  readonly nextRunnableKeys: readonly string[];
  readonly dynamicBackfill?: boolean;
  readonly execute: (
    signal: AbortSignal,
    onTaskSettled: TaskSettledCallback,
    controls: DynamicDispatchControls,
  ) => Promise<TaskWaveRunResult>;
}

export interface ManagedDispatchSnapshotContext {
  readonly runId: string;
  readonly targetTaskIds: readonly string[];
  readonly targetKeys: readonly string[];
  readonly settledCompletedKeys: readonly string[];
  readonly settledFailedKeys: readonly string[];
  readonly settledBlockedKeys?: readonly string[];
  readonly runningTaskIds: ReadonlySet<string>;
}

export interface DispatchWaitSnapshot {
  readonly completedKeys: readonly string[];
  readonly runningKeys: readonly string[];
  readonly failedKeys: readonly string[];
  readonly blockedKeys?: readonly string[];
  readonly remainingTasks: readonly TaskWaveRemainingTaskSummary[];
  readonly nextRunnableKeys: readonly string[];
}

export interface WaitForDispatchInput {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly runId?: string;
  readonly maxWaitMs?: number;
  readonly waitFor?: 'all' | 'any';
  readonly signal?: AbortSignal;
  readonly buildSnapshot: (ctx: ManagedDispatchSnapshotContext) => DispatchWaitSnapshot;
}

export interface ContinuousSchedulerInspectResult {
  readonly sessionStatus: string;
  readonly leaseValid: boolean;
  readonly allTasks: readonly SessionTask[];
  readonly graphVersion: string;
  readonly pauseReason?: string;
  readonly isTaskGovernanceRunnable?: (
    task: SessionTask,
    allTasks: readonly SessionTask[],
  ) => { readonly runnable: boolean; readonly reason?: string };
}

export type ContinuousClaimTaskResult =
  | {
      readonly claimed: true;
      readonly task: SessionTask;
      readonly priorAttempts: number;
      readonly attemptNumber: number;
      readonly reusedFromKeys: readonly string[];
      readonly contextReuseDecision?: unknown;
    }
  | {
      readonly claimed: false;
      readonly reason:
        | 'lease_lost'
        | 'session_paused'
        | 'not_ready'
        | 'already_started'
        | 'permission_denied'
        | 'snapshot_stale';
      readonly detail?: string;
    };

export interface ContinuousTaskExecutionResult {
  readonly outcome: 'done' | 'failed' | 'cancelled';
  readonly report?: TaskWaveTaskReport;
  readonly sessionPaused?: boolean;
  readonly pauseReason?: string;
  readonly leaseLost?: boolean;
}

export interface StartContinuousDispatchInput {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly concurrency: number;
  readonly permissionMode?: string;
  readonly maxTasksBudget?: number;
  readonly initialGraphVersion: string;
  readonly initialApprovals: readonly ContinuousTaskApprovalSnapshot[];
  readonly inspectState: () => ContinuousSchedulerInspectResult;
  readonly classifyTask: (task: SessionTask) => TaskConcurrencyProfile;
  readonly hasConflict: (
    candidate: TaskConcurrencyProfile,
    activeProfiles: readonly TaskConcurrencyProfile[],
  ) => boolean;
  readonly claimTaskInStore: (
    task: SessionTask,
    approval: ContinuousTaskApprovalSnapshot,
    expectedGraphVersion: string,
    runId: string,
  ) => ContinuousClaimTaskResult;
  readonly executeClaimedTask: (args: {
    readonly runId: string;
    readonly task: SessionTask;
    readonly priorAttempts: number;
    readonly attemptNumber: number;
    readonly reusedFromKeys: readonly string[];
    readonly contextReuseDecision?: unknown;
    readonly signal: AbortSignal;
    readonly onApprovalYield: () => void;
    readonly onApprovalResume: () => Promise<boolean>;
  }) => Promise<ContinuousTaskExecutionResult>;
  readonly buildWaveResult?: (ctx: {
    readonly runId: string;
    readonly executed: readonly TaskWaveTaskReport[];
    readonly failedKeys: readonly string[];
    readonly stopReason: ContinuousStopReason;
    readonly sessionPaused?: boolean;
    readonly pauseReason?: string;
  }) => TaskWaveRunResult;
}

interface ContinuousRunState {
  readonly concurrency: number;
  readonly permissionMode?: string;
  readonly maxTasksBudget: number;
  readonly approvedByTaskId: Map<string, ContinuousTaskApprovalSnapshot>;
  readonly claimedTaskIds: Set<string>;
  readonly claimedKeysById: Map<string, string>;
  readonly runningTaskIds: Set<string>;
  readonly settledTaskIds: Set<string>;
  readonly activeProfilesByTaskId: Map<string, TaskConcurrencyProfile>;
  readonly resumePermitWaiters: Array<(granted: boolean) => void>;
  readonly executedReports: TaskWaveTaskReport[];
  activeComputeCount: number;
  pumpRunning: boolean;
  pumpPending: boolean;
  stopDispatchingReason?: 'failed' | 'paused' | 'cancelled' | 'lease_lost' | 'budget_exhausted';
  stopReason?: ContinuousStopReason;
  sessionPaused?: boolean;
  pauseReason?: string;
  lastGraphVersion: string;
  awaitingAuthorizationKeys: string[];
  blockedReasons: TaskBlockedReasonItem[];
  readonly inspectState: StartContinuousDispatchInput['inspectState'];
  readonly classifyTask: StartContinuousDispatchInput['classifyTask'];
  readonly hasConflict: StartContinuousDispatchInput['hasConflict'];
  readonly claimTaskInStore: StartContinuousDispatchInput['claimTaskInStore'];
  readonly executeClaimedTask: StartContinuousDispatchInput['executeClaimedTask'];
  readonly buildWaveResult: StartContinuousDispatchInput['buildWaveResult'];
}

interface ManagedDispatch {
  readonly runId: string;
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly mode: TaskDispatchMode;
  readonly targetTaskIds: string[];
  readonly targetKeys: string[];
  readonly startedTaskIds: Set<string>;
  readonly backfilledKeys: Set<string>;
  readonly approvalYieldedTaskIds: Set<string>;
  readonly dynamicBackfill: boolean;
  readonly controller: AbortController;
  status: 'running' | 'completed';
  waveResult?: TaskWaveRunResult;
  error?: string;
  readonly settledCompletedKeys: Set<string>;
  readonly settledFailedKeys: Set<string>;
  readonly settledBlockedKeys: Set<string>;
  readonly startedAt: number;
  finishedAt?: number;
  readonly donePromise: Promise<void>;
  readonly resolveDone: () => void;
  readonly anyWaiters: Set<() => void>;
  readonly completionListeners: Set<() => void>;
  readonly reportedCompletedKeys: Set<string>;
  readonly continuous?: ContinuousRunState;
}

interface InternalYieldWaitEntry {
  readonly workSessionId: string;
  readonly runId: string;
  readonly turnSeq: number;
  readonly registeredAt: number;
  settled: boolean;
  consumed: boolean;
  readonly settledPromise: Promise<void>;
  readonly resolveSettled: () => void;
  unsubscribe: () => void;
}

const DEFAULT_WAIT_MS = 120_000;
const MIN_WAIT_MS = 50;
const MAX_WAIT_MS = 150_000;
const MAX_COMPLETED_HISTORY = 64;
const MAX_RETRY_IDEMPOTENCY_RECORDS = 256;
const MAX_CONSUMED_YIELD_WAKEUP_KEYS = 512;
const STILL_RUNNING_HINT =
  'Workers are still running in background; call task_wait again to continue waiting.';

function retryIdempotencyKey(workSessionId: string, taskId: string, requestId: string): string {
  return `${workSessionId}\0${taskId}\0${requestId}`;
}

function yieldWakeupKey(workSessionId: string, runId: string, turnSeq: number): string {
  return `${workSessionId}\0${runId}\0${turnSeq}`;
}

function createRunId(): string {
  return `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function clampWaitMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_WAIT_MS;
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.trunc(value)));
}

export class TaskDispatchManager {
  private readonly dispatches = new Map<string, ManagedDispatch>();
  /** Maps actively claimed/running taskId -> owning runId so stale callbacks can never clear a newer run's claim. */
  private readonly runningTaskOwnerById = new Map<string, string>();
  private readonly sessionControllers = new Map<string, AbortController>();
  private readonly latestRunBySession = new Map<string, string>();
  private readonly activeRunnerTurnBySession = new Map<string, number>();
  private readonly yieldWaitBySession = new Map<string, InternalYieldWaitEntry>();
  private readonly consumedYieldWakeupKeys = new Set<string>();
  private readonly retryIdempotency = new Map<string, RetryIdempotencyRecord>();

  private claimTaskOwner(taskId: string, runId: string): boolean {
    const existing = this.runningTaskOwnerById.get(taskId);
    if (existing !== undefined && existing !== runId) {
      return false;
    }
    this.runningTaskOwnerById.set(taskId, runId);
    return true;
  }

  private releaseTaskOwner(taskId: string, runId: string): void {
    if (this.runningTaskOwnerById.get(taskId) === runId) {
      this.runningTaskOwnerById.delete(taskId);
    }
  }

  getActiveContinuousRunId(workSessionId: string): string | undefined {
    for (const entry of this.dispatches.values()) {
      if (
        entry.workSessionId === workSessionId &&
        entry.mode === 'continuous' &&
        entry.status === 'running'
      ) {
        return entry.runId;
      }
    }
    return undefined;
  }

  getDispatchMeta(runId: string):
    | {
        readonly runId: string;
        readonly workSessionId: string;
        readonly sessionCode: string;
        readonly mode: TaskDispatchMode;
        readonly status: 'running' | 'completed';
        readonly concurrency?: number;
        readonly permissionMode?: string;
        readonly stopReason?: ContinuousStopReason;
        readonly stopDispatchingReason?: ContinuousStopReason;
      }
    | undefined {
    const entry = this.dispatches.get(runId);
    if (!entry) return undefined;
    return {
      runId: entry.runId,
      workSessionId: entry.workSessionId,
      sessionCode: entry.sessionCode,
      mode: entry.mode,
      status: entry.status,
      ...(entry.continuous ? { concurrency: entry.continuous.concurrency } : {}),
      ...(entry.continuous?.permissionMode
        ? { permissionMode: entry.continuous.permissionMode }
        : {}),
      ...(entry.continuous?.stopReason ? { stopReason: entry.continuous.stopReason } : {}),
      ...(entry.continuous?.stopDispatchingReason
        ? { stopDispatchingReason: entry.continuous.stopDispatchingReason }
        : {}),
    };
  }

  startContinuousDispatch(input: StartContinuousDispatchInput): TaskDispatchResult {
    const activeRunIds = this.getRunningDispatchIds(input.workSessionId);
    if (activeRunIds.length > 0) {
      throw new ContinuousDispatchError(
        'CONCURRENT_RUN_ACTIVE',
        `CONCURRENT_RUN_ACTIVE: WorkSession '${input.sessionCode}' already has an active dispatch (${activeRunIds[0]}). Expand it via runId or wait for completion before starting a new continuous run.`,
        { activeRunId: activeRunIds[0]! },
      );
    }

    const runId = createRunId();
    let controller = this.sessionControllers.get(input.workSessionId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.sessionControllers.set(input.workSessionId, controller);
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const approvedByTaskId = new Map<string, ContinuousTaskApprovalSnapshot>();
    for (const snap of input.initialApprovals) {
      approvedByTaskId.set(snap.taskId, snap);
    }

    const continuous: ContinuousRunState = {
      concurrency: Math.min(
        MAX_CONTINUOUS_CONCURRENCY,
        Math.max(MIN_CONTINUOUS_CONCURRENCY, Math.trunc(input.concurrency)),
      ),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      maxTasksBudget:
        input.maxTasksBudget !== undefined && input.maxTasksBudget > 0
          ? Math.trunc(input.maxTasksBudget)
          : MAX_CONTINUOUS_TASKS_PER_RUN,
      approvedByTaskId,
      claimedTaskIds: new Set<string>(),
      claimedKeysById: new Map<string, string>(),
      runningTaskIds: new Set<string>(),
      settledTaskIds: new Set<string>(),
      activeProfilesByTaskId: new Map<string, TaskConcurrencyProfile>(),
      resumePermitWaiters: [],
      executedReports: [],
      activeComputeCount: 0,
      pumpRunning: false,
      pumpPending: false,
      lastGraphVersion: input.initialGraphVersion,
      awaitingAuthorizationKeys: [],
      blockedReasons: [],
      inspectState: input.inspectState,
      classifyTask: input.classifyTask,
      hasConflict: input.hasConflict,
      claimTaskInStore: input.claimTaskInStore,
      executeClaimedTask: input.executeClaimedTask,
      buildWaveResult: input.buildWaveResult,
    };

    const entry: ManagedDispatch = {
      runId,
      workSessionId: input.workSessionId,
      sessionCode: input.sessionCode,
      mode: 'continuous',
      targetTaskIds: [],
      targetKeys: [],
      startedTaskIds: new Set<string>(),
      backfilledKeys: new Set<string>(),
      approvalYieldedTaskIds: new Set<string>(),
      dynamicBackfill: true,
      controller,
      status: 'running',
      settledCompletedKeys: new Set<string>(),
      settledFailedKeys: new Set<string>(),
      settledBlockedKeys: new Set<string>(),
      startedAt: Date.now(),
      donePromise,
      resolveDone,
      anyWaiters: new Set<() => void>(),
      completionListeners: new Set<() => void>(),
      reportedCompletedKeys: new Set<string>(),
      continuous,
    };

    this.dispatches.set(runId, entry);
    this.latestRunBySession.set(input.workSessionId, runId);

    // Run initial serialized pump synchronously so immediately ready approved tasks are claimed before returning
    this.pumpContinuous(entry);

    return this.buildContinuousDispatchResult(entry, false);
  }

  authorizeContinuousRun(
    workSessionId: string,
    sessionCode: string,
    runId: string,
    snapshots: readonly ContinuousTaskApprovalSnapshot[],
    graphVersion: string,
  ): TaskDispatchResult {
    const entry = this.dispatches.get(runId);
    if (!entry) {
      throw new ContinuousDispatchError(
        'RUN_CLOSED',
        `RUN_CLOSED: Continuous dispatch run '${runId}' is not active or has already ended. Re-read task_list and start a new continuous dispatch.`,
        { runId, currentGraphVersion: graphVersion },
      );
    }
    if (entry.workSessionId !== workSessionId) {
      throw new ContinuousDispatchError(
        'CROSS_SESSION_RUN',
        `CROSS_SESSION_RUN: Dispatch run '${runId}' does not belong to WorkSession '${sessionCode}'.`,
        { runId, currentGraphVersion: graphVersion },
      );
    }
    if (
      entry.mode !== 'continuous' ||
      !entry.continuous ||
      entry.status !== 'running' ||
      entry.continuous.stopDispatchingReason !== undefined
    ) {
      throw new ContinuousDispatchError(
        'RUN_CLOSED',
        `RUN_CLOSED: Continuous dispatch run '${runId}' has already ended or stopped accepting new work${entry.continuous?.stopReason ? ` (stopReason=${entry.continuous.stopReason})` : ''}. Re-read task_list and start a new run.`,
        { runId, currentGraphVersion: graphVersion },
      );
    }

    const cont = entry.continuous;
    cont.lastGraphVersion = graphVersion;
    for (const snap of snapshots) {
      // Idempotent for already-claimed or identical snapshots: never re-queue an already claimed task
      if (cont.claimedTaskIds.has(snap.taskId)) continue;
      cont.approvedByTaskId.set(snap.taskId, snap);
    }

    this.pumpContinuous(entry);
    return this.buildContinuousDispatchResult(entry, true);
  }

  onGraphCommittedForSession(
    workSessionId: string,
    graphVersion: string,
    allTasks: readonly SessionTask[],
  ): void {
    const runId = this.getActiveContinuousRunId(workSessionId);
    if (!runId) return;
    const entry = this.dispatches.get(runId);
    if (!entry || !entry.continuous || entry.status !== 'running') return;
    const cont = entry.continuous;
    cont.lastGraphVersion = graphVersion;
    this.invalidateStaleContinuousApprovals(cont, allTasks);
    this.pumpContinuous(entry);
  }

  stopContinuousDispatching(
    runId: string,
    reason: 'failed' | 'paused' | 'cancelled' | 'lease_lost' | 'budget_exhausted',
  ): void {
    const entry = this.dispatches.get(runId);
    if (!entry || !entry.continuous || entry.status !== 'running') return;
    entry.continuous.stopDispatchingReason = entry.continuous.stopDispatchingReason ?? reason;
    this.pumpContinuous(entry);
  }

  notifySessionPaused(workSessionId: string, reason?: string): void {
    const runId = this.getActiveContinuousRunId(workSessionId);
    if (!runId) return;
    const entry = this.dispatches.get(runId);
    if (!entry || !entry.continuous || entry.status !== 'running') return;
    entry.continuous.stopDispatchingReason = entry.continuous.stopDispatchingReason ?? 'paused';
    entry.continuous.sessionPaused = true;
    if (reason) entry.continuous.pauseReason = reason;
    this.pumpContinuous(entry);
  }

  private invalidateStaleContinuousApprovals(
    cont: ContinuousRunState,
    allTasks: readonly SessionTask[],
  ): void {
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    for (const [taskId, snap] of Array.from(cont.approvedByTaskId.entries())) {
      if (cont.claimedTaskIds.has(taskId)) continue;
      if (!isApprovalSnapshotStillValid(snap, byId.get(taskId), allTasks)) {
        cont.approvedByTaskId.delete(taskId);
      }
    }
  }

  private getContinuousApprovedKeys(cont: ContinuousRunState, allTasks?: readonly SessionTask[]): string[] {
    const keys = new Set<string>();
    const byId = allTasks ? new Map(allTasks.map((t) => [t.id, t])) : undefined;
    for (const [taskId, snap] of cont.approvedByTaskId.entries()) {
      const liveKey = byId?.get(taskId)?.key ?? snap.taskKey;
      keys.add(liveKey);
    }
    for (const [taskId, key] of cont.claimedKeysById.entries()) {
      keys.add(byId?.get(taskId)?.key ?? key);
    }
    return Array.from(keys);
  }

  private computeContinuousDiagnostics(
    entry: ManagedDispatch,
    state: ContinuousSchedulerInspectResult,
  ): {
    readonly awaitingAuthorizationKeys: string[];
    readonly blockedReasons: TaskBlockedReasonItem[];
    readonly nextRunnableKeys: string[];
    readonly remainingCount: number;
  } {
    const cont = entry.continuous!;
    const keyed = state.allTasks.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
    const pendingProposals = state.allTasks.filter((t) => isPendingWorkerProposal(t));
    const govBlockedDetails = new Map<string, string>();
    const readyList = getRunnableSessionTasks(keyed).filter((t) => {
      if (isSessionTaskBlockedByFailure(t, keyed)) return false;
      if (state.isTaskGovernanceRunnable) {
        const gov = state.isTaskGovernanceRunnable(t, state.allTasks);
        if (!gov.runnable) {
          govBlockedDetails.set(t.id, gov.reason ?? 'Blocked by review/design governance.');
          return false;
        }
      }
      return true;
    });
    const readyIds = new Set(readyList.map((t) => t.id));
    const awaitingAuthorizationKeys: string[] = [];
    const blockedReasons: TaskBlockedReasonItem[] = [];

    for (const task of readyList) {
      if (cont.claimedTaskIds.has(task.id) || this.runningTaskOwnerById.has(task.id)) continue;
      if (!cont.approvedByTaskId.has(task.id)) {
        awaitingAuthorizationKeys.push(task.key!);
        blockedReasons.push({
          key: task.key!,
          reason: 'awaiting_authorization',
          detail: 'Task is ready but not explicitly approved for this continuous run.',
        });
      } else if (cont.stopDispatchingReason === 'budget_exhausted') {
        blockedReasons.push({
          key: task.key!,
          reason: 'budget_exhausted',
          detail: `Continuous run reached the ${cont.maxTasksBudget}-task budget limit.`,
        });
      } else if (cont.runningTaskIds.size > 0) {
        blockedReasons.push({
          key: task.key!,
          reason: 'concurrency_conflict',
          detail: 'Waiting for compute slot or write/scope conflict to clear.',
        });
      }
    }

    for (const task of keyed) {
      if (task.status === 'waiting_approval') {
        blockedReasons.push({
          key: task.key!,
          reason: 'waiting_approval',
          detail: 'Awaiting human permission approval.',
        });
      } else if (task.status === 'pending' && !readyIds.has(task.id)) {
        if (govBlockedDetails.has(task.id)) {
          blockedReasons.push({
            key: task.key!,
            reason: 'waiting_dependencies',
            detail: govBlockedDetails.get(task.id)!,
          });
        } else if (isSessionTaskBlockedByFailure(task, keyed)) {
          blockedReasons.push({
            key: task.key!,
            reason: 'blocked_by_failure',
            detail: 'Upstream dependency failed.',
          });
        } else {
          blockedReasons.push({
            key: task.key!,
            reason: 'waiting_dependencies',
            detail: `Waiting on dependencies: ${task.dependsOn.join(', ')}`,
          });
        }
      }
    }

    for (const prop of pendingProposals) {
      blockedReasons.push({
        key: prop.key ?? prop.id,
        reason: 'pending_proposal',
        detail: `Worker proposal awaits Sage review: ${prop.title}`,
      });
    }

    if (state.sessionStatus === 'paused') {
      blockedReasons.push({
        key: entry.sessionCode,
        reason: 'session_paused',
        ...(state.pauseReason ? { detail: state.pauseReason } : {}),
      });
    }

    const remainingCount = keyed.filter(
      (t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled',
    ).length;
    const nextRunnableKeys = readyList
      .filter((t) => !this.runningTaskOwnerById.has(t.id))
      .map((t) => t.key!);

    return {
      awaitingAuthorizationKeys,
      blockedReasons,
      nextRunnableKeys,
      remainingCount,
    };
  }

  private pumpContinuous(entry: ManagedDispatch): void {
    const cont = entry.continuous;
    if (!cont || entry.status !== 'running') return;
    if (cont.pumpRunning) {
      cont.pumpPending = true;
      return;
    }
    cont.pumpRunning = true;
    try {
      do {
        cont.pumpPending = false;
        this.runContinuousPumpPass(entry);
      } while (entry.status === 'running' && cont.pumpPending);
    } finally {
      cont.pumpRunning = false;
    }
  }

  private runContinuousPumpPass(entry: ManagedDispatch): void {
    const cont = entry.continuous!;
    if (entry.status !== 'running') return;

    // 1. Prioritize approval-resuming tasks so their execution identity resumes before new launches
    while (
      cont.activeComputeCount < cont.concurrency &&
      cont.resumePermitWaiters.length > 0 &&
      !entry.controller.signal.aborted
    ) {
      const resolveResume = cont.resumePermitWaiters.shift()!;
      cont.activeComputeCount += 1;
      resolveResume(true);
    }

    const state = cont.inspectState();
    cont.lastGraphVersion = state.graphVersion;

    if (entry.controller.signal.aborted) {
      cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'cancelled';
    } else if (!state.leaseValid) {
      cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'lease_lost';
    } else if (state.sessionStatus === 'paused') {
      cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'paused';
      cont.sessionPaused = true;
      if (state.pauseReason) cont.pauseReason = state.pauseReason;
    } else if (state.sessionStatus === 'cancelled') {
      cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'cancelled';
    }

    // 2. Prune stale/invalidated unstarted approvals against latest snapshot
    this.invalidateStaleContinuousApprovals(cont, state.allTasks);

    let launchedInPass = false;

    // 3. Dispatch eligible intersection of (approved, ready, unclaimed, conflict-free)
    if (!cont.stopDispatchingReason) {
      const keyed = state.allTasks.filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
      const readyTasks = getRunnableSessionTasks(keyed)
        .filter((t) => {
          if (isSessionTaskBlockedByFailure(t, keyed)) return false;
          if (state.isTaskGovernanceRunnable) {
            return state.isTaskGovernanceRunnable(t, state.allTasks).runnable;
          }
          return true;
        })
        .sort(
          (a, b) =>
            (b.priority ?? 0) - (a.priority ?? 0) ||
            a.position - b.position ||
            a.id.localeCompare(b.id),
        );

      while (cont.activeComputeCount < cont.concurrency && !cont.stopDispatchingReason) {
        const activeProfiles = Array.from(cont.activeProfilesByTaskId.values());
        let picked:
          | {
              readonly task: SessionTask;
              readonly approval: ContinuousTaskApprovalSnapshot;
              readonly profile: TaskConcurrencyProfile;
            }
          | undefined;

        for (const task of readyTasks) {
          if (cont.claimedTaskIds.has(task.id)) continue;
          if (this.runningTaskOwnerById.has(task.id)) continue;
          const approval = cont.approvedByTaskId.get(task.id);
          if (!approval) continue;

          if (cont.claimedTaskIds.size >= cont.maxTasksBudget) {
            cont.stopDispatchingReason = 'budget_exhausted';
            break;
          }

          const profile = cont.classifyTask(task);
          // Write tasks and unclear-scope tasks execute exclusively; independent read-only tasks may backfill
          if (!profile.isReadOnly && activeProfiles.length > 0) continue;
          if (cont.hasConflict(profile, activeProfiles)) continue;

          picked = { task, approval, profile };
          break;
        }

        if (!picked || cont.stopDispatchingReason) break;

        const claimRes = cont.claimTaskInStore(
          picked.task,
          picked.approval,
          state.graphVersion,
          entry.runId,
        );
        if (!claimRes.claimed) {
          if (claimRes.reason === 'lease_lost') {
            cont.stopDispatchingReason = 'lease_lost';
            break;
          }
          if (claimRes.reason === 'session_paused') {
            cont.stopDispatchingReason = 'paused';
            cont.sessionPaused = true;
            if (claimRes.detail) cont.pauseReason = claimRes.detail;
            break;
          }
          if (claimRes.reason === 'snapshot_stale') {
            // Re-read fresh snapshot on next coalesced pass
            cont.pumpPending = true;
            break;
          }
          if (claimRes.reason === 'permission_denied') {
            cont.approvedByTaskId.delete(picked.task.id);
            continue;
          }
          // already_started / not_ready -> skip this candidate and re-evaluate
          cont.pumpPending = true;
          break;
        }

        if (!this.claimTaskOwner(claimRes.task.id, entry.runId)) {
          continue;
        }

        const taskKey = claimRes.task.key ?? claimRes.task.id;
        cont.claimedTaskIds.add(claimRes.task.id);
        cont.claimedKeysById.set(claimRes.task.id, taskKey);
        cont.runningTaskIds.add(claimRes.task.id);
        cont.activeProfilesByTaskId.set(claimRes.task.id, picked.profile);
        cont.activeComputeCount += 1;
        entry.targetTaskIds.push(claimRes.task.id);
        entry.targetKeys.push(taskKey);
        entry.startedTaskIds.add(claimRes.task.id);
        launchedInPass = true;

        this.launchContinuousTaskExecution(entry, claimRes);
      }
    }

    // 4. Refresh diagnostics
    const latestState = launchedInPass ? cont.inspectState() : state;
    cont.lastGraphVersion = latestState.graphVersion;
    const diag = this.computeContinuousDiagnostics(entry, latestState);
    cont.awaitingAuthorizationKeys = diag.awaitingAuthorizationKeys;
    cont.blockedReasons = diag.blockedReasons;

    // 5. Finalize when idle (zero active / approval-yielding workers) and no pending events
    if (cont.runningTaskIds.size === 0 && !launchedInPass && !cont.pumpPending) {
      const finalCheck = cont.inspectState();
      cont.lastGraphVersion = finalCheck.graphVersion;
      this.invalidateStaleContinuousApprovals(cont, finalCheck.allTasks);

      // Re-check once inside the same serialized section in case an approved task just became ready
      const finalKeyed = finalCheck.allTasks.filter(
        (t) => Boolean(t.key) && t.taskKind !== 'proposal',
      );
      const hasApprovedReady =
        !cont.stopDispatchingReason &&
        !entry.controller.signal.aborted &&
        finalCheck.leaseValid &&
        finalCheck.sessionStatus !== 'paused' &&
        finalCheck.sessionStatus !== 'cancelled' &&
        getRunnableSessionTasks(finalKeyed).some(
          (t) =>
            !isSessionTaskBlockedByFailure(t, finalKeyed) &&
            (!finalCheck.isTaskGovernanceRunnable ||
              finalCheck.isTaskGovernanceRunnable(t, finalCheck.allTasks).runnable) &&
            cont.approvedByTaskId.has(t.id) &&
            !cont.claimedTaskIds.has(t.id) &&
            !this.runningTaskOwnerById.has(t.id),
        );

      if (hasApprovedReady) {
        cont.pumpPending = true;
        return;
      }

      const finalDiag = this.computeContinuousDiagnostics(entry, finalCheck);
      cont.awaitingAuthorizationKeys = finalDiag.awaitingAuthorizationKeys;
      cont.blockedReasons = finalDiag.blockedReasons;

      const pendingProposalsCount = finalCheck.allTasks.filter((t) =>
        isPendingWorkerProposal(t),
      ).length;
      const stopReason = this.resolveContinuousStopReason(
        entry,
        finalCheck,
        finalDiag.awaitingAuthorizationKeys,
        finalDiag.remainingCount,
        pendingProposalsCount,
      );
      this.finalizeContinuousEntry(entry, stopReason);
    }
  }

  private launchContinuousTaskExecution(
    entry: ManagedDispatch,
    claimed: Extract<ContinuousClaimTaskResult, { readonly claimed: true }>,
  ): void {
    const cont = entry.continuous!;
    const taskId = claimed.task.id;
    const taskKey = claimed.task.key ?? taskId;
    const myRunId = entry.runId;
    let holdingComputePermit = true;

    const onApprovalYield = (): void => {
      if (entry.status !== 'running' || !holdingComputePermit) return;
      holdingComputePermit = false;
      cont.activeComputeCount = Math.max(0, cont.activeComputeCount - 1);
      entry.approvalYieldedTaskIds.add(taskId);
      // Retain runningTaskIds, claimedTaskIds, runningTaskOwnerById, and activeProfilesByTaskId
      // while allowing independent read-only backfill into the freed compute slot.
      queueMicrotask(() => this.pumpContinuous(entry));
    };

    const onApprovalResume = async (): Promise<boolean> => {
      const granted = await new Promise<boolean>((resolve) => {
        if (entry.controller.signal.aborted || entry.status !== 'running') {
          resolve(false);
          return;
        }
        if (cont.activeComputeCount < cont.concurrency) {
          cont.activeComputeCount += 1;
          resolve(true);
          return;
        }
        cont.resumePermitWaiters.push(resolve);
      });
      entry.approvalYieldedTaskIds.delete(taskId);
      if (granted) {
        holdingComputePermit = true;
      }
      return granted;
    };

    void Promise.resolve()
      .then(() =>
        cont.executeClaimedTask({
          runId: myRunId,
          task: claimed.task,
          priorAttempts: claimed.priorAttempts,
          attemptNumber: claimed.attemptNumber,
          reusedFromKeys: claimed.reusedFromKeys,
          ...(claimed.contextReuseDecision !== undefined
            ? { contextReuseDecision: claimed.contextReuseDecision }
            : {}),
          signal: entry.controller.signal,
          onApprovalYield,
          onApprovalResume,
        }),
      )
      .then(
        (res) => {
          if (res.report) {
            cont.executedReports.push(res.report);
          }
          if (res.leaseLost) {
            cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'lease_lost';
          }
          if (res.report?.status === 'blocked') {
            entry.settledBlockedKeys.add(taskKey);
          } else if (res.outcome === 'done') {
            entry.settledCompletedKeys.add(taskKey);
          } else if (res.outcome === 'failed') {
            entry.settledFailedKeys.add(taskKey);
            cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'failed';
          } else if (res.outcome === 'cancelled') {
            cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'cancelled';
          }
          if (res.sessionPaused) {
            cont.sessionPaused = true;
            if (res.pauseReason) cont.pauseReason = res.pauseReason;
            cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'paused';
          }
        },
        (err: unknown) => {
          entry.settledFailedKeys.add(taskKey);
          cont.stopDispatchingReason = cont.stopDispatchingReason ?? 'failed';
          entry.error = entry.error ?? (err instanceof Error ? err.message : String(err));
        },
      )
      .finally(() => {
        // Ownership-verified release: never clear another run's claim!
        this.releaseTaskOwner(taskId, myRunId);
        cont.runningTaskIds.delete(taskId);
        cont.settledTaskIds.add(taskId);
        cont.activeProfilesByTaskId.delete(taskId);
        entry.approvalYieldedTaskIds.delete(taskId);
        if (holdingComputePermit) {
          holdingComputePermit = false;
          cont.activeComputeCount = Math.max(0, cont.activeComputeCount - 1);
        }
        this.notifyAnyWaiters(entry);
        this.pumpContinuous(entry);
      });
  }

  private resolveContinuousStopReason(
    entry: ManagedDispatch,
    state: ContinuousSchedulerInspectResult,
    awaitingAuthorizationKeys: readonly string[],
    remainingCount: number,
    pendingProposalsCount: number,
  ): ContinuousStopReason {
    const cont = entry.continuous!;
    if (cont.stopDispatchingReason === 'cancelled' || entry.controller.signal.aborted) {
      return 'cancelled';
    }
    if (cont.stopDispatchingReason === 'lease_lost' || !state.leaseValid) {
      return 'lease_lost';
    }
    if (cont.stopDispatchingReason === 'paused' || state.sessionStatus === 'paused') {
      return 'paused';
    }
    if (cont.stopDispatchingReason === 'failed' || entry.settledFailedKeys.size > 0) {
      return 'failed';
    }
    if (cont.stopDispatchingReason === 'budget_exhausted') {
      return 'budget_exhausted';
    }
    if (awaitingAuthorizationKeys.length > 0) {
      return 'needs_authorization';
    }
    if (remainingCount > 0 || pendingProposalsCount > 0) {
      return 'blocked';
    }
    return 'completed';
  }

  private finalizeContinuousEntry(
    entry: ManagedDispatch,
    stopReason: ContinuousStopReason,
  ): void {
    const cont = entry.continuous!;
    if (entry.status === 'completed') return;
    cont.stopReason = stopReason;

    while (cont.resumePermitWaiters.length > 0) {
      cont.resumePermitWaiters.shift()!(false);
    }
    for (const taskId of cont.runningTaskIds) {
      this.releaseTaskOwner(taskId, entry.runId);
    }
    cont.runningTaskIds.clear();
    cont.activeProfilesByTaskId.clear();
    entry.approvalYieldedTaskIds.clear();

    if (cont.buildWaveResult) {
      entry.waveResult = cont.buildWaveResult({
        runId: entry.runId,
        executed: cont.executedReports,
        failedKeys: Array.from(entry.settledFailedKeys),
        stopReason,
        ...(cont.sessionPaused ? { sessionPaused: true } : {}),
        ...(cont.pauseReason ? { pauseReason: cont.pauseReason } : {}),
      });
    }

    entry.status = 'completed';
    entry.finishedAt = Date.now();
    this.cleanupSessionControllerIfIdle(entry.workSessionId);
    this.notifyAnyWaiters(entry);
    this.notifyCompletionListeners(entry);
    entry.resolveDone();
    this.pruneCompletedHistory();
  }

  private buildContinuousDispatchResult(
    entry: ManagedDispatch,
    expanded: boolean,
  ): TaskDispatchResult {
    const cont = entry.continuous!;
    const state = cont.inspectState();
    const diag = this.computeContinuousDiagnostics(entry, state);
    const inProgressKeys = this.getRunningKeysForEntry(entry);
    const approvedKeys = this.getContinuousApprovedKeys(cont, state.allTasks);
    const waitingReason =
      entry.status === 'completed' && cont.stopReason
        ? cont.stopReason
        : diag.awaitingAuthorizationKeys.length > 0
          ? 'needs_authorization'
          : diag.blockedReasons[0]?.reason;

    return {
      runId: entry.runId,
      sessionCode: entry.sessionCode,
      mode: 'continuous',
      status: entry.status,
      dispatchedKeys: [...entry.targetKeys],
      alreadyRunningKeys: [],
      inProgressKeys,
      remainingCount: diag.remainingCount,
      nextRunnableKeys: diag.nextRunnableKeys,
      dynamicBackfill: true,
      graphVersion: state.graphVersion,
      approvedKeys,
      ...(diag.awaitingAuthorizationKeys.length > 0
        ? { awaitingAuthorizationKeys: diag.awaitingAuthorizationKeys }
        : {}),
      ...(cont.stopReason ? { stopReason: cont.stopReason } : {}),
      ...(diag.blockedReasons.length > 0 ? { blockedReasons: diag.blockedReasons } : {}),
      ...(waitingReason ? { waitingReason } : {}),
      ...(expanded ? { expanded: true } : {}),
    };
  }

  startDispatch(input: StartDispatchInput): TaskDispatchResult {
    const activeContinuousRunId = this.getActiveContinuousRunId(input.workSessionId);
    if (activeContinuousRunId) {
      throw new ContinuousDispatchError(
        'CONCURRENT_RUN_ACTIVE',
        `CONCURRENT_RUN_ACTIVE: WorkSession '${input.sessionCode}' has an active continuous dispatch (${activeContinuousRunId}). Expand it via task_dispatch({ mode: "continuous", runId: "${activeContinuousRunId}", ... }) or wait for it to finish.`,
        { activeRunId: activeContinuousRunId },
      );
    }

    if (input.targetTaskIds.length === 0) {
      const existingRunId = this.latestRunBySession.get(input.workSessionId);
      const hasRunning = input.alreadyRunningKeys.length > 0;
      return {
        runId: hasRunning && existingRunId ? existingRunId : createRunId(),
        sessionCode: input.sessionCode,
        mode: input.mode,
        status: hasRunning ? 'running' : input.remainingCount === 0 ? 'completed' : 'idle',
        dispatchedKeys: [],
        alreadyRunningKeys: [...input.alreadyRunningKeys],
        inProgressKeys: [...input.alreadyRunningKeys],
        remainingCount: input.remainingCount,
        nextRunnableKeys: [...input.nextRunnableKeys],
      };
    }

    const runId = createRunId();
    for (const taskId of input.targetTaskIds) {
      this.claimTaskOwner(taskId, runId);
    }

    // Session-level AbortController is strictly decoupled from caller MCP request signals.
    let controller = this.sessionControllers.get(input.workSessionId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.sessionControllers.set(input.workSessionId, controller);
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const entry: ManagedDispatch = {
      runId,
      workSessionId: input.workSessionId,
      sessionCode: input.sessionCode,
      mode: input.mode,
      targetTaskIds: [...input.targetTaskIds],
      targetKeys: [...input.targetKeys],
      startedTaskIds: new Set<string>(),
      backfilledKeys: new Set<string>(),
      approvalYieldedTaskIds: new Set<string>(),
      dynamicBackfill: Boolean(input.dynamicBackfill),
      controller,
      status: 'running',
      settledCompletedKeys: new Set<string>(),
      settledFailedKeys: new Set<string>(),
      settledBlockedKeys: new Set<string>(),
      startedAt: Date.now(),
      donePromise,
      resolveDone,
      anyWaiters: new Set<() => void>(),
      completionListeners: new Set<() => void>(),
      reportedCompletedKeys: new Set<string>(),
    };

    this.dispatches.set(runId, entry);
    this.latestRunBySession.set(input.workSessionId, runId);

    const controls: DynamicDispatchControls = {
      claimTask: (taskId, taskKey, claimOpts) => {
        if (entry.status !== 'running' || entry.controller.signal.aborted) {
          return false;
        }
        if (entry.startedTaskIds.has(taskId)) {
          return false;
        }
        const alreadyOwnedByThisRun = entry.targetTaskIds.includes(taskId);
        if (!alreadyOwnedByThisRun) {
          if (!this.claimTaskOwner(taskId, runId)) {
            return false;
          }
          entry.targetTaskIds.push(taskId);
          entry.targetKeys.push(taskKey);
        }
        entry.startedTaskIds.add(taskId);
        if (claimOpts?.isBackfill) {
          entry.backfilledKeys.add(taskKey);
        }
        return true;
      },
      setApprovalYield: (taskId, _taskKey, yielding) => {
        if (entry.status !== 'running') return;
        if (yielding) {
          entry.approvalYieldedTaskIds.add(taskId);
        } else {
          entry.approvalYieldedTaskIds.delete(taskId);
        }
      },
    };

    const onTaskSettled: TaskSettledCallback = (taskId, taskKey, outcome) => {
      this.releaseTaskOwner(taskId, runId);
      entry.approvalYieldedTaskIds.delete(taskId);
      if (outcome === 'done') {
        entry.settledCompletedKeys.add(taskKey);
      } else if (outcome === 'blocked') {
        entry.settledBlockedKeys.add(taskKey);
      } else {
        entry.settledFailedKeys.add(taskKey);
      }
      this.notifyAnyWaiters(entry);
    };

    void Promise.resolve()
      .then(() => input.execute(controller.signal, onTaskSettled, controls))
      .then(
        (waveResult) => {
          entry.waveResult = waveResult;
          for (const report of waveResult.executed) {
            const key = report.key ?? report.id;
            if (report.status === 'done') {
              entry.settledCompletedKeys.add(key);
            } else if (report.status === 'blocked') {
              entry.settledBlockedKeys.add(key);
            } else if (report.status === 'failed') {
              entry.settledFailedKeys.add(key);
            }
          }
          for (const fk of waveResult.failedKeys) {
            entry.settledFailedKeys.add(fk);
          }
        },
        (err: unknown) => {
          entry.error = err instanceof Error ? err.message : String(err);
        },
      )
      .finally(() => {
        for (const taskId of entry.targetTaskIds) {
          this.releaseTaskOwner(taskId, runId);
        }
        entry.approvalYieldedTaskIds.clear();
        entry.status = 'completed';
        entry.finishedAt = Date.now();
        this.cleanupSessionControllerIfIdle(entry.workSessionId);
        this.notifyAnyWaiters(entry);
        this.notifyCompletionListeners(entry);
        entry.resolveDone();
        this.pruneCompletedHistory();
      });

    const inProgressKeys = Array.from(
      new Set([...input.alreadyRunningKeys, ...input.targetKeys]),
    );
    return {
      runId,
      sessionCode: input.sessionCode,
      mode: input.mode,
      status: 'running',
      dispatchedKeys: [...input.targetKeys],
      alreadyRunningKeys: [...input.alreadyRunningKeys],
      inProgressKeys,
      remainingCount: input.remainingCount,
      nextRunnableKeys: [...input.nextRunnableKeys],
      ...(input.dynamicBackfill ? { dynamicBackfill: true } : {}),
    };
  }

  async waitForDispatch(input: WaitForDispatchInput): Promise<TaskWaitResult> {
    const requestedRunId = input.runId?.trim();
    const resolvedRunId =
      requestedRunId || this.latestRunBySession.get(input.workSessionId);

    if (!resolvedRunId) {
      const snapshot = input.buildSnapshot({
        runId: '',
        targetTaskIds: [],
        targetKeys: [],
        settledCompletedKeys: [],
        settledFailedKeys: [],
        settledBlockedKeys: [],
        runningTaskIds: this.getRunningTaskIdSet(input.workSessionId),
      });
      return {
        runId: '',
        sessionCode: input.sessionCode,
        status: 'completed',
        timedOut: false,
        completedKeys: snapshot.completedKeys,
        runningKeys: snapshot.runningKeys,
        failedKeys: snapshot.failedKeys,
        ...(snapshot.blockedKeys && snapshot.blockedKeys.length > 0
          ? { blockedKeys: snapshot.blockedKeys }
          : {}),
        remainingTasks: snapshot.remainingTasks,
        nextRunnableKeys: snapshot.nextRunnableKeys,
      };
    }

    const entry = this.dispatches.get(resolvedRunId);
    if (!entry || entry.workSessionId !== input.workSessionId) {
      throw new Error(
        `Dispatch run '${resolvedRunId}' not found for session '${input.sessionCode}'.`,
      );
    }

    const makeResult = (opts: {
      timedOut: boolean;
      cancelledWait?: boolean;
    }): TaskWaitResult => {
      const snapshot = input.buildSnapshot({
        runId: entry.runId,
        targetTaskIds: entry.targetTaskIds,
        targetKeys: entry.targetKeys,
        settledCompletedKeys: Array.from(entry.settledCompletedKeys),
        settledFailedKeys: Array.from(entry.settledFailedKeys),
        settledBlockedKeys: Array.from(entry.settledBlockedKeys),
        runningTaskIds: this.getRunningTaskIdSet(entry.workSessionId),
      });
      const isRunning = entry.status === 'running';
      let continuousFields: Partial<TaskWaitResult> = {};
      if (entry.continuous) {
        const state = entry.continuous.inspectState();
        const diag = this.computeContinuousDiagnostics(entry, state);
        const approvedKeys = this.getContinuousApprovedKeys(entry.continuous, state.allTasks);
        continuousFields = {
          graphVersion: state.graphVersion,
          approvedKeys,
          awaitingAuthorizationKeys: diag.awaitingAuthorizationKeys,
          ...(entry.continuous.stopReason ? { stopReason: entry.continuous.stopReason } : {}),
          ...(diag.blockedReasons.length > 0 ? { blockedReasons: diag.blockedReasons } : {}),
        };
      }
      return {
        runId: entry.runId,
        sessionCode: input.sessionCode,
        status: entry.status,
        timedOut: opts.timedOut,
        ...(opts.cancelledWait ? { cancelledWait: true } : {}),
        completedKeys: snapshot.completedKeys,
        runningKeys: snapshot.runningKeys,
        failedKeys: snapshot.failedKeys,
        ...(snapshot.blockedKeys && snapshot.blockedKeys.length > 0
          ? { blockedKeys: snapshot.blockedKeys }
          : {}),
        ...(entry.waveResult ? { waveResult: entry.waveResult } : {}),
        remainingTasks: snapshot.remainingTasks,
        nextRunnableKeys: snapshot.nextRunnableKeys,
        ...continuousFields,
        ...(isRunning ? { hint: STILL_RUNNING_HINT } : {}),
      };
    };

    if (entry.status === 'completed') {
      return makeResult({ timedOut: false });
    }
    if (input.signal?.aborted) {
      return makeResult({ timedOut: false, cancelledWait: true });
    }

    const maxWaitMs = clampWaitMs(input.maxWaitMs);
    const waitFor = input.waitFor ?? 'all';

    type WaitOutcome = 'done' | 'any_settled' | 'timeout' | 'cancelled';
    const outcome = await new Promise<WaitOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let anyWaiter: (() => void) | undefined;
      const onAbort = (): void => {
        finish('cancelled');
      };
      const finish = (result: WaitOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (anyWaiter) entry.anyWaiters.delete(anyWaiter);
        input.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      if (entry.status === 'completed') {
        finish('done');
        return;
      }
      if (input.signal?.aborted) {
        finish('cancelled');
        return;
      }

      void entry.donePromise.then(() => finish('done'));

      if (waitFor === 'any') {
        anyWaiter = () => finish('any_settled');
        entry.anyWaiters.add(anyWaiter);
      }

      timer = setTimeout(() => finish('timeout'), maxWaitMs);
      timer.unref?.();

      input.signal?.addEventListener('abort', onAbort, { once: true });
    });

    // Timeout or caller abort only detaches this waiter; background workers keep running.
    if (outcome === 'timeout' && entry.status === 'running') {
      return makeResult({ timedOut: true });
    }
    if (outcome === 'cancelled' && entry.status === 'running') {
      return makeResult({ timedOut: false, cancelledWait: true });
    }
    return makeResult({ timedOut: false });
  }

  cancelSession(workSessionId: string): void {
    this.clearYieldWait(workSessionId);
    const controller = this.sessionControllers.get(workSessionId);
    if (controller) {
      this.sessionControllers.delete(workSessionId);
      if (!controller.signal.aborted) {
        controller.abort(new Error(`Session ${workSessionId} dispatch cancelled`));
      }
    }
    for (const entry of this.dispatches.values()) {
      if (entry.workSessionId !== workSessionId) continue;
      if (entry.continuous && entry.status === 'running') {
        entry.continuous.stopDispatchingReason =
          entry.continuous.stopDispatchingReason ?? 'cancelled';
        while (entry.continuous.resumePermitWaiters.length > 0) {
          entry.continuous.resumePermitWaiters.shift()!(false);
        }
      }
      if (entry.status === 'running' && !entry.controller.signal.aborted) {
        entry.controller.abort(new Error(`Session ${workSessionId} dispatch cancelled`));
      }
      for (const taskId of entry.targetTaskIds) {
        this.releaseTaskOwner(taskId, entry.runId);
      }
      if (entry.continuous && entry.status === 'running' && entry.continuous.runningTaskIds.size === 0) {
        this.finalizeContinuousEntry(entry, 'cancelled');
      }
    }
  }

  close(): void {
    for (const wsId of Array.from(this.yieldWaitBySession.keys())) {
      this.clearYieldWait(wsId);
    }
    this.activeRunnerTurnBySession.clear();
    for (const controller of this.sessionControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(new Error('TaskDispatchManager closed'));
      }
    }
    this.sessionControllers.clear();
    for (const entry of this.dispatches.values()) {
      if (entry.status === 'running') {
        if (entry.continuous) {
          entry.continuous.stopDispatchingReason =
            entry.continuous.stopDispatchingReason ?? 'cancelled';
          entry.continuous.stopReason = entry.continuous.stopReason ?? 'cancelled';
          while (entry.continuous.resumePermitWaiters.length > 0) {
            entry.continuous.resumePermitWaiters.shift()!(false);
          }
          entry.continuous.runningTaskIds.clear();
          entry.continuous.activeProfilesByTaskId.clear();
        }
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new Error('TaskDispatchManager closed'));
        }
        entry.status = 'completed';
        entry.finishedAt = Date.now();
        this.notifyAnyWaiters(entry);
        this.notifyCompletionListeners(entry);
        entry.resolveDone();
      }
    }
    this.runningTaskOwnerById.clear();
    this.dispatches.clear();
    this.latestRunBySession.clear();
    this.retryIdempotency.clear();
    this.consumedYieldWakeupKeys.clear();
  }

  getActiveRunIdForTask(workSessionId: string, taskId: string): string | undefined {
    const ownerRunId = this.runningTaskOwnerById.get(taskId);
    if (ownerRunId) {
      const owner = this.dispatches.get(ownerRunId);
      if (owner && owner.workSessionId === workSessionId && owner.status === 'running') {
        return ownerRunId;
      }
    }
    for (const entry of this.dispatches.values()) {
      if (
        entry.workSessionId === workSessionId &&
        entry.status === 'running' &&
        !entry.continuous &&
        entry.targetTaskIds.includes(taskId)
      ) {
        return entry.runId;
      }
    }
    return undefined;
  }

  getDispatchStatus(runId: string): 'running' | 'completed' | undefined {
    return this.dispatches.get(runId)?.status;
  }

  lookupRetryIdempotency(
    workSessionId: string,
    taskId: string,
    requestId: string,
  ):
    | {
        readonly record: RetryIdempotencyRecord;
        readonly dispatchStatus: 'running' | 'completed' | undefined;
      }
    | undefined {
    const key = retryIdempotencyKey(workSessionId, taskId, requestId);
    const record = this.retryIdempotency.get(key);
    if (!record) return undefined;
    return {
      record,
      dispatchStatus: this.dispatches.get(record.runId)?.status,
    };
  }

  recordRetryIdempotency(record: RetryIdempotencyRecord): void {
    const key = retryIdempotencyKey(record.workSessionId, record.taskId, record.requestId);
    this.retryIdempotency.set(key, record);
    if (this.retryIdempotency.size > MAX_RETRY_IDEMPOTENCY_RECORDS) {
      for (const [k, existing] of this.retryIdempotency) {
        if (this.retryIdempotency.size <= MAX_RETRY_IDEMPOTENCY_RECORDS) break;
        const status = this.dispatches.get(existing.runId)?.status;
        if (status !== 'running') {
          this.retryIdempotency.delete(k);
        }
      }
    }
  }

  setActiveRunnerTurn(workSessionId: string, turnSeq: number): void {
    this.activeRunnerTurnBySession.set(workSessionId, turnSeq);
  }

  clearActiveRunnerTurn(workSessionId: string, turnSeq?: number): void {
    if (turnSeq === undefined || this.activeRunnerTurnBySession.get(workSessionId) === turnSeq) {
      this.activeRunnerTurnBySession.delete(workSessionId);
    }
  }

  getActiveRunnerTurn(workSessionId: string): number | undefined {
    return this.activeRunnerTurnBySession.get(workSessionId);
  }

  getRunningDispatchIds(workSessionId: string): string[] {
    const ids: string[] = [];
    for (const entry of this.dispatches.values()) {
      if (entry.workSessionId === workSessionId && entry.status === 'running') {
        ids.push(entry.runId);
      }
    }
    return ids;
  }

  getRunningWorkSessionIds(): string[] {
    const ids = new Set<string>();
    for (const entry of this.dispatches.values()) {
      if (entry.status === 'running') {
        ids.add(entry.workSessionId);
      }
    }
    return Array.from(ids);
  }

  /**
   * Subscribes to dispatch completion with strict subscribe-before-read semantics:
   * the listener is registered before reading `entry.status === 'completed'`, so a dispatch
   * that completed before registration invokes the listener immediately (at most once).
   * Rejects invalid or cross-session `runId`.
   */
  subscribeCompletion(
    workSessionId: string,
    sessionCode: string,
    runId: string,
    onCompleted: () => void,
  ): () => void {
    const entry = this.dispatches.get(runId);
    if (!entry || entry.workSessionId !== workSessionId) {
      throw new Error(`Dispatch run '${runId}' not found for session '${sessionCode}'.`);
    }
    let fired = false;
    const wrapped = (): void => {
      if (fired) return;
      fired = true;
      entry.completionListeners.delete(wrapped);
      onCompleted();
    };
    // Subscribe BEFORE reading terminal state
    entry.completionListeners.add(wrapped);
    if (entry.status === 'completed') {
      wrapped();
    }
    return () => {
      fired = true;
      entry.completionListeners.delete(wrapped);
    };
  }

  /**
   * Registers a one-shot yield wait entry keyed by `(workSessionId, runId, turnSeq)` (max 1 per session).
   * Rejects invalid or cross-session `runId` by throwing an Error.
   */
  registerYieldWait(input: {
    readonly workSessionId: string;
    readonly sessionCode: string;
    readonly runId?: string;
    readonly waitFor?: 'all' | 'any';
    /** When true (default), returns `{ accepted: false, reason: 'already_completed' }` if dispatch already settled so caller can return results immediately. */
    readonly rejectIfAlreadyCompleted?: boolean;
  }): RegisterYieldWaitResult {
    const runId = input.runId?.trim();
    if (!runId) {
      return { accepted: false, reason: 'missing_run_id' };
    }
    const entry = this.dispatches.get(runId);
    if (!entry || entry.workSessionId !== input.workSessionId) {
      throw new Error(
        `Dispatch run '${runId}' not found for session '${input.sessionCode}'.`,
      );
    }
    if ((input.waitFor ?? 'all') !== 'all') {
      return { accepted: false, reason: 'wait_for_any' };
    }
    const turnSeq = this.activeRunnerTurnBySession.get(input.workSessionId);
    if (turnSeq === undefined) {
      return { accepted: false, reason: 'no_active_runner_turn' };
    }
    const runningIds = this.getRunningDispatchIds(input.workSessionId);
    if (runningIds.some((id) => id !== runId)) {
      return { accepted: false, reason: 'multiple_active_batches' };
    }

    const wakeupKey = yieldWakeupKey(input.workSessionId, runId, turnSeq);
    if (input.rejectIfAlreadyCompleted !== false && this.consumedYieldWakeupKeys.has(wakeupKey)) {
      return { accepted: false, reason: 'yield_already_consumed' };
    }

    const existing = this.yieldWaitBySession.get(input.workSessionId);
    if (existing && !existing.consumed) {
      if (existing.runId === runId && existing.turnSeq === turnSeq) {
        return {
          accepted: true,
          alreadyRegistered: true,
          entry: this.toPublicYieldWait(existing),
          runningKeys: this.getRunningKeysForEntry(entry),
        };
      }
      return { accepted: false, reason: 'yield_already_registered' };
    }

    if (input.rejectIfAlreadyCompleted !== false && entry.status === 'completed') {
      return { accepted: false, reason: 'already_completed' };
    }

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const reg: InternalYieldWaitEntry = {
      workSessionId: input.workSessionId,
      runId,
      turnSeq,
      registeredAt: Date.now(),
      settled: false,
      consumed: false,
      settledPromise,
      resolveSettled,
      unsubscribe: () => {},
    };

    const markSettled = (): void => {
      if (reg.settled) return;
      reg.settled = true;
      reg.resolveSettled();
    };

    // Subscribe BEFORE re-checking terminal state so completion-before-register is never missed.
    this.yieldWaitBySession.set(input.workSessionId, reg);
    reg.unsubscribe = this.subscribeCompletion(
      input.workSessionId,
      input.sessionCode,
      runId,
      markSettled,
    );

    return {
      accepted: true,
      entry: this.toPublicYieldWait(reg),
      runningKeys: this.getRunningKeysForEntry(entry),
    };
  }

  getPendingYieldWait(workSessionId: string, turnSeq?: number): PendingYieldWait | undefined {
    const reg = this.yieldWaitBySession.get(workSessionId);
    if (!reg || reg.consumed) return undefined;
    if (turnSeq !== undefined && reg.turnSeq !== turnSeq) return undefined;
    return this.toPublicYieldWait(reg);
  }

  /**
   * Atomically consumes a pending yield wait registration (at most once per `(workSessionId, runId, turnSeq)`)
   * and detaches its listener.
   */
  consumeYieldWait(
    workSessionId: string,
    turnSeq?: number,
    runId?: string,
  ): PendingYieldWait | undefined {
    const reg = this.yieldWaitBySession.get(workSessionId);
    if (!reg || reg.consumed) return undefined;
    if (turnSeq !== undefined && reg.turnSeq !== turnSeq) return undefined;
    if (runId !== undefined && reg.runId !== runId) return undefined;
    const wakeupKey = yieldWakeupKey(reg.workSessionId, reg.runId, reg.turnSeq);
    if (this.consumedYieldWakeupKeys.has(wakeupKey)) {
      reg.consumed = true;
      this.yieldWaitBySession.delete(workSessionId);
      reg.unsubscribe();
      return undefined;
    }
    this.consumedYieldWakeupKeys.add(wakeupKey);
    if (this.consumedYieldWakeupKeys.size > MAX_CONSUMED_YIELD_WAKEUP_KEYS) {
      const oldest = this.consumedYieldWakeupKeys.values().next().value;
      if (oldest !== undefined) {
        this.consumedYieldWakeupKeys.delete(oldest);
      }
    }
    reg.consumed = true;
    this.yieldWaitBySession.delete(workSessionId);
    reg.unsubscribe();
    return this.toPublicYieldWait(reg);
  }

  clearYieldWait(workSessionId: string): void {
    const reg = this.yieldWaitBySession.get(workSessionId);
    if (!reg) return;
    reg.consumed = true;
    this.yieldWaitBySession.delete(workSessionId);
    reg.unsubscribe();
    // Unblock any runner awaiting settledPromise so pause/cancel never hangs waiting on a cleared yield.
    reg.resolveSettled();
  }

  getActiveCompletionListenerCount(runId: string): number {
    return this.dispatches.get(runId)?.completionListeners.size ?? 0;
  }

  getReportedCompletedKeys(runId: string): Set<string> | undefined {
    return this.dispatches.get(runId)?.reportedCompletedKeys;
  }

  getBackfilledKeys(runId: string): string[] {
    const entry = this.dispatches.get(runId);
    return entry ? Array.from(entry.backfilledKeys) : [];
  }

  getApprovalYieldedTaskIds(runId: string): string[] {
    const entry = this.dispatches.get(runId);
    return entry ? Array.from(entry.approvalYieldedTaskIds) : [];
  }

  private toPublicYieldWait(reg: InternalYieldWaitEntry): PendingYieldWait {
    return {
      workSessionId: reg.workSessionId,
      runId: reg.runId,
      turnSeq: reg.turnSeq,
      registeredAt: reg.registeredAt,
      settledPromise: reg.settledPromise,
      isSettled: () => reg.settled,
      isConsumed: () => reg.consumed,
    };
  }

  private getRunningKeysForEntry(entry: ManagedDispatch): string[] {
    const keys: string[] = [];
    for (let i = 0; i < entry.targetTaskIds.length; i += 1) {
      const id = entry.targetTaskIds[i]!;
      const key = entry.targetKeys[i] ?? id;
      if (this.runningTaskOwnerById.get(id) === entry.runId) {
        keys.push(key);
      }
    }
    return keys;
  }

  private notifyCompletionListeners(entry: ManagedDispatch): void {
    if (entry.completionListeners.size === 0) return;
    const listeners = Array.from(entry.completionListeners);
    entry.completionListeners.clear();
    for (const notify of listeners) {
      try {
        notify();
      } catch {
        // Isolate listener failures from dispatch lifecycle
      }
    }
  }

  isTaskRunning(taskId: string): boolean {
    return this.runningTaskOwnerById.has(taskId);
  }

  getRunningTaskIds(workSessionId: string): string[] {
    return Array.from(this.getRunningTaskIdSet(workSessionId));
  }

  private getRunningTaskIdSet(workSessionId: string): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const entry of this.dispatches.values()) {
      if (entry.workSessionId !== workSessionId || entry.status !== 'running') continue;
      for (const taskId of entry.targetTaskIds) {
        if (this.runningTaskOwnerById.get(taskId) === entry.runId) {
          ids.add(taskId);
        }
      }
    }
    return ids;
  }

  private notifyAnyWaiters(entry: ManagedDispatch): void {
    if (entry.anyWaiters.size === 0) return;
    const waiters = Array.from(entry.anyWaiters);
    entry.anyWaiters.clear();
    for (const notify of waiters) {
      notify();
    }
  }

  private cleanupSessionControllerIfIdle(workSessionId: string): void {
    for (const entry of this.dispatches.values()) {
      if (entry.workSessionId === workSessionId && entry.status === 'running') {
        return;
      }
    }
    this.sessionControllers.delete(workSessionId);
  }

  private pruneCompletedHistory(): void {
    if (this.dispatches.size <= MAX_COMPLETED_HISTORY) return;
    const pinnedRunIds = new Set<string>(this.latestRunBySession.values());
    for (const record of this.retryIdempotency.values()) {
      pinnedRunIds.add(record.runId);
    }
    for (const [runId, entry] of this.dispatches) {
      if (this.dispatches.size <= MAX_COMPLETED_HISTORY) break;
      if (entry.status === 'completed' && !pinnedRunIds.has(runId)) {
        this.dispatches.delete(runId);
      }
    }
  }
}

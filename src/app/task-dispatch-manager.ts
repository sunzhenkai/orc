import crypto from 'node:crypto';
import type {
  TaskPendingApprovalInfo,
  TaskWaveRemainingTaskSummary,
  TaskWaveResult,
} from './session-task-service.js';

export type TaskWaveRunResult = TaskWaveResult;
export type TaskDispatchMode = 'next_wave' | 'single' | 'batch' | 'all';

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
}

export interface TaskWaitOptions {
  readonly runId?: string;
  readonly maxWaitMs?: number;
  readonly waitFor?: 'all' | 'any';
  readonly signal?: AbortSignal;
}

export interface CompactTaskCompletedDeltaItem {
  readonly key: string;
  readonly status: 'done' | 'failed';
  readonly summary?: string;
  readonly artifacts?: readonly string[];
  readonly error?: string;
  readonly attempts?: number;
  readonly remainingRetries?: number;
}

export interface CompactTaskWaitResult {
  readonly runId: string;
  readonly status: 'running' | 'completed';
  readonly timedOut: boolean;
  readonly cancelledWait?: boolean;
  readonly runningKeys?: readonly string[];
  readonly waitingApprovalTasks?: readonly {
    readonly key: string;
    readonly title: string;
    readonly pendingApproval?: TaskPendingApprovalInfo;
  }[];
  readonly failedKeys: readonly string[];
  readonly blockedKeys: readonly string[];
  readonly completed: readonly CompactTaskCompletedDeltaItem[];
  readonly nextRunnableKeys?: readonly string[];
  readonly remainingCount?: number;
  readonly sessionPaused?: boolean;
  readonly pauseReason?: string;
  readonly pendingProposals?: readonly { readonly id: string; readonly title: string }[];
  readonly hint?: string;
}

export interface YieldWaitAcceptedResult {
  readonly yieldAccepted: true;
  readonly runId: string;
  readonly status: 'running';
  readonly runningKeys: readonly string[];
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
        | 'yield_already_registered';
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
  readonly waveResult?: TaskWaveRunResult;
  readonly remainingTasks: readonly TaskWaveRemainingTaskSummary[];
  readonly nextRunnableKeys: readonly string[];
  readonly hint?: string;
}

export type TaskSettledCallback = (
  taskId: string,
  taskKey: string,
  outcome: 'done' | 'failed',
) => void;

export interface StartDispatchInput {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly mode: TaskDispatchMode;
  readonly targetTaskIds: readonly string[];
  readonly targetKeys: readonly string[];
  readonly alreadyRunningKeys: readonly string[];
  readonly remainingCount: number;
  readonly nextRunnableKeys: readonly string[];
  readonly execute: (
    signal: AbortSignal,
    onTaskSettled: TaskSettledCallback,
  ) => Promise<TaskWaveRunResult>;
}

export interface ManagedDispatchSnapshotContext {
  readonly runId: string;
  readonly targetTaskIds: readonly string[];
  readonly targetKeys: readonly string[];
  readonly settledCompletedKeys: readonly string[];
  readonly settledFailedKeys: readonly string[];
  readonly runningTaskIds: ReadonlySet<string>;
}

export interface DispatchWaitSnapshot {
  readonly completedKeys: readonly string[];
  readonly runningKeys: readonly string[];
  readonly failedKeys: readonly string[];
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

interface ManagedDispatch {
  readonly runId: string;
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly mode: TaskDispatchMode;
  readonly targetTaskIds: readonly string[];
  readonly targetKeys: readonly string[];
  readonly controller: AbortController;
  status: 'running' | 'completed';
  waveResult?: TaskWaveRunResult;
  error?: string;
  readonly settledCompletedKeys: Set<string>;
  readonly settledFailedKeys: Set<string>;
  readonly startedAt: number;
  finishedAt?: number;
  readonly donePromise: Promise<void>;
  readonly resolveDone: () => void;
  readonly anyWaiters: Set<() => void>;
  readonly completionListeners: Set<() => void>;
  readonly reportedCompletedKeys: Set<string>;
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
const STILL_RUNNING_HINT =
  'Workers are still running in background; call task_wait again to continue waiting.';

function createRunId(): string {
  return `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function clampWaitMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_WAIT_MS;
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.trunc(value)));
}

export class TaskDispatchManager {
  private readonly dispatches = new Map<string, ManagedDispatch>();
  private readonly runningTaskIds = new Set<string>();
  private readonly sessionControllers = new Map<string, AbortController>();
  private readonly latestRunBySession = new Map<string, string>();
  private readonly activeRunnerTurnBySession = new Map<string, number>();
  private readonly yieldWaitBySession = new Map<string, InternalYieldWaitEntry>();

  startDispatch(input: StartDispatchInput): TaskDispatchResult {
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
      this.runningTaskIds.add(taskId);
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
      controller,
      status: 'running',
      settledCompletedKeys: new Set<string>(),
      settledFailedKeys: new Set<string>(),
      startedAt: Date.now(),
      donePromise,
      resolveDone,
      anyWaiters: new Set<() => void>(),
      completionListeners: new Set<() => void>(),
      reportedCompletedKeys: new Set<string>(),
    };

    this.dispatches.set(runId, entry);
    this.latestRunBySession.set(input.workSessionId, runId);

    const onTaskSettled: TaskSettledCallback = (taskId, taskKey, outcome) => {
      this.runningTaskIds.delete(taskId);
      if (outcome === 'done') {
        entry.settledCompletedKeys.add(taskKey);
      } else {
        entry.settledFailedKeys.add(taskKey);
      }
      this.notifyAnyWaiters(entry);
    };

    void Promise.resolve()
      .then(() => input.execute(controller.signal, onTaskSettled))
      .then(
        (waveResult) => {
          entry.waveResult = waveResult;
          for (const report of waveResult.executed) {
            const key = report.key ?? report.id;
            if (report.status === 'done') {
              entry.settledCompletedKeys.add(key);
            } else if (report.status === 'failed') {
              entry.settledFailedKeys.add(key);
            }
          }
        },
        (err: unknown) => {
          entry.error = err instanceof Error ? err.message : String(err);
        },
      )
      .finally(() => {
        for (const taskId of entry.targetTaskIds) {
          this.runningTaskIds.delete(taskId);
        }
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
        runningTaskIds: this.getRunningTaskIdSet(entry.workSessionId),
      });
      const isRunning = entry.status === 'running';
      return {
        runId: entry.runId,
        sessionCode: input.sessionCode,
        status: entry.status,
        timedOut: opts.timedOut,
        ...(opts.cancelledWait ? { cancelledWait: true } : {}),
        completedKeys: snapshot.completedKeys,
        runningKeys: snapshot.runningKeys,
        failedKeys: snapshot.failedKeys,
        ...(entry.waveResult ? { waveResult: entry.waveResult } : {}),
        remainingTasks: snapshot.remainingTasks,
        nextRunnableKeys: snapshot.nextRunnableKeys,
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
      if (entry.status === 'running' && !entry.controller.signal.aborted) {
        entry.controller.abort(new Error(`Session ${workSessionId} dispatch cancelled`));
      }
      for (const taskId of entry.targetTaskIds) {
        this.runningTaskIds.delete(taskId);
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
    this.runningTaskIds.clear();
    this.dispatches.clear();
    this.latestRunBySession.clear();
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
   * Atomically consumes a pending yield wait registration (at most once) and detaches its listener.
   */
  consumeYieldWait(workSessionId: string, turnSeq?: number): PendingYieldWait | undefined {
    const reg = this.yieldWaitBySession.get(workSessionId);
    if (!reg || reg.consumed) return undefined;
    if (turnSeq !== undefined && reg.turnSeq !== turnSeq) return undefined;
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
  }

  getActiveCompletionListenerCount(runId: string): number {
    return this.dispatches.get(runId)?.completionListeners.size ?? 0;
  }

  getReportedCompletedKeys(runId: string): Set<string> | undefined {
    return this.dispatches.get(runId)?.reportedCompletedKeys;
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
      if (this.runningTaskIds.has(id)) {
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
    return this.runningTaskIds.has(taskId);
  }

  getRunningTaskIds(workSessionId: string): string[] {
    return Array.from(this.getRunningTaskIdSet(workSessionId));
  }

  private getRunningTaskIdSet(workSessionId: string): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const entry of this.dispatches.values()) {
      if (entry.workSessionId !== workSessionId || entry.status !== 'running') continue;
      for (const taskId of entry.targetTaskIds) {
        if (this.runningTaskIds.has(taskId)) {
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
    const latestRunIds = new Set(this.latestRunBySession.values());
    for (const [runId, entry] of this.dispatches) {
      if (this.dispatches.size <= MAX_COMPLETED_HISTORY) break;
      if (entry.status === 'completed' && !latestRunIds.has(runId)) {
        this.dispatches.delete(runId);
      }
    }
  }
}

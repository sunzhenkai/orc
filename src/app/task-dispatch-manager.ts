import crypto from 'node:crypto';
import type {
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
        entry.resolveDone();
      }
    }
    this.runningTaskIds.clear();
    this.dispatches.clear();
    this.latestRunBySession.clear();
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

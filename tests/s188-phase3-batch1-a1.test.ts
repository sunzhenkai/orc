import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import {
  isReadOnlyTaskRunInvocation,
  isWorkSessionWriteGated,
  resolveScopedWorkSessionPermissionMode,
} from '../src/adapters/ipc/ipc-scope-policy.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  MAX_TASK_ATTEMPTS,
  MAX_TASK_RETRIES,
  type TaskRetryDispatchResult,
  type TaskWaitResult,
} from '../src/app/session-task-service.js';
import { resolveAsyncRetryEnabled } from '../src/domain/efficiency-flags.js';
import { createPermissionPolicyHandler } from '../src/domain/permission-policy.js';
import type { SessionTask, WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAbortError(message = 'Aborted'): Error {
  return Object.assign(new Error(message), { name: 'AbortError' });
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-a1',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('explorer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v2',
  });
  app.roles.setRoleBinding('reviewer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v2',
  });
}

function getSessionTaskTools(app: OrcApp, ws: WorkSession): Map<string, RegisteredPluginTool> {
  const domain = app.domains.getActive();
  const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
  const ctx: AgentPluginContext = {
    mode: 'work_session',
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
  };
  return new Map(plugin.createTools(ctx).map((tool) => [tool.name, tool]));
}

afterEach(async () => {
  vi.useRealTimers();
  delete process.env['ORC_EXP_ASYNC_RETRY'];
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 1 A1: Async task_retry with requestId idempotency, ≤3 attempts cap, transport isolation, and rollback switch', () => {
  it('survives >180s controlled clock timeouts and transport disconnect without cancelling worker, then collects final result via task_wait', async () => {
    const dir = await makeTempDir('orc-a1-180s-disconnect-');
    const workerStarted = createDeferred();
    const workerGate = createDeferred();
    let workerSignal: AbortSignal | undefined;
    let workerCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      workerCalls += 1;
      workerSignal = req.signal;
      workerStarted.resolve();
      await workerGate.promise;
      return {
        text: '## Summary\nCompleted long retry past 180s.\n\n## Artifacts\n- src/long-retry.ts',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Long Retry',
      goal: 'Survive >180s transport disconnect',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Long review retry',
      objective: 'Verify >180s async retry',
      roleId: 'reviewer',
    });
    app.store.updateSessionTask(t1.id, {
      status: 'failed',
      attempts: 1,
      error: 'initial transient failure',
    });

    const tools = getSessionTaskTools(app, ws);
    const retryTool = tools.get('task_retry')!;
    const waitTool = tools.get('task_wait')!;

    vi.useFakeTimers();
    try {
      const retryCallerAc = new AbortController();
      const retryRaw = await retryTool.execute(
        { taskRef: 'T1', async: true, requestId: 'req-long-180s' },
        { runId: 'call_retry', sessionId: ws.transcriptSessionId, signal: retryCallerAc.signal },
      );
      expect(retryRaw.isError).toBe(false);
      const dispatched = JSON.parse(retryRaw.content) as TaskRetryDispatchResult;
      expect(dispatched.runId).toMatch(/^run_/);
      expect(dispatched.status).toBe('running');
      expect(dispatched.dispatchedKeys).toEqual(['T1']);
      expect(dispatched.requestId).toBe('req-long-180s');
      expect(dispatched.replayed).toBeUndefined();

      // Simulate transport disconnect on the retry MCP call immediately after dispatch
      retryCallerAc.abort(makeAbortError('MCP retry transport closed'));

      await workerStarted.promise;
      expect(workerSignal?.aborted).toBe(false);

      // First task_wait hits 120s timeout
      const wait1Promise = waitTool.execute(
        { runId: dispatched.runId, maxWaitMs: 120_000 },
        { runId: 'call_wait_1', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const wait1 = JSON.parse((await wait1Promise).content) as TaskWaitResult;
      expect(wait1.status).toBe('running');
      expect(wait1.timedOut).toBe(true);
      expect(wait1.runningKeys).toEqual(['T1']);
      expect(workerSignal?.aborted).toBe(false);

      // Second task_wait advances another 90s (total 210s > 180s) and suffers a client transport disconnect
      const wait2CallerAc = new AbortController();
      const wait2Promise = waitTool.execute(
        { runId: dispatched.runId, maxWaitMs: 120_000 },
        { runId: 'call_wait_2', sessionId: ws.transcriptSessionId, signal: wait2CallerAc.signal },
      );
      await vi.advanceTimersByTimeAsync(90_000);
      wait2CallerAc.abort(makeAbortError('HTTP client disconnected at 210s'));
      const wait2 = JSON.parse((await wait2Promise).content) as TaskWaitResult;
      expect(wait2.status).toBe('running');
      expect(wait2.timedOut).toBe(false);
      expect(wait2.cancelledWait).toBe(true);
      expect(wait2.runningKeys).toEqual(['T1']);
      expect(workerSignal?.aborted).toBe(false);

      // Task is still in_progress with attempts === 2 and session NOT paused
      const midTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
      expect(midTask.status).toBe('in_progress');
      expect(midTask.attempts).toBe(2);
      expect(app.workSessions.getWorkSession(ws.id).status).not.toBe('paused');

      // Worker finally completes after >180s
      workerGate.resolve();
      const wait3Promise = waitTool.execute(
        { runId: dispatched.runId, maxWaitMs: 10_000 },
        { runId: 'call_wait_3', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
      );
      await vi.advanceTimersByTimeAsync(0);
      const wait3 = JSON.parse((await wait3Promise).content) as TaskWaitResult;
      expect(wait3.status).toBe('completed');
      expect(wait3.timedOut).toBe(false);
      expect(wait3.completedKeys).toEqual(['T1']);
      expect(wait3.failedKeys).toEqual([]);
      expect(wait3.waveResult?.executed[0]?.status).toBe('done');
      expect(wait3.waveResult?.executed[0]?.attempts).toBe(2);
      expect(wait3.waveResult?.executed[0]?.summary).toBe('Completed long retry past 180s.');
      expect(wait3.waveResult?.executed[0]?.artifacts).toEqual(['src/long-retry.ts']);
      expect(workerCalls).toBe(1);

      const finalTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
      expect(finalTask.status).toBe('done');
      expect(finalTask.attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('terminates running async retry worker on explicit user/session cancel and rolls back attempts', async () => {
    const dir = await makeTempDir('orc-a1-explicit-cancel-');
    const workerStarted = createDeferred();
    let workerAborted = false;

    const bridge = new FakeBridge(
      (req: ExecuteAgentRequest) =>
        new Promise((_resolve, reject) => {
          workerStarted.resolve();
          const onAbort = (): void => {
            workerAborted = true;
            reject(makeAbortError('Session cancelled'));
          };
          if (req.signal?.aborted) {
            onAbort();
            return;
          }
          req.signal?.addEventListener('abort', onAbort, { once: true });
        }),
    );

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Explicit Cancel',
      goal: 'Verify explicit session cancel aborts worker',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Cancellable task',
      objective: 'Wait for abort',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'first fail' });

    const tools = getSessionTaskTools(app, ws);
    const retryRaw = await tools.get('task_retry')!.execute(
      { taskRef: 'T1', async: true, requestId: 'req-cancel-1' },
      { runId: 'c1', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(retryRaw.isError).toBe(false);
    const dispatched = JSON.parse(retryRaw.content) as TaskRetryDispatchResult;

    await workerStarted.promise;
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.attempts).toBe(2);

    // Explicit user/session cancel propagates to worker
    app.workSessionRunner.cancelSession(ws.id, 'User cancelled session');

    const waited = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: dispatched.runId, maxWaitMs: 2000 },
          { runId: 'w1', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
        )
      ).content,
    ) as TaskWaitResult;

    expect(workerAborted).toBe(true);
    expect(waited.status).toBe('completed');
    expect(waited.failedKeys).toEqual([]);
    const afterTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(afterTask.status).toBe('pending');
    expect(afterTask.attempts).toBe(1);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('cancelled');
  });

  it('handles cancel/complete races cleanly without state corruption (complete-first and cancel-before-worker-start)', async () => {
    const dir = await makeTempDir('orc-a1-cancel-complete-race-');
    let mode: 'complete_first' | 'cancel_before_start' = 'complete_first';
    const gate = createDeferred();
    let bridgeCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      bridgeCalls += 1;
      if (mode === 'complete_first') {
        await gate.promise;
        return { text: '## Summary\nCompleted before cancel.\n## Artifacts\n- src/ok.ts' };
      }
      if (req.signal?.aborted) throw makeAbortError('Already aborted');
      return { text: '## Summary\nShould not run.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Race Test',
      goal: 'Cancel/complete race',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Race T1',
      objective: 'Complete then cancel',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'err' });

    const tools = getSessionTaskTools(app, ws);
    const d1 = JSON.parse(
      (
        await tools.get('task_retry')!.execute(
          { taskRef: 'T1', async: true, requestId: 'race-1' },
          { runId: 'r1', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
        )
      ).content,
    ) as TaskRetryDispatchResult;

    // Complete first, await wait completion, then fire cancel -> completed result remains intact
    gate.resolve();
    const w1 = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: d1.runId, maxWaitMs: 2000 },
          { runId: 'w1', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
        )
      ).content,
    ) as TaskWaitResult;
    app.sessionTasks.cancelActiveDispatches(ws.id);

    expect(w1.status).toBe('completed');
    expect(w1.completedKeys).toEqual(['T1']);
    expect(w1.failedKeys).toEqual([]);
    const t1After = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(t1After.status).toBe('done');
    expect(t1After.attempts).toBe(2);

    // Subcase B: cancel synchronously right after dispatchRetryTask before background microtask starts
    mode = 'cancel_before_start';
    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Race T2',
      objective: 'Cancel before start',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(t2.id, { status: 'failed', attempts: 1, error: 'err2' });
    const callsBeforeT2 = bridgeCalls;

    const d2 = app.sessionTasks.dispatchRetryTask(ws.id, 'T2', {
      requestId: 'race-2',
      enforceRetryLimit: true,
    });
    // Cancel in the exact same turn before Promise.resolve().then(...) fires
    app.sessionTasks.cancelActiveDispatches(ws.id);

    const w2 = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: d2.runId,
      maxWaitMs: 2000,
    });
    expect(w2.status).toBe('completed');
    expect(w2.failedKeys).toEqual([]);
    expect(bridgeCalls).toBe(callsBeforeT2);
    const t2After = app.store.getSessionTaskByKey('work_session', ws.id, 'T2')!;
    expect(t2After.status).toBe('pending');
    expect(t2After.attempts).toBe(1);
  });

  it('handles concurrent duplicate requestId replays idempotently without double-decrementing budget and returns lost-response replays after completion', async () => {
    const dir = await makeTempDir('orc-a1-idempotency-');
    const workerStarted = createDeferred();
    const workerGate = createDeferred();
    let workerCalls = 0;

    const bridge = new FakeBridge(async () => {
      workerCalls += 1;
      workerStarted.resolve();
      await workerGate.promise;
      return { text: '## Summary\nIdempotent retry succeeded.\n## Artifacts\n- src/idem.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Idempotency',
      goal: 'Concurrent duplicate requestId must execute once',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task 1',
      objective: 'Initial objective',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'transient err' });

    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Task 2',
      objective: 'Other task',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(t2.id, { status: 'failed', attempts: 1, error: 'err2' });

    const tools = getSessionTaskTools(app, ws);
    const retryTool = tools.get('task_retry')!;
    const sig = new AbortController().signal;

    // 5 concurrent identical retries (including one referencing task UUID instead of key)
    const resultsRaw = await Promise.all([
      retryTool.execute(
        { taskRef: 'T1', async: true, requestId: 'req-idem-1', note: 'Fix import path' },
        { runId: 'c1', sessionId: ws.transcriptSessionId, signal: sig },
      ),
      retryTool.execute(
        { taskRef: 'T1', async: true, requestId: 'req-idem-1', note: 'Fix import path' },
        { runId: 'c2', sessionId: ws.transcriptSessionId, signal: sig },
      ),
      retryTool.execute(
        { taskRef: t1.id, async: true, requestId: 'req-idem-1', note: 'Fix import path' },
        { runId: 'c3', sessionId: ws.transcriptSessionId, signal: sig },
      ),
      retryTool.execute(
        { taskRef: 'T1', async: true, requestId: 'req-idem-1', note: 'Fix import path' },
        { runId: 'c4', sessionId: ws.transcriptSessionId, signal: sig },
      ),
      retryTool.execute(
        { taskRef: 'T1', async: true, requestId: 'req-idem-1', note: 'Fix import path' },
        { runId: 'c5', sessionId: ws.transcriptSessionId, signal: sig },
      ),
    ]);

    expect(resultsRaw.every((r) => r.isError === false)).toBe(true);
    const parsed = resultsRaw.map((r) => JSON.parse(r.content) as TaskRetryDispatchResult);
    const firstRunId = parsed[0]!.runId;
    expect(parsed.every((p) => p.runId === firstRunId)).toBe(true);
    expect(parsed.every((p) => p.dispatchedKeys.join(',') === 'T1')).toBe(true);
    expect(parsed.filter((p) => p.replayed !== true)).toHaveLength(1);
    expect(parsed.filter((p) => p.replayed === true)).toHaveLength(4);

    await workerStarted.promise;
    expect(workerCalls).toBe(1);

    // Same requestId on a DIFFERENT task (T2) in the same session does NOT collide
    const t2ResRaw = await retryTool.execute(
      { taskRef: 'T2', async: true, requestId: 'req-idem-1', note: 'Different task' },
      { runId: 'c_t2', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(t2ResRaw.isError).toBe(false);
    const t2Dispatched = JSON.parse(t2ResRaw.content) as TaskRetryDispatchResult;
    expect(t2Dispatched.runId).not.toBe(firstRunId);
    expect(t2Dispatched.dispatchedKeys).toEqual(['T2']);

    // Release workers and wait for both T1 and T2 to finish
    workerGate.resolve();
    const waited = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: firstRunId, maxWaitMs: 2000 },
          { runId: 'w1', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult;
    expect(waited.status).toBe('completed');
    expect(waited.completedKeys).toEqual(['T1']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.attempts).toBe(2);

    const waitedT2 = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: t2Dispatched.runId, maxWaitMs: 2000 },
          { runId: 'w2', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult;
    expect(waitedT2.status).toBe('completed');
    expect(waitedT2.completedKeys).toEqual(['T2']);

    // Lost-response replay AFTER completion returns existing run without re-executing or changing attempts
    const postDoneReplayRaw = await retryTool.execute(
      { taskRef: 'T1', async: true, requestId: 'req-idem-1', note: 'Fix import path' },
      { runId: 'c6', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(postDoneReplayRaw.isError).toBe(false);
    const postDoneReplay = JSON.parse(postDoneReplayRaw.content) as TaskRetryDispatchResult;
    expect(postDoneReplay.runId).toBe(firstRunId);
    expect(postDoneReplay.status).toBe('completed');
    expect(postDoneReplay.replayed).toBe(true);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.attempts).toBe(2);
    expect(workerCalls).toBe(2); // 1 for T1 + 1 for T2
  });

  it('rejects same requestId with conflicting parameters and blocks concurrent retries on an active task slot', async () => {
    const dir = await makeTempDir('orc-a1-conflict-');
    const workerStarted = createDeferred();
    const workerGate = createDeferred();
    let workerCalls = 0;

    const bridge = new FakeBridge(async () => {
      workerCalls += 1;
      workerStarted.resolve();
      await workerGate.promise;
      return { text: '## Summary\nDone.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Conflict Test',
      goal: 'Reject conflicting requestId parameters and active slot overlap',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task 1',
      objective: 'Original obj',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'err' });

    const tools = getSessionTaskTools(app, ws);
    const retryTool = tools.get('task_retry')!;
    const sig = new AbortController().signal;

    const firstRaw = await retryTool.execute(
      { taskRef: 'T1', async: true, requestId: 'req-conflict', note: 'note A', roleId: 'fixer' },
      { runId: 'c1', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(firstRaw.isError).toBe(false);
    const first = JSON.parse(firstRaw.content) as TaskRetryDispatchResult;
    await workerStarted.promise;

    // 1. Conflicting note with same requestId -> explicit TASK_RETRY_CONFLICT error
    const conflictNoteRaw = await retryTool.execute(
      { taskRef: 'T1', async: true, requestId: 'req-conflict', note: 'note B', roleId: 'fixer' },
      { runId: 'c2', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(conflictNoteRaw.isError).toBe(true);
    const conflictNote = JSON.parse(conflictNoteRaw.content) as {
      ok: boolean;
      code: string;
      requestId: string;
      activeRunId: string;
      error: string;
    };
    expect(conflictNote.ok).toBe(false);
    expect(conflictNote.code).toBe('TASK_RETRY_CONFLICT');
    expect(conflictNote.requestId).toBe('req-conflict');
    expect(conflictNote.activeRunId).toBe(first.runId);
    expect(conflictNote.error).toContain('conflicting parameters');

    // 2. Conflicting roleId with same requestId -> explicit conflict error
    const conflictRoleRaw = await retryTool.execute(
      { taskRef: 'T1', async: true, requestId: 'req-conflict', note: 'note A', roleId: 'reviewer' },
      { runId: 'c3', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(conflictRoleRaw.isError).toBe(true);
    expect(JSON.parse(conflictRoleRaw.content).code).toBe('TASK_RETRY_CONFLICT');

    // 3. Different requestId while T1 slot is active -> rejected with activeRunId
    const overlapAsyncRaw = await retryTool.execute(
      { taskRef: 'T1', async: true, requestId: 'req-other', note: 'note A' },
      { runId: 'c4', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(overlapAsyncRaw.isError).toBe(true);
    const overlapAsync = JSON.parse(overlapAsyncRaw.content) as {
      code: string;
      activeRunId: string;
    };
    expect(overlapAsync.code).toBe('TASK_RETRY_CONFLICT');
    expect(overlapAsync.activeRunId).toBe(first.runId);

    // 4. Legacy sync retry while T1 slot is active -> also rejected without corrupting running task
    const overlapSyncRaw = await retryTool.execute(
      { taskRef: 'T1' },
      { runId: 'c5', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(overlapSyncRaw.isError).toBe(true);
    expect(JSON.parse(overlapSyncRaw.content).code).toBe('TASK_RETRY_CONFLICT');

    // Running task was never overwritten or double-launched
    expect(workerCalls).toBe(1);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.note).toBe('note A');

    workerGate.resolve();
    const waited = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: first.runId, maxWaitMs: 2000 },
          { runId: 'w1', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult;
    expect(waited.status).toBe('completed');
    expect(waited.completedKeys).toEqual(['T1']);
    expect(workerCalls).toBe(1);

    // Even AFTER completion, conflicting params for same requestId still return conflict error
    const postDoneConflict = await retryTool.execute(
      { taskRef: 'T1', async: true, requestId: 'req-conflict', note: 'different note' },
      { runId: 'c6', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(postDoneConflict.isError).toBe(true);
    expect(JSON.parse(postDoneConflict.content).code).toBe('TASK_RETRY_CONFLICT');
  });

  it('enforces strict ≤3 total attempts cap across async retries, auto-pauses with checkpoint, and preserves replay for attempt #3', async () => {
    const dir = await makeTempDir('orc-a1-budget-cap-');
    let workerCalls = 0;
    const bridge = new FakeBridge(async () => {
      workerCalls += 1;
      throw new Error(`Quota error #${workerCalls}`);
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Retry Budget Cap',
      goal: 'Strictly enforce ≤3 total attempts',
      cwd: dir,
      useWorktree: false,
    });
    const tools = getSessionTaskTools(app, ws);
    const sig = new AbortController().signal;

    await tools.get('task_set_tree')!.execute(
      { tasks: [{ key: 'T1', title: 'Failing fixer', objective: 'Fix bug', roleId: 'fixer' }] },
      { runId: 's0', sessionId: ws.transcriptSessionId, signal: sig },
    );

    // Attempt #1 via task_run fails (attempts=1, 2 retries remaining)
    const run1 = await tools.get('task_run')!.execute(
      { mode: 'next_wave' },
      { runId: 'r0', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(run1.isError).toBe(true);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.attempts).toBe(1);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

    // Attempt #2 (async retry #1) fails -> 1 retry remaining, session stays active
    const d1 = JSON.parse(
      (
        await tools.get('task_retry')!.execute(
          { taskRef: 'T1', async: true, requestId: 'attempt-2' },
          { runId: 'd1', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskRetryDispatchResult;
    const w1 = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: d1.runId, maxWaitMs: 2000 },
          { runId: 'w1', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult;
    expect(w1.status).toBe('completed');
    expect(w1.failedKeys).toEqual(['T1']);
    expect(w1.waveResult?.sessionPaused).toBeUndefined();
    expect(w1.waveResult?.executed[0]?.attempts).toBe(2);
    expect(w1.waveResult?.executed[0]?.remainingRetries).toBe(1);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

    // Attempt #3 (async retry #2 — final) fails -> auto-pauses session with detailed reason
    const d2 = JSON.parse(
      (
        await tools.get('task_retry')!.execute(
          { taskRef: 'T1', async: true, requestId: 'attempt-3' },
          { runId: 'd2', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskRetryDispatchResult;
    const w2 = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: d2.runId, maxWaitMs: 2000 },
          { runId: 'w2', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult;
    expect(w2.status).toBe('completed');
    expect(w2.failedKeys).toEqual(['T1']);
    expect(w2.waveResult?.sessionPaused).toBe(true);
    expect(w2.waveResult?.retryBudgetExhaustedKeys).toEqual(['T1']);
    expect(w2.waveResult?.pauseReason).toContain('T1');
    expect(w2.waveResult?.pauseReason).toContain('@fixer');
    expect(w2.waveResult?.pauseReason).toContain('model-v1');
    expect(w2.waveResult?.pauseReason).toContain('Quota error #3');
    expect(w2.waveResult?.executed[0]?.attempts).toBe(MAX_TASK_ATTEMPTS);
    expect(w2.waveResult?.executed[0]?.remainingRetries).toBe(0);
    expect(w2.waveResult?.executed[0]?.retryBudgetExhausted).toBe(true);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('paused');
    expect(app.checkpoints.getLatest(ws.id)?.stage).toBe('paused');
    expect(workerCalls).toBe(3);

    // Attempt #4 with a NEW requestId is blocked immediately without invoking worker
    const blockedRaw = await tools.get('task_retry')!.execute(
      { taskRef: 'T1', async: true, requestId: 'attempt-4' },
      { runId: 'd3', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(blockedRaw.isError).toBe(true);
    const blocked = JSON.parse(blockedRaw.content) as {
      retryBudgetExhausted: boolean;
      sessionPaused: boolean;
      attempts: number;
      maxAttempts: number;
    };
    expect(blocked.retryBudgetExhausted).toBe(true);
    expect(blocked.sessionPaused).toBe(true);
    expect(blocked.attempts).toBe(3);
    expect(blocked.maxAttempts).toBe(MAX_TASK_ATTEMPTS);
    expect(workerCalls).toBe(3);

    // Lost-response replay of attempt-3 returns existing runId without launching attempt #4
    const replay3Raw = await tools.get('task_retry')!.execute(
      { taskRef: 'T1', async: true, requestId: 'attempt-3' },
      { runId: 'd2_replay', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(replay3Raw.isError).toBe(false);
    const replay3 = JSON.parse(replay3Raw.content) as TaskRetryDispatchResult;
    expect(replay3.runId).toBe(d2.runId);
    expect(replay3.status).toBe('completed');
    expect(replay3.replayed).toBe(true);
    expect(workerCalls).toBe(3);
  });

  it('pre-validates session, task ownership, role, permissions, and unknown post-restart state before claiming a slot', async () => {
    const dir = await makeTempDir('orc-a1-prevalidate-');
    let workerCalls = 0;
    const bridge = new FakeBridge(async () => {
      workerCalls += 1;
      return { text: '## Summary\nReadonly ok.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws1 = app.workSessions.createWorkSession({
      title: 'WS1 Gated',
      goal: 'Pre-validation checks',
      cwd: dir,
      useWorktree: false,
      policy: { phaseGate: 'readonly_only' },
    });
    const ws2 = app.workSessions.createWorkSession({
      title: 'WS2 Other',
      goal: 'Ownership boundary',
      cwd: dir,
      useWorktree: false,
    });

    const ws1Write = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'W1',
      title: 'Write task',
      objective: 'Edit file',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(ws1Write.id, { status: 'failed', attempts: 1, error: 'err' });

    const ws1Read = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'R1',
      title: 'Readonly task',
      objective: 'Inspect code',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(ws1Read.id, { status: 'failed', attempts: 1, error: 'err' });

    const ws2Task = app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'OTHER',
      title: 'Other session task',
      objective: 'Belongs to WS2',
      roleId: 'explorer',
    });

    const proposal = app.sessionTasks.proposeDynamicTask(ws1.id, {
      title: 'Pending proposal',
      objective: 'Unapproved work',
      roleId: 'explorer',
    });

    const tools1 = getSessionTaskTools(app, ws1);
    const retryTool = tools1.get('task_retry')!;
    const sig = new AbortController().signal;

    // 1. Non-existent sessionRef
    const badSess = await retryTool.execute(
      { sessionRef: 'S-99999', taskRef: 'R1', async: true },
      { runId: 'v1', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(badSess.isError).toBe(true);

    // 2. Cross-session task ownership rejected (by key and by internal UUID)
    const crossByKey = await retryTool.execute(
      { taskRef: 'OTHER', async: true },
      { runId: 'v2', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(crossByKey.isError).toBe(true);
    const crossById = await retryTool.execute(
      { taskRef: ws2Task.id, async: true },
      { runId: 'v3', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(crossById.isError).toBe(true);

    // 3. Unapproved proposal rejected
    const unapproved = await retryTool.execute(
      { taskRef: proposal.id, async: true },
      { runId: 'v4', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(unapproved.isError).toBe(true);
    expect(unapproved.content).toContain('unapproved proposal');

    // 4. Raw provider/model spec & invalid roleId & blank requestId rejected
    const rawSpec = await retryTool.execute(
      { taskRef: 'R1', async: true, spec: 'native:primary@model-v1' },
      { runId: 'v5', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(rawSpec.isError).toBe(true);
    expect(rawSpec.content).toContain('prohibited');

    const badRole = await retryTool.execute(
      { taskRef: 'R1', async: true, roleId: 'superadmin' },
      { runId: 'v6', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(badRole.isError).toBe(true);

    const blankReqId = await retryTool.execute(
      { taskRef: 'R1', async: true, requestId: '   ' },
      { runId: 'v7', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(blankReqId.isError).toBe(true);

    // 5. Permission write-gate rejects write-capable @fixer task
    const writeBlocked = await retryTool.execute(
      { taskRef: 'W1', async: true, requestId: 'perm-write' },
      { runId: 'v8', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(writeBlocked.isError).toBe(true);
    expect(writeBlocked.content).toContain('Permission denied');
    expect(app.store.getSessionTaskById(ws1Write.id)!.attempts).toBe(1);

    // 6. Post-restart unknown state: persisted in_progress without in-process dispatch -> refused
    const restartTask = app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'RST1',
      title: 'Interrupted before restart',
      objective: 'Unknown state',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(restartTask.id, { status: 'in_progress', attempts: 1 });
    const tools2 = getSessionTaskTools(app, ws2);
    const restartBlocked = await tools2.get('task_retry')!.execute(
      { taskRef: 'RST1', async: true, requestId: 'after-restart-1' },
      { runId: 'v9', sessionId: ws2.transcriptSessionId, signal: sig },
    );
    expect(restartBlocked.isError).toBe(true);
    expect(restartBlocked.content).toContain('refusing automatic async re-dispatch');

    // 7. Post-restart unknown state: unfinished 'running' run record for workerSessionId -> refused
    const workerSess = app.store.createSession({
      domainId: ws2.domainId,
      kind: 'task_worker',
      workSessionId: ws2.id,
      cwd: dir,
      title: 'Worker',
    });
    const orphanTask = app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'RST2',
      title: 'Unfinished run record',
      objective: 'Unknown run',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(orphanTask.id, {
      status: 'failed',
      attempts: 1,
      workerSessionId: workerSess.id,
    });
    app.store.createRun({
      sessionId: workerSess.id,
      workSessionId: ws2.id,
      sessionTaskId: orphanTask.id,
      harnessKind: 'native',
      agentRef: 'native:primary@model-v2',
      model: 'model-v2',
    });
    const orphanBlocked = await tools2.get('task_retry')!.execute(
      { taskRef: 'RST2', async: true, requestId: 'after-restart-2' },
      { runId: 'v10', sessionId: ws2.transcriptSessionId, signal: sig },
    );
    expect(orphanBlocked.isError).toBe(true);
    expect(orphanBlocked.content).toContain('unfinished worker run record');

    expect(workerCalls).toBe(0);

    // 8. Meanwhile, read-only @explorer task in write-gated WS1 succeeds via async retry!
    const roOk = await retryTool.execute(
      { taskRef: 'R1', async: true, requestId: 'perm-ro-ok' },
      { runId: 'v11', sessionId: ws1.transcriptSessionId, signal: sig },
    );
    expect(roOk.isError).toBe(false);
    const roDispatched = JSON.parse(roOk.content) as TaskRetryDispatchResult;
    const roWait = JSON.parse(
      (
        await tools1.get('task_wait')!.execute(
          { runId: roDispatched.runId, maxWaitMs: 2000 },
          { runId: 'v12', sessionId: ws1.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult;
    expect(roWait.status).toBe('completed');
    expect(roWait.completedKeys).toEqual(['R1']);
    expect(workerCalls).toBe(1);
  });

  it('preserves exact legacy synchronous return shape when async is omitted or false', async () => {
    const dir = await makeTempDir('orc-a1-legacy-compat-');
    let shouldFail = false;
    const bridge = new FakeBridge(async () => {
      if (shouldFail) throw new Error('Sync failure');
      return { text: '## Summary\nLegacy sync retry done.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Legacy Compat',
      goal: 'Preserve exact legacy task_retry return shape',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Legacy task',
      objective: 'Run synchronously',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'err' });

    const tools = getSessionTaskTools(app, ws);
    const retryTool = tools.get('task_retry')!;
    const sig = new AbortController().signal;

    // 1. async omitted -> returns legacy SessionTask object directly (no runId / dispatchedKeys)
    const legacy1Raw = await retryTool.execute(
      { taskRef: 'T1', note: 'sync note' },
      { runId: 'l1', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(legacy1Raw.isError).toBe(false);
    const legacy1 = JSON.parse(legacy1Raw.content) as SessionTask & {
      runId?: string;
      dispatchedKeys?: string[];
    };
    expect(legacy1.id).toBe(t1.id);
    expect(legacy1.key).toBe('T1');
    expect(legacy1.status).toBe('done');
    expect(legacy1.attempts).toBe(2);
    expect(legacy1.summary).toBe('Legacy sync retry done.');
    expect(legacy1.runId).toBeUndefined();
    expect(legacy1.dispatchedKeys).toBeUndefined();

    // 2. async: false + failure -> returns legacy structured failure payload
    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Legacy fail task',
      objective: 'Fail synchronously',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t2.id, { status: 'failed', attempts: 1, error: 'err1' });
    shouldFail = true;

    const legacyFailRaw = await retryTool.execute(
      { taskRef: 'T2', async: false },
      { runId: 'l2', sessionId: ws.transcriptSessionId, signal: sig },
    );
    expect(legacyFailRaw.isError).toBe(true);
    const legacyFail = JSON.parse(legacyFailRaw.content) as {
      ok: boolean;
      taskKey: string;
      attempts: number;
      maxAttempts: number;
      remainingRetries: number;
      sessionPaused: boolean;
      error: string;
    };
    expect(legacyFail.ok).toBe(false);
    expect(legacyFail.taskKey).toBe('T2');
    expect(legacyFail.attempts).toBe(2);
    expect(legacyFail.maxAttempts).toBe(MAX_TASK_ATTEMPTS);
    expect(legacyFail.remainingRetries).toBe(MAX_TASK_RETRIES - 1);
    expect(legacyFail.sessionPaused).toBe(false);
    expect(legacyFail.error).toContain('Sync failure');
  });

  it('supports rollback/disable switch ORC_EXP_ASYNC_RETRY=0 via both app env and process.env', async () => {
    expect(resolveAsyncRetryEnabled({ env: {} })).toBe(true);
    expect(resolveAsyncRetryEnabled({ env: { ORC_EXP_ASYNC_RETRY: '1' } })).toBe(true);
    expect(resolveAsyncRetryEnabled({ env: { ORC_EXP_ASYNC_RETRY: '0' } })).toBe(false);
    expect(resolveAsyncRetryEnabled({ env: { ORC_EXP_ASYNC_RETRY: 'false' } })).toBe(false);
    expect(resolveAsyncRetryEnabled({ env: { ORC_EXP_ASYNC_RETRY: 'off' } })).toBe(false);

    const dir = await makeTempDir('orc-a1-rollback-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nRolled back to sync retry.',
    }));

    const appDisabled = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_ASYNC_RETRY: '0' },
    });
    openApps.push(appDisabled);
    seedProvidersAndRoles(appDisabled);
    expect(appDisabled.sessionTasks.isAsyncRetryEnabled()).toBe(false);

    const ws = appDisabled.workSessions.createWorkSession({
      title: 'A1 Rollback',
      goal: 'Disable async retry via ORC_EXP_ASYNC_RETRY=0',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = appDisabled.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Rollback task',
      objective: 'Must run sync when disabled',
      roleId: 'fixer',
    });
    appDisabled.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'err' });

    // Direct service call refuses async dispatch when rollback switch is active
    expect(() =>
      appDisabled.sessionTasks.dispatchRetryTask(ws.id, 'T1', {
        requestId: 'rb-1',
        enforceRetryLimit: true,
      }),
    ).toThrow(/ORC_EXP_ASYNC_RETRY=0/);

    // Plugin task_retry with async: true falls back cleanly to legacy sync shape with zero background dispatches
    const tools = getSessionTaskTools(appDisabled, ws);
    const resRaw = await tools.get('task_retry')!.execute(
      { taskRef: 'T1', async: true, requestId: 'rb-1' },
      { runId: 'rb1', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(resRaw.isError).toBe(false);
    const res = JSON.parse(resRaw.content) as SessionTask & {
      runId?: string;
      dispatchedKeys?: string[];
    };
    expect(res.id).toBe(t1.id);
    expect(res.status).toBe('done');
    expect(res.attempts).toBe(2);
    expect(res.runId).toBeUndefined();
    expect(res.dispatchedKeys).toBeUndefined();

    // Runtime process.env toggle when app has no pinned env override
    const appDynamic = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(appDynamic);
    expect(appDynamic.sessionTasks.isAsyncRetryEnabled()).toBe(true);
    process.env['ORC_EXP_ASYNC_RETRY'] = '0';
    expect(appDynamic.sessionTasks.isAsyncRetryEnabled()).toBe(false);
    process.env['ORC_EXP_ASYNC_RETRY'] = '1';
    expect(appDynamic.sessionTasks.isAsyncRetryEnabled()).toBe(true);
  });

  it('enforces phaseGate consistently through createPermissionPolicyHandler, OrcIpcServer, and sync retryTask (allowing read-only retries and denying write-capable/raw-spec overrides)', async () => {
    const dir = await makeTempDir('orc-a1-ipc-phasegate-');
    let workerCalls = 0;
    const bridge = new FakeBridge(async () => {
      workerCalls += 1;
      return { text: '## Summary\nRead-only IPC retry completed.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const domain = app.domains.getActive();
    const ws = app.workSessions.createWorkSession({
      title: 'IPC PhaseGate Retry',
      goal: 'Verify task_retry permission gate parity',
      preset: 'epic',
      cwd: dir,
      useWorktree: false,
    });
    expect(isWorkSessionWriteGated(app, ws.id)).toBe(true);

    const roTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'RO1',
      title: 'Scout codebase',
      objective: 'Inspect architecture',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(roTask.id, { status: 'failed', attempts: 1, error: 'transient' });

    const wrTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'WR1',
      title: 'Modify module',
      objective: 'Implement code changes',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(wrTask.id, { status: 'failed', attempts: 1, error: 'transient' });

    const inferredTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'INF1',
      title: 'Review module',
      objective: 'Audit files',
    });
    app.store.updateSessionTask(inferredTask.id, {
      status: 'failed',
      attempts: 1,
      error: 'transient',
    });

    const wsBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });

    const gatedHandler = createPermissionPolicyHandler({
      mode: 'auto',
      isWorkspaceReadOnly: () => isWorkSessionWriteGated(app, ws.id),
      toolTierResolver: (name) => wsBundle.toolTierByName.get(name.toLowerCase()),
      isReadOnlyPluginInvocation: (toolName, inputArgs) =>
        isReadOnlyTaskRunInvocation(app, ws.id, toolName, inputArgs),
    });
    const sig = new AbortController().signal;

    // 1. Read-only target allowed; role/spec escalation to write role or raw provider spec denied
    expect(
      (
        await gatedHandler(
          { requestId: 'p1', toolName: 'task_retry', input: { taskRef: 'RO1', async: true } },
          sig,
        )
      ).outcome,
    ).toBe('allow');
    expect(
      (
        await gatedHandler(
          {
            requestId: 'p2',
            toolName: 'task_retry',
            input: { taskRef: 'RO1', async: true, roleId: 'fixer' },
          },
          sig,
        )
      ).outcome,
    ).toBe('deny');
    expect(
      (
        await gatedHandler(
          {
            requestId: 'p3',
            toolName: 'task_retry',
            input: { taskRef: 'RO1', async: true, spec: '@fixer' },
          },
          sig,
        )
      ).outcome,
    ).toBe('deny');
    expect(
      (
        await gatedHandler(
          {
            requestId: 'p4',
            toolName: 'task_retry',
            input: { taskRef: 'RO1', async: true, spec: 'native:primary@model-v1' },
          },
          sig,
        )
      ).outcome,
    ).toBe('deny');

    // 2. Write-capable target denied by default, allowed only if explicitly reassigned to read-only role
    expect(
      (
        await gatedHandler(
          { requestId: 'p5', toolName: 'task_retry', input: { taskRef: 'WR1', async: true } },
          sig,
        )
      ).outcome,
    ).toBe('deny');
    expect(
      (
        await gatedHandler(
          {
            requestId: 'p6',
            toolName: 'task_retry',
            input: { taskRef: 'WR1', async: true, roleId: 'explorer' },
          },
          sig,
        )
      ).outcome,
    ).toBe('allow');

    // 3. Unassigned task objective override changes inferred read-only vs write role
    expect(
      (
        await gatedHandler(
          {
            requestId: 'p7',
            toolName: 'task_retry',
            input: { taskRef: 'INF1', async: true, objective: 'Inspect and review logs' },
          },
          sig,
        )
      ).outcome,
    ).toBe('allow');
    expect(
      (
        await gatedHandler(
          {
            requestId: 'p8',
            toolName: 'task_retry',
            input: { taskRef: 'INF1', async: true, objective: 'Implement database migration fix' },
          },
          sig,
        )
      ).outcome,
    ).toBe('deny');

    // 4. Sync task_retry is also denied by gatedHandler under plan_approval, and direct retryTask rejects readonly_only
    expect(
      (
        await gatedHandler(
          { requestId: 'p9', toolName: 'task_retry', input: { taskRef: 'WR1' } },
          sig,
        )
      ).outcome,
    ).toBe('deny');
    const roOnlyWs = app.workSessions.createWorkSession({
      title: 'Readonly-only Sync Retry',
      goal: 'Verify sync retryTask denies write tasks under readonly_only',
      cwd: dir,
      useWorktree: false,
      policy: { phaseGate: 'readonly_only' },
    });
    const roOnlyWrite = app.sessionTasks.upsertTask('work_session', roOnlyWs.id, {
      key: 'WR_RO',
      title: 'Modify module',
      objective: 'Implement code changes',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(roOnlyWrite.id, { status: 'failed', attempts: 1, error: 'transient' });
    await expect(app.sessionTasks.retryTask(roOnlyWs.id, 'WR_RO')).rejects.toThrow(/Permission denied/i);

    // 5. Real OrcIpcServer HTTP /tools/call allows RO1 async retry and blocks WR1 under phaseGate
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: (scope) => ({
        mode: scope?.taskKey ? 'task_worker' : 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: scope?.sessionId ?? ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        ...(scope?.taskKey ? { taskKey: scope.taskKey } : {}),
        cwd: dir,
        permissionMode: resolveScopedWorkSessionPermissionMode(app, ws, scope, 'auto'),
      }),
      isWorkspaceReadOnly: () => isWorkSessionWriteGated(app, ws.id),
      isReadOnlyPluginInvocation: (toolName, args) =>
        isReadOnlyTaskRunInvocation(app, ws.id, toolName, args),
    });
    const baseUrl = await ipc.start();
    try {
      const callIpc = async (name: string, args: Record<string, unknown>) => {
        const resp = await fetch(`${baseUrl}/tools/call`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ipc.token}`,
            'Content-Type': 'application/json',
            'x-orc-work-session-id': ws.id,
          },
          body: JSON.stringify({ name, arguments: args }),
        });
        return (await resp.json()) as {
          ok: boolean;
          result: { content: string; isError: boolean };
        };
      };

      const wrBlocked = await callIpc('task_retry', {
        taskRef: 'WR1',
        async: true,
        requestId: 'ipc-wr-1',
      });
      expect(wrBlocked.result.isError).toBe(true);
      expect(wrBlocked.result.content).toContain('read-only phase gate');
      expect(workerCalls).toBe(0);

      const roDispatchedResp = await callIpc('task_retry', {
        taskRef: 'RO1',
        async: true,
        requestId: 'ipc-ro-1',
      });
      expect(roDispatchedResp.ok).toBe(true);
      expect(roDispatchedResp.result.isError).toBe(false);
      const roDispatched = JSON.parse(roDispatchedResp.result.content) as TaskRetryDispatchResult;
      expect(roDispatched.dispatchedKeys).toEqual(['RO1']);

      const waitedResp = await callIpc('task_wait', {
        runId: roDispatched.runId,
        maxWaitMs: 2000,
      });
      expect(waitedResp.result.isError).toBe(false);
      const waited = JSON.parse(waitedResp.result.content) as TaskWaitResult;
      expect(waited.status).toBe('completed');
      expect(waited.completedKeys).toEqual(['RO1']);
      expect(workerCalls).toBe(1);
    } finally {
      await ipc.close();
    }
  });

  it('handles in-flight bridge-resolve + cancelActiveDispatches same-frame race cleanly without state corruption', async () => {
    const dir = await makeTempDir('orc-a1-same-frame-race-');
    const workerStarted = createDeferred();
    const bridgeGate = createDeferred<{ text: string }>();

    const bridge = new FakeBridge(async () => {
      workerStarted.resolve();
      return await bridgeGate.promise;
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'In-flight Same-Frame Cancel/Complete Race',
      goal: 'Verify atomic rollback when resolve and cancel fire in the same tick',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'In-flight race task',
      objective: 'Resolve in same frame as cancelActiveDispatches',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'prior failure' });

    const dispatched = app.sessionTasks.dispatchRetryTask(ws.id, 'T1', {
      requestId: 'same-frame-1',
      enforceRetryLimit: true,
    });
    await workerStarted.promise;
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.attempts).toBe(2);

    // Fire bridge resolve AND explicit session cancel in the exact same synchronous turn
    bridgeGate.resolve({ text: '## Summary\nResolved in same frame as cancel.' });
    app.sessionTasks.cancelActiveDispatches(ws.id);

    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      maxWaitMs: 2000,
    });
    expect(waited.status).toBe('completed');
    expect(waited.failedKeys).toEqual([]);

    // Post-bridge abort guard cleanly rolled back task to pending with prior attempts (1), never corrupted
    const afterTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(afterTask.status).toBe('pending');
    expect(afterTask.attempts).toBe(1);
    expect(afterTask.error).toBeUndefined();
  });
});

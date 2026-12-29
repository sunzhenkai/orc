import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { isReadOnlyTaskRunForStore } from '../src/adapters/ipc/ipc-scope-policy.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type { TaskDispatchResult, TaskWaitResult } from '../src/app/task-dispatch-manager.js';
import type { WorkSession } from '../src/domain/types.js';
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

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s140',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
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

describe('S-140 P0-1: async task_dispatch / task_wait, abort rollback, split attempts=0 & IPC readonly exemption', () => {
  it('task_dispatch returns immediately (<500ms) and task_wait timeout keeps background worker running until done', async () => {
    const dir = await makeTempDir('orc-s140-async-timeout-');
    const workerStarted = createDeferred();
    const gate = createDeferred();
    let workerSignal: AbortSignal | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      workerSignal = req.signal;
      workerStarted.resolve();
      await gate.promise;
      return {
        text: '## Summary\nAsync worker finished.\n## Artifacts\n- src/async.ts',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Async dispatch timeout test',
      goal: 'Verify timeout does not kill worker',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Slow scout',
      objective: 'Scan repo asynchronously',
      roleId: 'explorer',
    });

    const tools = getSessionTaskTools(app, ws);
    const dispatchTool = tools.get('task_dispatch')!;
    const waitTool = tools.get('task_wait')!;
    const noopSignal = new AbortController().signal;

    const startedAt = Date.now();
    const dispatchRaw = await dispatchTool.execute(
      { mode: 'next_wave' },
      { runId: 'call_dispatch_1', sessionId: ws.transcriptSessionId, signal: noopSignal },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(dispatchRaw.isError).toBe(false);
    expect(elapsedMs).toBeLessThan(500);
    const dispatched = JSON.parse(dispatchRaw.content) as TaskDispatchResult;
    expect(dispatched.runId).toMatch(/^run_/);
    expect(dispatched.dispatchedKeys).toEqual(['T1']);
    expect(dispatched.alreadyRunningKeys).toEqual([]);
    expect(dispatched.status).toBe('running');

    await workerStarted.promise;

    // First task_wait hits maxWaitMs timeout: worker must remain alive, not rolled back, not paused
    const wait1Raw = await waitTool.execute(
      { runId: dispatched.runId, maxWaitMs: 60 },
      { runId: 'call_wait_1', sessionId: ws.transcriptSessionId, signal: noopSignal },
    );
    expect(wait1Raw.isError).toBe(false);
    const wait1 = JSON.parse(wait1Raw.content) as TaskWaitResult;
    expect(wait1.runId).toBe(dispatched.runId);
    expect(wait1.status).toBe('running');
    expect(wait1.timedOut).toBe(true);
    expect(wait1.runningKeys).toContain('T1');
    expect(workerSignal?.aborted).toBe(false);

    const midTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(midTask.status).toBe('in_progress');
    expect(midTask.attempts).toBe(1);
    expect(app.workSessions.getWorkSession(ws.id).status).not.toBe('paused');

    // Release slow worker and collect final completion via second task_wait
    gate.resolve();
    const wait2Raw = await waitTool.execute(
      { runId: dispatched.runId, maxWaitMs: 2000 },
      { runId: 'call_wait_2', sessionId: ws.transcriptSessionId, signal: noopSignal },
    );
    expect(wait2Raw.isError).toBe(false);
    const wait2 = JSON.parse(wait2Raw.content) as TaskWaitResult;
    expect(wait2.status).toBe('completed');
    expect(wait2.timedOut).toBe(false);
    expect(wait2.completedKeys).toEqual(['T1']);
    expect(wait2.failedKeys).toEqual([]);
    expect(wait2.waveResult).toBeDefined();
    expect(wait2.waveResult!.allDone).toBe(true);
    expect(wait2.waveResult!.sessionPaused).toBeUndefined();
    expect(wait2.waveResult!.executed).toHaveLength(1);
    expect(wait2.waveResult!.executed[0]?.key).toBe('T1');
    expect(wait2.waveResult!.executed[0]?.status).toBe('done');
    expect(wait2.waveResult!.executed[0]?.summary).toBe('Async worker finished.');
    expect(wait2.waveResult!.executed[0]?.artifacts).toEqual(['src/async.ts']);

    const finalTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(finalTask.status).toBe('done');
    expect(finalTask.attempts).toBe(1);
    expect(app.workSessions.getWorkSession(ws.id).status).not.toBe('paused');
  });

  it('task_wait caller AbortSignal cancels waiting without aborting the background worker', async () => {
    const dir = await makeTempDir('orc-s140-wait-abort-');
    const workerStarted = createDeferred();
    const gate = createDeferred();
    let workerSignal: AbortSignal | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      workerSignal = req.signal;
      workerStarted.resolve();
      await gate.promise;
      return { text: '## Summary\nSurvived caller abort.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Caller abort test',
      goal: 'Caller disconnect must not kill background worker',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Long worker',
      objective: 'Run independently of waiter signal',
      roleId: 'explorer',
    });

    const tools = getSessionTaskTools(app, ws);
    const dispatchTool = tools.get('task_dispatch')!;
    const waitTool = tools.get('task_wait')!;

    const dispatchRaw = await dispatchTool.execute(
      { mode: 'next_wave' },
      { runId: 'call_dispatch', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    const dispatched = JSON.parse(dispatchRaw.content) as TaskDispatchResult;
    await workerStarted.promise;

    const callerAc = new AbortController();
    const timer = setTimeout(() => callerAc.abort(new Error('HTTP client disconnected')), 25);
    const wait1Raw = await waitTool
      .execute(
        { runId: dispatched.runId, maxWaitMs: 5000 },
        { runId: 'call_wait_abort', sessionId: ws.transcriptSessionId, signal: callerAc.signal },
      )
      .finally(() => clearTimeout(timer));

    expect(wait1Raw.isError).toBe(false);
    const wait1 = JSON.parse(wait1Raw.content) as TaskWaitResult;
    expect(wait1.status).toBe('running');
    expect(wait1.timedOut).toBe(false);
    expect(wait1.cancelledWait).toBe(true);
    expect(wait1.runningKeys).toEqual(['T1']);
    expect(workerSignal?.aborted).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.status).toBe('in_progress');

    gate.resolve();
    const wait2Raw = await waitTool.execute(
      { runId: dispatched.runId, maxWaitMs: 2000 },
      { runId: 'call_wait_final', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    const wait2 = JSON.parse(wait2Raw.content) as TaskWaitResult;
    expect(wait2.status).toBe('completed');
    expect(wait2.completedKeys).toEqual(['T1']);
    expect(wait2.waveResult?.executed[0]?.status).toBe('done');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.status).toBe('done');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.attempts).toBe(1);
  });

  it('repeated task_dispatch skips already-running tasks and reports alreadyRunningKeys', async () => {
    const dir = await makeTempDir('orc-s140-dedupe-');
    const workerStarted = createDeferred();
    const gate = createDeferred();

    const bridge = new FakeBridge(async () => {
      workerStarted.resolve();
      await gate.promise;
      return { text: '## Summary\nExecuted once.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Dedupe dispatch test',
      goal: 'Skip already running tasks',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'First wave task',
      objective: 'Run once',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Dependent task',
      objective: 'Waits for T1',
      dependsOn: ['T1'],
      roleId: 'explorer',
    });

    const tools = getSessionTaskTools(app, ws);
    const dispatchTool = tools.get('task_dispatch')!;
    const waitTool = tools.get('task_wait')!;
    const sig = new AbortController().signal;

    const first = JSON.parse(
      (await dispatchTool.execute({ mode: 'next_wave' }, { runId: 'd1', sessionId: ws.transcriptSessionId, signal: sig })).content,
    ) as TaskDispatchResult;
    expect(first.dispatchedKeys).toEqual(['T1']);
    expect(first.alreadyRunningKeys).toEqual([]);

    await workerStarted.promise;

    const dupWave = JSON.parse(
      (await dispatchTool.execute({ mode: 'next_wave' }, { runId: 'd2', sessionId: ws.transcriptSessionId, signal: sig })).content,
    ) as TaskDispatchResult;
    expect(dupWave.dispatchedKeys).toEqual([]);
    expect(dupWave.alreadyRunningKeys).toEqual(['T1']);
    expect(dupWave.inProgressKeys).toEqual(['T1']);
    expect(dupWave.status).toBe('running');

    const dupSingle = JSON.parse(
      (await dispatchTool.execute({ mode: 'single', taskRef: 'T1' }, { runId: 'd3', sessionId: ws.transcriptSessionId, signal: sig })).content,
    ) as TaskDispatchResult;
    expect(dupSingle.dispatchedKeys).toEqual([]);
    expect(dupSingle.alreadyRunningKeys).toEqual(['T1']);
    expect(dupSingle.status).toBe('running');

    gate.resolve();
    const waited = JSON.parse(
      (await waitTool.execute({ runId: first.runId, maxWaitMs: 2000 }, { runId: 'w1', sessionId: ws.transcriptSessionId, signal: sig })).content,
    ) as TaskWaitResult;
    expect(waited.status).toBe('completed');
    expect(bridge.calls).toHaveLength(1);
  });

  it('runTask explicit signal abort rolls back to pending and restores prior attempts without incrementing', async () => {
    const dir = await makeTempDir('orc-s140-abort-attempts-');
    let entered = createDeferred();

    const bridge = new FakeBridge(
      (req: ExecuteAgentRequest) =>
        new Promise((_resolve, reject) => {
          entered.resolve();
          if (req.signal?.aborted) {
            reject(makeAbortError());
            return;
          }
          req.signal?.addEventListener('abort', () => reject(makeAbortError()), { once: true });
        }),
    );

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Abort rollback test',
      goal: 'Restore prior attempts on explicit signal abort',
      cwd: dir,
    });

    // Case 1: prior attempts === 0
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A0',
      title: 'Fresh task',
      objective: 'Aborted on first attempt',
      roleId: 'explorer',
    });
    const ac0 = new AbortController();
    const run0 = app.sessionTasks.runTask(ws.id, 'A0', { signal: ac0.signal });
    await entered.promise;
    ac0.abort(makeAbortError());
    await expect(run0).rejects.toThrow();

    const afterA0 = app.store.getSessionTaskByKey('work_session', ws.id, 'A0')!;
    expect(afterA0.status).toBe('pending');
    expect(afterA0.attempts).toBe(0);

    // Case 2: prior attempts === 1
    entered = createDeferred();
    const createdA1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A1',
      title: 'Retried task',
      objective: 'Aborted on retry attempt',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(createdA1.id, {
      status: 'failed',
      attempts: 1,
      error: 'previous failure',
    });

    const ac1 = new AbortController();
    const run1 = app.sessionTasks.runTask(ws.id, 'A1', { signal: ac1.signal });
    await entered.promise;
    ac1.abort(makeAbortError());
    await expect(run1).rejects.toThrow();

    const afterA1 = app.store.getSessionTaskByKey('work_session', ws.id, 'A1')!;
    expect(afterA1.status).toBe('pending');
    expect(afterA1.attempts).toBe(1);
  });

  it('splitDynamicTask creates all subtasks with attempts === 0 for previously failed tasks (attempts=1 and attempts=2)', async () => {
    const dir = await makeTempDir('orc-s140-split-attempts-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Split attempts test',
      goal: 'Ensure split subtasks start with fresh attempts=0',
      cwd: dir,
    });

    const f1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'F1',
      title: 'Failed once',
      objective: 'Original task failed once',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(f1.id, { status: 'failed', attempts: 1, error: 'err1' });

    const f2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'F2',
      title: 'Failed twice',
      objective: 'Original task failed twice',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(f2.id, { status: 'failed', attempts: 2, error: 'err2' });

    const split1 = app.sessionTasks.splitDynamicTask(ws.id, 'F1', [
      { key: 'F1A', title: 'Part A' },
      { key: 'F1B', title: 'Part B' },
    ]);
    expect(split1.originalTask.status).toBe('skipped');
    expect(split1.subTasks).toHaveLength(2);
    for (const sub of split1.subTasks) {
      expect(sub.status).toBe('pending');
      expect(sub.attempts).toBe(0);
      expect(app.store.getSessionTaskById(sub.id)!.attempts).toBe(0);
    }

    const split2 = app.sessionTasks.splitDynamicTask(ws.id, 'F2', [
      { key: 'F2A', title: 'Sub 1' },
      { key: 'F2B', title: 'Sub 2' },
    ]);
    expect(split2.originalTask.status).toBe('skipped');
    expect(split2.subTasks).toHaveLength(2);
    for (const sub of split2.subTasks) {
      expect(sub.status).toBe('pending');
      expect(sub.attempts).toBe(0);
      expect(app.store.getSessionTaskById(sub.id)!.attempts).toBe(0);
    }
  });

  it('isReadOnlyTaskRunForStore handles task_dispatch readonly vs write tasks and sessionTasks.close() cleans active dispatches', async () => {
    const dir = await makeTempDir('orc-s140-ro-and-close-');
    const workerStarted = createDeferred();
    let workerAborted = false;

    const bridge = new FakeBridge(
      (req: ExecuteAgentRequest) =>
        new Promise((_resolve, reject) => {
          workerStarted.resolve();
          const onAbort = (): void => {
            workerAborted = true;
            reject(makeAbortError('closed'));
          };
          if (req.signal?.aborted) {
            onAbort();
            return;
          }
          req.signal?.addEventListener('abort', onAbort, { once: true });
        }),
    );

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Readonly exemption & close test',
      goal: 'Verify IPC readonly check and close cleanup',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'R1',
      title: 'Explorer task',
      objective: 'Readonly inspect',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'R2',
      title: 'Oracle task',
      objective: 'Readonly analysis',
      roleId: 'oracle',
    });

    // All runnable targets are read-only
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_dispatch', { mode: 'next_wave' }),
    ).toBe(true);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'orc_task_dispatch', {
        mode: 'batch',
        taskKeys: ['R1', 'R2'],
      }),
    ).toBe(true);

    // Add a write task: mixed batch or next_wave must return false, pure readonly subset stays true
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'W1',
      title: 'Fixer task',
      objective: 'Edit files',
      roleId: 'fixer',
    });
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_dispatch', {
        mode: 'batch',
        taskKeys: ['R1', 'R2'],
      }),
    ).toBe(true);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_dispatch', {
        mode: 'batch',
        taskKeys: ['R1', 'W1'],
      }),
    ).toBe(false);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_dispatch', {
        mode: 'single',
        taskRef: 'W1',
      }),
    ).toBe(false);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_dispatch', { mode: 'next_wave' }),
    ).toBe(false);

    // Start an active background dispatch and verify sessionTasks.close() aborts and clears it
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'single',
      taskRef: 'R1',
    });
    await workerStarted.promise;

    app.sessionTasks.close();
    expect(workerAborted).toBe(true);
    await expect(
      app.sessionTasks.waitForDispatch(ws.id, { runId: dispatched.runId }),
    ).rejects.toThrow(/not found/i);

    const settledSnapshot = await app.sessionTasks.waitForDispatch(ws.id);
    expect(settledSnapshot.runId).toBe('');
    expect(settledSnapshot.status).toBe('completed');

    // Allow aborted runTask cleanup microtask to settle before afterEach closes SQLite
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
});

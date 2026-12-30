import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  classifyTaskForDynamicBackfill,
  hasConcurrencyConflictWithActive,
} from '../src/app/session-task-service.js';
import { resolveDynamicBackfillEnabled } from '../src/domain/efficiency-flags.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s188-b6',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

function createDeferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function taskKeyFromPrompt(prompt: string): string {
  const m = /# Task Execution Brief:\s*[^\s]+\s*·\s*([A-Z0-9_-]+)/u.exec(prompt);
  return m?.[1] ?? 'UNKNOWN';
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 2 B6: dynamic backfill scheduling', () => {
  it('1 long + 2 short read-only tasks: starts 3rd task immediately when 1st short finishes, obeys concurrency cap, and guarantees zero duplicate execution', async () => {
    const dir = await makeTempDir('orc-s188-b6-1long2short-');
    const longStarted = createDeferred();
    const longGate = createDeferred();
    const short2Started = createDeferred();
    const events: string[] = [];
    const runCounts = new Map<string, number>();
    let activeCount = 0;
    let peakActive = 0;
    let longFinished = false;
    let short2StartedBeforeLongFinished = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = taskKeyFromPrompt(req.input);
      runCounts.set(key, (runCounts.get(key) ?? 0) + 1);
      activeCount += 1;
      peakActive = Math.max(peakActive, activeCount);
      events.push(`start:${key}`);
      try {
        if (key === 'T_LONG') {
          longStarted.resolve();
          await longGate.promise;
          longFinished = true;
        } else if (key === 'T_SHORT_2') {
          short2StartedBeforeLongFinished = !longFinished;
          short2Started.resolve();
        }
        return { text: `## Summary\n${key} done.` };
      } finally {
        events.push(`end:${key}`);
        activeCount -= 1;
      }
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B6 1 long + 2 short',
      goal: 'Verify 3rd read-only task backfills before long finishes',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_LONG',
      title: 'Long scan',
      objective: 'Inspect src/long.ts thoroughly',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_SHORT_1',
      title: 'Short scan 1',
      objective: 'Inspect src/short1.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_SHORT_2',
      title: 'Short scan 2',
      objective: 'Inspect src/short2.ts',
      roleId: 'explorer',
    });

    // Dispatch via TaskDispatchManager (async dispatchWave) with concurrency=2
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'batch',
      taskKeys: ['T_LONG', 'T_SHORT_1', 'T_SHORT_2'],
      concurrency: 2,
      permissionMode: 'auto',
    });
    expect(dispatched.dynamicBackfill).toBe(true);
    expect(dispatched.dispatchedKeys).toEqual(['T_LONG', 'T_SHORT_1', 'T_SHORT_2']);

    await longStarted.promise;
    // Wait specifically until T_SHORT_2 starts WHILE T_LONG is still blocked on longGate!
    await short2Started.promise;
    expect(short2StartedBeforeLongFinished).toBe(true);

    // A duplicate dispatchWave while running MUST NOT re-dispatch any task in the batch
    const dupDispatch = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'batch',
      taskKeys: ['T_LONG', 'T_SHORT_1', 'T_SHORT_2'],
      concurrency: 2,
      permissionMode: 'auto',
    });
    expect(dupDispatch.dispatchedKeys).toEqual([]);

    longGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      maxWaitMs: 5000,
    });
    expect(waited.status).toBe('completed');
    expect(waited.failedKeys).toEqual([]);
    expect(waited.waveResult?.allDone).toBe(true);
    expect(waited.waveResult?.dynamicBackfillUsed).toBe(true);
    expect(waited.waveResult?.backfilledKeys).toContain('T_SHORT_2');
    expect(peakActive).toBe(2);
    expect(runCounts.get('T_LONG')).toBe(1);
    expect(runCounts.get('T_SHORT_1')).toBe(1);
    expect(runCounts.get('T_SHORT_2')).toBe(1);
    expect(events.indexOf('start:T_SHORT_2')).toBeLessThan(events.indexOf('end:T_LONG'));
  });

  it('recomputes newly satisfied dependencies inside the same approved batch and backfills read-only dependent immediately', async () => {
    const dir = await makeTempDir('orc-s188-b6-deps-');
    const longGate = createDeferred();
    const depChildStarted = createDeferred();
    let longDone = false;
    let depChildStartedBeforeLongDone = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = taskKeyFromPrompt(req.input);
      if (key === 'T_LONG') {
        await longGate.promise;
        longDone = true;
      } else if (key === 'T_DEP_CHILD') {
        depChildStartedBeforeLongDone = !longDone;
        depChildStarted.resolve();
      }
      return { text: `## Summary\n${key} done.` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B6 dependency recompute',
      goal: 'Unlock dependent read-only task in same batch once dep finishes',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_LONG',
      title: 'Long scout',
      objective: 'Inspect src/a.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_SHORT_PARENT',
      title: 'Short parent',
      objective: 'Inspect src/b.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_DEP_CHILD',
      title: 'Dependent read-only review',
      objective: 'Review src/b.ts findings',
      dependsOn: ['T_SHORT_PARENT'],
      roleId: 'reviewer',
    });

    const wavePromise = app.sessionTasks.runTaskWave(ws.id, {
      mode: 'batch',
      taskKeys: ['T_LONG', 'T_SHORT_PARENT', 'T_DEP_CHILD'],
      concurrency: 2,
      permissionMode: 'auto',
    });

    await depChildStarted.promise;
    expect(depChildStartedBeforeLongDone).toBe(true);

    longGate.resolve();
    const res = await wavePromise;
    expect(res.allDone).toBe(true);
    expect(res.backfilledKeys).toEqual(['T_DEP_CHILD']);
  });

  it('serializes tasks with shared write paths, unclear scope, and blocks write-capable backfill alongside active peers', async () => {
    // Unit-check classifier directly
    const wA1 = classifyTaskForDynamicBackfill({
      title: 'Edit auth',
      objective: 'Update src/app/auth.ts token logic',
      acceptance: '',
      roleId: 'fixer',
    });
    const wA2 = classifyTaskForDynamicBackfill({
      title: 'Fix auth',
      objective: 'Patch src/app/auth.ts refresh path',
      acceptance: '',
      roleId: 'fixer',
    });
    const unclear = classifyTaskForDynamicBackfill({
      title: 'Refactor',
      objective: 'Clean up everything across the project',
      acceptance: '',
      roleId: 'fixer',
    });
    const ro = classifyTaskForDynamicBackfill({
      title: 'Inspect',
      objective: 'Inspect src/app/other.ts',
      acceptance: '',
      roleId: 'explorer',
    });
    expect(wA1.isReadOnly).toBe(false);
    expect(wA1.writePaths).toEqual(['src/app/auth.ts']);
    expect(hasConcurrencyConflictWithActive(wA2, [wA1])).toBe(true);
    expect(unclear.unclearScope).toBe(true);
    expect(hasConcurrencyConflictWithActive(unclear, [ro])).toBe(true);
    expect(hasConcurrencyConflictWithActive(ro, [wA1])).toBe(false);

    // End-to-end serialization in runTaskWave with concurrency=2
    const dir = await makeTempDir('orc-s188-b6-write-serial-');
    let activeNow = 0;
    let peakSharedWrite = 0;
    const timeline: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = taskKeyFromPrompt(req.input);
      activeNow += 1;
      peakSharedWrite = Math.max(peakSharedWrite, activeNow);
      timeline.push(`start:${key}`);
      await new Promise((r) => setTimeout(r, 20));
      timeline.push(`end:${key}`);
      activeNow -= 1;
      return { text: `## Summary\n${key} done.` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B6 write serialization',
      goal: 'Serialize shared write paths and unclear scope',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'W1',
      title: 'Edit auth part 1',
      objective: 'Modify src/app/auth.ts',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'W2',
      title: 'Edit auth part 2',
      objective: 'Update src/app/auth.ts',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'U3',
      title: 'Unclear refactor',
      objective: 'Refactor architecture broadly',
      roleId: 'fixer',
    });

    const res = await app.sessionTasks.runTaskWave(ws.id, {
      mode: 'batch',
      taskKeys: ['W1', 'W2', 'U3'],
      concurrency: 2,
      permissionMode: 'auto',
    });
    expect(res.allDone).toBe(true);
    expect(peakSharedWrite).toBe(1);
    expect(timeline).toEqual([
      'start:W1',
      'end:W1',
      'start:W2',
      'end:W2',
      'start:U3',
      'end:U3',
    ]);
  });

  it('preserves execution identity during approval yield while letting independent read-only task backfill within concurrency cap', async () => {
    const dir = await makeTempDir('orc-s188-b6-approval-yield-');
    const longGate = createDeferred();
    const approvalEntered = createDeferred();
    const approvalRelease = createDeferred<'allow_once'>();
    const backfillFinished = createDeferred();
    const workerSessionByKey = new Map<string, string>();
    let activeCompute = 0;
    let peakActiveCompute = 0;
    let backfillRanDuringApproval = false;
    let inApprovalWait = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = taskKeyFromPrompt(req.input);
      workerSessionByKey.set(key, req.sessionId);
      activeCompute += 1;
      peakActiveCompute = Math.max(peakActiveCompute, activeCompute);
      try {
        if (key === 'T_LONG') {
          await longGate.promise;
        } else if (key === 'T_APPROVAL') {
          // Simulate interactive approval pause inside worker execution
          activeCompute -= 1;
          inApprovalWait = true;
          try {
            const decision = await req.onAskPermission?.(
              {
                requestId: 'perm_b6_1',
                toolName: 'read_file',
                toolKind: 'read',
                input: { path: 'src/secret.ts' },
              },
              'tool',
            );
            expect(decision).toBe('allow_once');
          } finally {
            inApprovalWait = false;
            activeCompute += 1;
            peakActiveCompute = Math.max(peakActiveCompute, activeCompute);
          }
        } else if (key === 'T_BACKFILL') {
          backfillRanDuringApproval = inApprovalWait;
          backfillFinished.resolve();
        }
        return { text: `## Summary\n${key} done.` };
      } finally {
        activeCompute -= 1;
      }
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B6 approval yield',
      goal: 'Yield slot during approval while keeping task identity',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_LONG',
      title: 'Long scout',
      objective: 'Inspect src/a.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_APPROVAL',
      title: 'Approval scout',
      objective: 'Inspect src/b.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_BACKFILL',
      title: 'Backfill scout',
      objective: 'Inspect src/c.ts',
      roleId: 'explorer',
    });

    const wavePromise = app.sessionTasks.runTaskWave(ws.id, {
      mode: 'batch',
      taskKeys: ['T_LONG', 'T_APPROVAL', 'T_BACKFILL'],
      concurrency: 2,
      permissionMode: 'auto',
      callbacks: {
        onAskPermission: async () => {
          approvalEntered.resolve();
          return approvalRelease.promise;
        },
      },
    });

    await approvalEntered.promise;
    const midApprovalTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T_APPROVAL')!;
    expect(midApprovalTask.status).toBe('waiting_approval');
    const savedWorkerSessionId = midApprovalTask.workerSessionId;

    // Independent read-only T_BACKFILL runs & finishes while T_APPROVAL is waiting for user approval!
    await backfillFinished.promise;
    expect(backfillRanDuringApproval).toBe(true);

    approvalRelease.resolve('allow_once');
    longGate.resolve();
    const res = await wavePromise;

    expect(res.allDone).toBe(true);
    expect(peakActiveCompute).toBeLessThanOrEqual(2);
    const finalApprovalTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T_APPROVAL')!;
    expect(finalApprovalTask.status).toBe('done');
    expect(finalApprovalTask.attempts).toBe(1);
    expect(finalApprovalTask.workerSessionId).toBe(savedWorkerSessionId);
    expect(workerSessionByKey.get('T_APPROVAL')).toBe(savedWorkerSessionId);
  });

  it('stops backfilling immediately on task failure, session pause, or cancel', async () => {
    // 1. Stop on failure
    {
      const dir = await makeTempDir('orc-s188-b6-stop-fail-');
      const longGate = createDeferred();
      const startedKeys: string[] = [];

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        const key = taskKeyFromPrompt(req.input);
        startedKeys.push(key);
        if (key === 'T_LONG') {
          await longGate.promise;
          return { text: '## Summary\nLong done.' };
        }
        if (key === 'T_FAIL') {
          throw new Error('Synthetic failure');
        }
        return { text: '## Summary\nShould not backfill.' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProviders(app);

      const ws = app.workSessions.createWorkSession({
        title: 'B6 stop on fail',
        goal: 'Stop backfill on failure',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_LONG',
        title: 'Long',
        objective: 'Inspect src/a.ts',
        roleId: 'explorer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_FAIL',
        title: 'Failing short',
        objective: 'Inspect src/b.ts',
        roleId: 'explorer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_QUEUED',
        title: 'Queued',
        objective: 'Inspect src/c.ts',
        roleId: 'explorer',
      });

      const p = app.sessionTasks.runTaskWave(ws.id, {
        mode: 'batch',
        taskKeys: ['T_LONG', 'T_FAIL', 'T_QUEUED'],
        concurrency: 2,
        permissionMode: 'auto',
      });
      await new Promise((r) => setTimeout(r, 30));
      longGate.resolve();
      const res = await p;

      expect(res.failedKeys).toEqual(['T_FAIL']);
      expect(res.backfillStoppedReason).toBe('task_failed');
      expect(startedKeys).not.toContain('T_QUEUED');
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T_QUEUED')?.status).toBe(
        'pending',
      );
    }

    // 2. Stop on session pause
    {
      const dir = await makeTempDir('orc-s188-b6-stop-pause-');
      const longGate = createDeferred();
      const short1Started = createDeferred();
      const short1Gate = createDeferred();
      const startedKeys: string[] = [];

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        const key = taskKeyFromPrompt(req.input);
        startedKeys.push(key);
        if (key === 'T_LONG') {
          await longGate.promise;
        } else if (key === 'T_SHORT_1') {
          short1Started.resolve();
          await short1Gate.promise;
        }
        return { text: `## Summary\n${key} done.` };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProviders(app);

      const ws = app.workSessions.createWorkSession({
        title: 'B6 stop on pause',
        goal: 'Stop backfill when session paused',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_LONG',
        title: 'Long',
        objective: 'Inspect src/a.ts',
        roleId: 'explorer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_SHORT_1',
        title: 'Short 1',
        objective: 'Inspect src/b.ts',
        roleId: 'explorer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_QUEUED',
        title: 'Queued',
        objective: 'Inspect src/c.ts',
        roleId: 'explorer',
      });

      const p = app.sessionTasks.runTaskWave(ws.id, {
        mode: 'batch',
        taskKeys: ['T_LONG', 'T_SHORT_1', 'T_QUEUED'],
        concurrency: 2,
        permissionMode: 'auto',
      });

      await short1Started.promise;
      app.sessionTasks.pauseSession(ws.id, 'Paused by operator');
      short1Gate.resolve();
      longGate.resolve();
      const res = await p;

      expect(res.sessionPaused).toBe(true);
      expect(res.backfillStoppedReason).toBe('session_paused');
      expect(startedKeys).not.toContain('T_QUEUED');
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T_QUEUED')?.status).toBe(
        'pending',
      );
    }

    // 3. Stop on cancel (AbortSignal)
    {
      const dir = await makeTempDir('orc-s188-b6-stop-cancel-');
      const ac = new AbortController();
      const short1Started = createDeferred();
      const startedKeys: string[] = [];

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        const key = taskKeyFromPrompt(req.input);
        startedKeys.push(key);
        if (key === 'T_SHORT_1') {
          short1Started.resolve();
        }
        await new Promise<void>((_, reject) => {
          if (req.signal.aborted) {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            return;
          }
          req.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
        return { text: '## Summary\nunreachable' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProviders(app);

      const ws = app.workSessions.createWorkSession({
        title: 'B6 stop on cancel',
        goal: 'Stop backfill on cancel',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_LONG',
        title: 'Long',
        objective: 'Inspect src/a.ts',
        roleId: 'explorer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_SHORT_1',
        title: 'Short 1',
        objective: 'Inspect src/b.ts',
        roleId: 'explorer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T_QUEUED',
        title: 'Queued',
        objective: 'Inspect src/c.ts',
        roleId: 'explorer',
      });

      const p = app.sessionTasks.runTaskWave(ws.id, {
        mode: 'batch',
        taskKeys: ['T_LONG', 'T_SHORT_1', 'T_QUEUED'],
        concurrency: 2,
        permissionMode: 'auto',
        signal: ac.signal,
      });

      await short1Started.promise;
      ac.abort(new Error('User cancelled wave'));
      const res = await p;

      expect(res.backfillStoppedReason).toBe('cancelled');
      expect(startedKeys).not.toContain('T_QUEUED');
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T_QUEUED')?.status).toBe(
        'pending',
      );
    }
  });

  it('honors ORC_EXP_DYNAMIC_BACKFILL=0 rollback switch and reverts to whole-chunk barrier scheduling', async () => {
    expect(resolveDynamicBackfillEnabled({ env: {} })).toBe(true);
    expect(resolveDynamicBackfillEnabled({ env: { ORC_EXP_DYNAMIC_BACKFILL: '0' } })).toBe(false);
    expect(resolveDynamicBackfillEnabled({ env: { ORC_EXP_DYNAMIC_BACKFILL: 'off' } })).toBe(false);

    const dir = await makeTempDir('orc-s188-b6-rollback-');
    const longGate = createDeferred();
    const short1Done = createDeferred();
    const events: string[] = [];
    let short2Started = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = taskKeyFromPrompt(req.input);
      events.push(`start:${key}`);
      if (key === 'T_LONG') {
        await longGate.promise;
      } else if (key === 'T_SHORT_2') {
        short2Started = true;
      }
      events.push(`end:${key}`);
      if (key === 'T_SHORT_1') {
        short1Done.resolve();
      }
      return { text: `## Summary\n${key} done.` };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_DYNAMIC_BACKFILL: '0' },
    });
    openApps.push(app);
    seedProviders(app);
    expect(app.sessionTasks.isDynamicBackfillEnabled()).toBe(false);

    const ws = app.workSessions.createWorkSession({
      title: 'B6 rollback switch',
      goal: 'Revert to whole-chunk barrier when ORC_EXP_DYNAMIC_BACKFILL=0',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_LONG',
      title: 'Long',
      objective: 'Inspect src/a.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_SHORT_1',
      title: 'Short 1',
      objective: 'Inspect src/b.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_SHORT_2',
      title: 'Short 2',
      objective: 'Inspect src/c.ts',
      roleId: 'explorer',
    });

    const wavePromise = app.sessionTasks.runTaskWave(ws.id, {
      mode: 'batch',
      taskKeys: ['T_LONG', 'T_SHORT_1', 'T_SHORT_2'],
      concurrency: 2,
      permissionMode: 'auto',
    });

    await short1Done.promise;
    // Give event loop a moment: under whole-chunk barrier, T_SHORT_2 MUST NOT start while T_LONG is still running!
    await new Promise((r) => setTimeout(r, 25));
    expect(short2Started).toBe(false);

    longGate.resolve();
    const res = await wavePromise;
    expect(res.allDone).toBe(true);
    expect(res.dynamicBackfillUsed).toBeUndefined();
    expect(res.backfilledKeys).toBeUndefined();
    expect(events.indexOf('end:T_LONG')).toBeLessThan(events.indexOf('start:T_SHORT_2'));
  });
});

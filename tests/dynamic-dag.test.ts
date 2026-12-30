import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  TaskRetryExhaustedError,
  type GraphMutationCommitStage,
} from '../src/app/session-task-service.js';
import {
  computeSessionTaskGraphVersion,
  DynamicDagError,
  getRunnableSessionTasks,
  isSessionTaskBlockedByFailure,
  isSessionTaskReady,
  validateSessionTaskDag,
} from '../src/domain/dag.js';
import type { WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function resolveProbeBaseDir(): string {
  const workspaceTmp = path.join(os.homedir(), 'code', 'tmp');
  return fsSync.existsSync(workspaceTmp) ? workspaceTmp : os.tmpdir();
}

async function makeIsolatedProbeDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(resolveProbeBaseDir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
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
    apiKey: 'test-key-dynamic-dag-g1-g4',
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

describe('G1: split + replan preserves protected task, full ancestor chain, execution records & persists across reopen', () => {
  for (const xStatus of ['done', 'in_progress', 'waiting_approval'] as const) {
    it(`preserves X (${xStatus}), skipped parent T, original id, attempts, worker session, and runs after replan + DB reopen`, async () => {
      const dir = await makeIsolatedProbeDir(`orc-g1-${xStatus}-`);
      const dbPath = path.join(dir, 'orc-g1.db');
      const app = createOrcApp({
        dbPath,
        orcHome: dir,
        homeDir: dir,
        bridge: new FakeBridge(),
      });
      openApps.push(app);
      seedProviders(app);

      const ws = app.workSessions.createWorkSession({
        title: `G1 split + replan (${xStatus})`,
        goal: 'Verify split parent chain and execution records survive replan',
        cwd: dir,
      });

      const parentT = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T',
        title: 'Coarse parent task',
        objective: 'Will be split into X and Y',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'D',
        title: 'Old downstream task',
        objective: 'Depends on T',
        dependsOn: ['T'],
        roleId: 'reviewer',
      });

      const splitRes = app.sessionTasks.splitDynamicTask(ws.id, 'T', [
        { key: 'X', title: 'Subtask X', objective: 'First half' },
        { key: 'Y', title: 'Subtask Y', objective: 'Second half' },
      ]);
      expect(splitRes.originalTask.status).toBe('skipped');
      const taskX = splitRes.subTasks[0]!;
      expect(taskX.key).toBe('X');
      expect(taskX.parentId).toBe(parentT.id);

      // Attach real worker session, run record, and execution state to X
      const withWorker = app.store.ensureTaskWorkerSession(taskX.id, {
        domainId: ws.domainId,
        workSessionId: ws.id,
        cwd: dir,
      });
      const workerSessionId = withWorker.workerSessionId!;
      const runRec = app.store.createRun({
        sessionId: workerSessionId,
        workSessionId: ws.id,
        sessionTaskId: taskX.id,
        harnessKind: 'native',
        agentRef: 'openai:gpt-5',
        model: 'gpt-5',
      });
      if (xStatus === 'done') {
        app.store.finishRun(runRec.id, { status: 'completed' });
      }
      app.store.updateSessionTask(taskX.id, {
        status: xStatus,
        attempts: 1,
        startedAt: new Date().toISOString(),
        ...(xStatus === 'done'
          ? { summary: 'X finished', artifacts: ['src/x.ts'], finishedAt: new Date().toISOString() }
          : {}),
      });

      const versionBefore = app.sessionTasks.getGraphVersion('work_session', ws.id);
      const replanRes = app.sessionTasks.replanRemainingTasks(
        ws.id,
        [
          {
            key: 'Z',
            title: 'Replanned downstream Z',
            objective: 'Depends on X',
            dependsOn: ['X'],
            roleId: 'reviewer',
          },
        ],
        { expectedGraphVersion: versionBefore },
      );

      expect(replanRes.graphVersion).not.toBe(versionBefore);
      expect(replanRes.keptKeys).toContain('X');
      expect(replanRes.keptKeys).toContain('T');
      expect(replanRes.removedKeys).toEqual(expect.arrayContaining(['Y', 'D']));
      expect(replanRes.removedKeys).not.toContain('T');
      expect(replanRes.removedKeys).not.toContain('X');

      const tasksAfter = app.sessionTasks.listTasks(ws.id);
      const persistedT = tasksAfter.find((t) => t.key === 'T')!;
      const persistedX = tasksAfter.find((t) => t.key === 'X')!;
      const persistedZ = tasksAfter.find((t) => t.key === 'Z')!;

      expect(persistedT).toBeDefined();
      expect(persistedT.id).toBe(parentT.id);
      expect(persistedT.status).toBe('skipped');

      expect(persistedX).toBeDefined();
      expect(persistedX.id).toBe(taskX.id);
      expect(persistedX.parentId).toBe(parentT.id);
      expect(persistedX.status).toBe(xStatus);
      expect(persistedX.attempts).toBe(1);
      expect(persistedX.workerSessionId).toBe(workerSessionId);
      expect(app.store.getSession(workerSessionId)).toBeDefined();
      expect(app.store.listRuns({ sessionTaskId: taskX.id }).map((r) => r.id)).toContain(runRec.id);

      expect(persistedZ).toBeDefined();
      expect(persistedZ.dependsOn).toEqual(['X']);

      // Valid DAG; skipped parent T is never re-executed; ONLY done X unlocks Z
      const dagCheck = validateSessionTaskDag(
        tasksAfter
          .filter((t) => Boolean(t.key) && t.taskKind !== 'proposal')
          .map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      );
      expect(dagCheck.valid).toBe(true);
      const runnableKeys = getRunnableSessionTasks(tasksAfter).map((t) => t.key);
      expect(runnableKeys).not.toContain('T');
      if (xStatus === 'done') {
        expect(runnableKeys).toEqual(['Z']);
      } else {
        expect(runnableKeys).toEqual([]);
      }

      // Close and reopen SQLite database from disk: results must remain identical
      await app.close();
      const reopened = createOrcApp({
        dbPath,
        orcHome: dir,
        homeDir: dir,
        bridge: new FakeBridge(),
      });
      openApps.push(reopened);

      const reopenedTasks = reopened.sessionTasks.listTasks(ws.id);
      expect(computeSessionTaskGraphVersion(reopenedTasks)).toBe(replanRes.graphVersion);
      const reopenedX = reopenedTasks.find((t) => t.key === 'X')!;
      const reopenedT = reopenedTasks.find((t) => t.key === 'T')!;
      expect(reopenedT.id).toBe(parentT.id);
      expect(reopenedT.status).toBe('skipped');
      expect(reopenedX.id).toBe(taskX.id);
      expect(reopenedX.parentId).toBe(parentT.id);
      expect(reopenedX.status).toBe(xStatus);
      expect(reopenedX.attempts).toBe(1);
      expect(reopenedX.workerSessionId).toBe(workerSessionId);
      expect(reopened.store.listRuns({ sessionTaskId: taskX.id }).map((r) => r.id)).toContain(
        runRec.id,
      );
    });
  }

  it('preserves keepFailed tasks and pending worker proposals during replanRemainingTasks', async () => {
    const dir = await makeIsolatedProbeDir('orc-g1-keepfailed-');
    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G1 keepFailed + proposal',
      goal: 'Keep failed task when keepFailed=true and preserve pending proposal',
      cwd: dir,
    });

    const f1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'F1',
      title: 'Failed task',
      objective: 'Failed once',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(f1.id, { status: 'failed', attempts: 1, error: 'compile err' });
    const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Worker proposed follow-up',
      objective: 'Add missing index',
      proposedByTaskRef: 'F1',
    });

    const res = app.sessionTasks.replanRemainingTasks(
      ws.id,
      [{ key: 'N1', title: 'New task', objective: 'Do new work', roleId: 'explorer' }],
      { keepFailed: true },
    );
    expect(res.keptKeys).toContain('F1');
    const all = app.sessionTasks.listTasks(ws.id);
    expect(all.find((t) => t.id === f1.id)?.status).toBe('failed');
    expect(all.find((t) => t.id === prop.id)?.status).toBe('waiting_approval');
    expect(all.find((t) => t.key === 'N1')?.status).toBe('pending');
  });
});

describe('G2: rejects structural violations, spoofing, protected deletes, and in-flight edge edits with zero mutation/events', () => {
  it('rejects parent cycle, dep cycle, cross-session parent, unknown key, same-key new-id spoofing, protected descendant delete, and normal-approval adopt', async () => {
    const dir = await makeIsolatedProbeDir('orc-g2-guards-');
    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    openApps.push(app);
    seedProviders(app);

    const ws1 = app.workSessions.createWorkSession({
      title: 'G2 primary session',
      goal: 'Verify all G2 guard rejections',
      cwd: dir,
    });
    const ws2 = app.workSessions.createWorkSession({
      title: 'G2 foreign session',
      goal: 'Foreign scope parent target',
      cwd: dir,
    });

    const foreignTask = app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'FOREIGN',
      title: 'Foreign session task',
      objective: 'In ws2',
      roleId: 'explorer',
    });

    const t1 = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'T1',
      title: 'Done upstream',
      objective: 'Completed upstream',
      roleId: 'explorer',
    });
    app.sessionTasks.completeTask(ws1.id, 'T1', 'done');

    const t2 = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'T2',
      title: 'Parent to split',
      objective: 'Split parent',
      dependsOn: ['T1'],
      roleId: 'fixer',
    });
    const split = app.sessionTasks.splitDynamicTask(ws1.id, 'T2', [
      { key: 'T2A', title: 'Child A', objective: 'Will complete' },
      { key: 'T2B', title: 'Child B', objective: 'Remains pending' },
    ]);
    app.sessionTasks.completeTask(ws1.id, 'T2A', 'Child A done');

    const t3 = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'T3',
      title: 'Pending downstream',
      objective: 'Depends on T2B',
      dependsOn: ['T2B'],
      roleId: 'reviewer',
    });
    const tWait = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'TWAIT',
      title: 'Normal worker waiting human approval',
      objective: 'Needs permission',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(tWait.id, { status: 'waiting_approval', attempts: 1 });

    let tasksChangedCount = 0;
    const unsub = app.sessionTasks.subscribe((ev) => {
      if (ev.kind === 'tasks_changed' && ev.scopeId === ws1.id) {
        tasksChangedCount += 1;
      }
    });

    const versionBefore = app.sessionTasks.getGraphVersion('work_session', ws1.id);
    const snapshotBefore = app.sessionTasks.listTasks(ws1.id);

    const expectRejected = (fn: () => unknown, expectedCode: DynamicDagError['code']): void => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DynamicDagError);
      expect((caught as DynamicDagError).code).toBe(expectedCode);
    };

    try {
      // 1. Parent chain cycle (reparent T2B under T3 while T3 is reparented under T2B)
      expectRejected(
        () =>
          app.sessionTasks.upsertTask('work_session', ws1.id, {
            id: t2.id,
            parentId: split.subTasks[1]!.id,
          }),
        'INVALID_DAG',
      );

      // 2. Dependency cycle (T2B depends on T3 while T3 depends on T2B)
      expectRejected(
        () =>
          app.sessionTasks.upsertTask('work_session', ws1.id, {
            key: 'T2B',
            dependsOn: ['T3'],
          }),
        'INVALID_DAG',
      );

      // 3. Cross-session parent reference
      expectRejected(
        () =>
          app.sessionTasks.insertDynamicTask(ws1.id, {
            key: 'TCROSS',
            title: 'Cross session child',
            parentId: foreignTask.id,
          }),
        'INVALID_DAG',
      );

      // 4. Unknown dependency key
      expectRejected(
        () =>
          app.sessionTasks.insertDynamicTask(ws1.id, {
            key: 'TUNK',
            title: 'Unknown dep',
            afterTaskKeys: ['NO_SUCH_TASK'],
          }),
        'INVALID_DAG',
      );

      // 5. Same-key new-id spoofing of protected upstream T1 via setTree
      expectRejected(
        () =>
          app.sessionTasks.setTree('work_session', ws1.id, [
            { id: 'spoofed_t1_id', key: 'T1', title: 'Spoofed T1', status: 'done' },
            { id: t2.id, key: 'T2', title: t2.title, status: 'skipped' },
          ]),
        'PROTECTED_TASK',
      );

      // 6. Deleting skipped parent T2 that has protected done child T2A
      expectRejected(
        () => app.sessionTasks.removeTask('work_session', ws1.id, 'T2'),
        'PROTECTED_TASK',
      );

      // 7. Deleting upstream T1 depended on by protected T2A
      expectRejected(
        () => app.sessionTasks.removeTask('work_session', ws1.id, 'T1'),
        'PROTECTED_TASK',
      );

      // 8. Normal worker task in waiting_approval CANNOT be adopted/rejected as proposal
      expectRejected(
        () =>
          app.sessionTasks.adoptTaskProposal(ws1.id, tWait.id, {
            action: 'adopt',
            key: 'TWAIT_ADOPTED',
          }),
        'PROTECTED_TASK',
      );

      // 9. replacesFailedTaskKeys rejects non-failed task T3
      expectRejected(
        () =>
          app.sessionTasks.insertDynamicTask(ws1.id, {
            key: 'TREM',
            title: 'Bad remediation',
            replacesFailedTaskKeys: [t3.key!],
          }),
        'INVALID_DAG',
      );

      // 10. Status forgery via task_upsert plugin tool rejected
      const tools = getSessionTaskTools(app, ws1);
      const noopSignal = new AbortController().signal;
      const forgedRes = await tools.get('task_upsert')!.execute(
        { key: 'T3', status: 'done' },
        { runId: 'call_forge', sessionId: ws1.transcriptSessionId, signal: noopSignal },
      );
      expect(forgedRes.isError).toBe(true);
      expect(JSON.parse(forgedRes.content)).toMatchObject({ code: 'PROTECTED_TASK' });

      // Verify zero mutations, identical graphVersion, and zero tasksChanged events
      expect(tasksChangedCount).toBe(0);
      expect(app.sessionTasks.getGraphVersion('work_session', ws1.id)).toBe(versionBefore);
      expect(app.sessionTasks.listTasks(ws1.id)).toEqual(snapshotBefore);
    } finally {
      unsub();
    }
  });

  it('rejects in-flight edge edits, splits, skips, role reassignments, and force-resets while a task is executing', async () => {
    const dir = await makeIsolatedProbeDir('orc-g2-inflight-');
    const workerStarted = createDeferred();
    const workerGate = createDeferred();

    const bridge = new FakeBridge(async (_req: ExecuteAgentRequest) => {
      workerStarted.resolve();
      await workerGate.promise;
      return {
        text: '## Summary\nT2 done.\n## Artifacts\n- src/t2.ts',
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge,
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G2 in-flight protection',
      goal: 'Forbid editing edges or identity of executing tasks',
      cwd: dir,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Done upstream',
      objective: 'Already complete',
      roleId: 'explorer',
    });
    app.sessionTasks.completeTask(ws.id, 'T1', 'done');

    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'In-flight worker',
      objective: 'Currently running',
      dependsOn: ['T1'],
      roleId: 'explorer',
    });

    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'single',
      taskRef: 'T2',
      concurrency: 1,
    });
    await workerStarted.promise;

    const versionDuringRun = app.sessionTasks.getGraphVersion('work_session', ws.id);
    let mutationEvents = 0;
    const unsub = app.sessionTasks.subscribe((ev) => {
      if (ev.kind === 'tasks_changed' && ev.scopeId === ws.id) mutationEvents += 1;
    });

    try {
      expect(() =>
        app.sessionTasks.insertDynamicTask(ws.id, {
          key: 'T_MID',
          title: 'Cannot splice before running T2',
          afterTaskKeys: ['T1'],
          beforeTaskKeys: ['T2'],
          expectedGraphVersion: versionDuringRun,
        }),
      ).toThrow(/PROTECTED_TASK/);

      expect(() =>
        app.sessionTasks.upsertTask('work_session', ws.id, {
          key: 'T2',
          dependsOn: [],
          expectedGraphVersion: versionDuringRun,
        }),
      ).toThrow(/PROTECTED_TASK/);

      expect(() =>
        app.sessionTasks.splitDynamicTask(
          ws.id,
          'T2',
          [
            { key: 'T2A', title: 'Part A' },
            { key: 'T2B', title: 'Part B' },
          ],
          { expectedGraphVersion: versionDuringRun },
        ),
      ).toThrow(/PROTECTED_TASK/);

      expect(() =>
        app.sessionTasks.skipTask(ws.id, 'T2', 'skip running', {
          expectedGraphVersion: versionDuringRun,
        }),
      ).toThrow(/PROTECTED_TASK/);

      expect(() =>
        app.sessionTasks.assignTaskRole(ws.id, 'T2', 'reviewer', {
          expectedGraphVersion: versionDuringRun,
        }),
      ).toThrow(/PROTECTED_TASK/);

      expect(() =>
        app.sessionTasks.setTree(
          'work_session',
          ws.id,
          [{ key: 'NEW1', title: 'Force overwrite during active run' }],
          { forceReset: true },
        ),
      ).toThrow(/PROTECTED_TASK/);

      expect(() =>
        app.sessionTasks.replaceExecutableTasks(
          ws.id,
          [{ key: 'NEW1', title: 'Force replace during active run' }],
          { force: true },
        ),
      ).toThrow(/PROTECTED_TASK/);

      expect(mutationEvents).toBe(0);
      expect(app.sessionTasks.getGraphVersion('work_session', ws.id)).toBe(versionDuringRun);
      expect(app.store.getSessionTaskById(t2.id)?.dependsOn).toEqual(['T1']);
    } finally {
      unsub();
      workerGate.resolve();
      await app.sessionTasks.waitForDispatch(ws.id, { runId: dispatched.runId, maxWaitMs: 5000 });
    }
  });

  it('exposes consistent snapshot graphVersion on all task_list views and rejects stale expectedGraphVersion with GRAPH_STALE', async () => {
    const dir = await makeIsolatedProbeDir('orc-g2-version-');
    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G2 graphVersion all views',
      goal: 'Verify graphVersion across summary, full, paginated, detail and GRAPH_STALE',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task 1',
      objective: 'Read file A',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Task 2',
      objective: 'Read file B',
      dependsOn: ['T1'],
      roleId: 'explorer',
    });

    const tools = getSessionTaskTools(app, ws);
    const noopSignal = new AbortController().signal;
    const listTool = tools.get('task_list')!;

    const summary = JSON.parse(
      (
        await listTool.execute(
          { view: 'summary' },
          { runId: 'c1', sessionId: ws.transcriptSessionId, signal: noopSignal },
        )
      ).content,
    ) as { graphVersion: string; listVersion: string };
    const full = JSON.parse(
      (
        await listTool.execute(
          { view: 'full' },
          { runId: 'c2', sessionId: ws.transcriptSessionId, signal: noopSignal },
        )
      ).content,
    ) as { graphVersion: string };
    const paged = JSON.parse(
      (
        await listTool.execute(
          { view: 'full', limit: 1 },
          { runId: 'c3', sessionId: ws.transcriptSessionId, signal: noopSignal },
        )
      ).content,
    ) as { graphVersion: string; listVersion: string };
    const detail = JSON.parse(
      (
        await listTool.execute(
          { taskRef: 'T1' },
          { runId: 'c4', sessionId: ws.transcriptSessionId, signal: noopSignal },
        )
      ).content,
    ) as { graphVersion: string; listVersion: string };

    expect(summary.graphVersion).toMatch(/^gv_[0-9a-f]{16}$/);
    expect(full.graphVersion).toBe(summary.graphVersion);
    expect(paged.graphVersion).toBe(summary.graphVersion);
    expect(detail.graphVersion).toBe(summary.graphVersion);

    // Pure log/summary update must NOT change graphVersion
    app.store.updateSessionTask(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!.id, {
      summary: 'streaming log excerpt',
      artifacts: ['src/log.txt'],
    });
    expect(app.sessionTasks.getGraphVersion('work_session', ws.id)).toBe(summary.graphVersion);

    // Valid versioned insert succeeds and advances graphVersion
    const insertRes = await tools.get('task_insert')!.execute(
      {
        key: 'T3',
        title: 'Inserted task',
        afterTaskKeys: ['T2'],
        expectedGraphVersion: summary.graphVersion,
      },
      { runId: 'c5', sessionId: ws.transcriptSessionId, signal: noopSignal },
    );
    expect(insertRes.isError).toBe(false);
    const insertedPayload = JSON.parse(insertRes.content) as { graphVersion: string };
    expect(insertedPayload.graphVersion).not.toBe(summary.graphVersion);

    // Reusing old version returns GRAPH_STALE with currentGraphVersion
    const staleRes = await tools.get('task_replan')!.execute(
      {
        expectedGraphVersion: summary.graphVersion,
        tasks: [{ key: 'T4', title: 'Stale replan' }],
      },
      { runId: 'c6', sessionId: ws.transcriptSessionId, signal: noopSignal },
    );
    expect(staleRes.isError).toBe(true);
    const stalePayload = JSON.parse(staleRes.content) as {
      code: string;
      currentGraphVersion: string;
      expectedGraphVersion: string;
    };
    expect(stalePayload.code).toBe('GRAPH_STALE');
    expect(stalePayload.expectedGraphVersion).toBe(summary.graphVersion);
    expect(stalePayload.currentGraphVersion).toBe(insertedPayload.graphVersion);
  });
});

describe('G3: atomic rollback on injected failures, dual-connection conflict, and single tasksChanged emit', () => {
  for (const stage of ['after_first_write', 'after_delete', 'before_commit'] as GraphMutationCommitStage[]) {
    it(`rolls back entire replan transaction and emits 0 events when exception is injected at '${stage}'`, async () => {
      const dir = await makeIsolatedProbeDir(`orc-g3-fault-${stage}-`);
      const app = createOrcApp({
        dbPath: ':memory:',
        orcHome: dir,
        homeDir: dir,
        bridge: new FakeBridge(),
      });
      openApps.push(app);
      seedProviders(app);

      const ws = app.workSessions.createWorkSession({
        title: `G3 fault injection (${stage})`,
        goal: 'Verify full rollback on mid-transaction exception',
        cwd: dir,
      });

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Done task',
        objective: 'Already done',
        roleId: 'explorer',
      });
      app.sessionTasks.completeTask(ws.id, 'T1', 'done');
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Removable pending task',
        objective: 'Will be deleted in replan',
        dependsOn: ['T1'],
        roleId: 'fixer',
      });

      const versionBefore = app.sessionTasks.getGraphVersion('work_session', ws.id);
      const snapshotBefore = app.sessionTasks.listTasks(ws.id);

      let emitCount = 0;
      const unsub = app.sessionTasks.subscribe((ev) => {
        if (ev.kind === 'tasks_changed' && ev.scopeId === ws.id) emitCount += 1;
      });

      app.sessionTasks.setGraphMutationCommitHook((curStage) => {
        if (curStage === stage) {
          throw new Error(`Injected failure at ${stage}`);
        }
      });

      try {
        expect(() =>
          app.sessionTasks.replanRemainingTasks(
            ws.id,
            [
              {
                key: 'T3',
                title: 'New task T3',
                objective: 'Should be rolled back',
                dependsOn: ['T1'],
                roleId: 'fixer',
              },
            ],
            { expectedGraphVersion: versionBefore },
          ),
        ).toThrow(`Injected failure at ${stage}`);

        expect(emitCount).toBe(0);
        expect(app.sessionTasks.getGraphVersion('work_session', ws.id)).toBe(versionBefore);
        expect(app.sessionTasks.listTasks(ws.id)).toEqual(snapshotBefore);

        // Clear fault hook: retry succeeds and emits tasks_changed strictly ONCE
        app.sessionTasks.setGraphMutationCommitHook(undefined);
        const committed = app.sessionTasks.replanRemainingTasks(
          ws.id,
          [
            {
              key: 'T3',
              title: 'New task T3',
              objective: 'Commits cleanly',
              dependsOn: ['T1'],
              roleId: 'fixer',
            },
          ],
          { expectedGraphVersion: versionBefore },
        );
        expect(emitCount).toBe(1);
        expect(committed.graphVersion).not.toBe(versionBefore);
        expect(app.sessionTasks.listTasks(ws.id).map((t) => t.key)).toEqual(['T1', 'T3']);
      } finally {
        app.sessionTasks.setGraphMutationCommitHook(undefined);
        unsub();
      }
    });
  }

  it('resolves dual-connection concurrent graph edits cleanly: exactly one commits, the other fails with GRAPH_STALE', async () => {
    const dir = await makeIsolatedProbeDir('orc-g3-dual-conn-');
    const dbPath = path.join(dir, 'shared.db');

    const appA = createOrcApp({
      dbPath,
      orcHome: dir,
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    openApps.push(appA);
    seedProviders(appA);

    const ws = appA.workSessions.createWorkSession({
      title: 'G3 dual connection race',
      goal: 'Two real SQLite connections compete on the same graphVersion',
      cwd: dir,
    });
    appA.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Initial node',
      objective: 'Root node',
      roleId: 'explorer',
    });

    // Open second independent OrcApp / SqliteStore connection to the same SQLite file
    const appB = createOrcApp({
      dbPath,
      orcHome: dir,
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    openApps.push(appB);

    const versionA = appA.sessionTasks.getGraphVersion('work_session', ws.id);
    const versionB = appB.sessionTasks.getGraphVersion('work_session', ws.id);
    expect(versionA).toBe(versionB);

    // Connection A commits a valid edit using v0
    const resA = appA.sessionTasks.insertDynamicTask(ws.id, {
      key: 'T_A',
      title: 'Branch A addition',
      afterTaskKeys: ['T1'],
      expectedGraphVersion: versionA,
    });
    expect(resA.graphVersion).not.toBe(versionA);

    // Connection B attempts a different valid edit with the same stale v0 -> rejected with GRAPH_STALE
    let conflictErr: unknown;
    try {
      appB.sessionTasks.insertDynamicTask(ws.id, {
        key: 'T_B',
        title: 'Branch B addition',
        afterTaskKeys: ['T1'],
        expectedGraphVersion: versionB,
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(DynamicDagError);
    expect((conflictErr as DynamicDagError).code).toBe('GRAPH_STALE');
    expect((conflictErr as DynamicDagError).currentGraphVersion).toBe(resA.graphVersion);

    // Only Connection A's edit exists on disk
    expect(appB.sessionTasks.listTasks(ws.id).map((t) => t.key)).toEqual(['T1', 'T_A']);

    // Re-reading latest graphVersion on Connection B succeeds cleanly
    const refreshedVersion = appB.sessionTasks.getGraphVersion('work_session', ws.id);
    expect(refreshedVersion).toBe(resA.graphVersion);
    const resB = appB.sessionTasks.insertDynamicTask(ws.id, {
      key: 'T_B',
      title: 'Branch B after refresh',
      afterTaskKeys: ['T1'],
      expectedGraphVersion: refreshedVersion,
    });
    expect(resB.graphVersion).not.toBe(refreshedVersion);
    expect(appA.sessionTasks.listTasks(ws.id).map((t) => t.key)).toEqual(['T1', 'T_A', 'T_B']);
  });
});

describe('G4: unified DAG readiness (diamond-safe, skipped chain cannot bypass incomplete upstream, remediation/retry/proposal)', () => {
  it('handles diamond shared upstream through skipped branches without false blocking, and never bypasses incomplete upstream', async () => {
    const dir = await makeIsolatedProbeDir('orc-g4-diamond-');
    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G4 diamond & skipped chain',
      goal: 'Verify diamond readiness and skipped-chain upstream enforcement',
      cwd: dir,
    });

    // Diamond: R -> S1 (skipped), S2 (skipped) -> S3 (skipped) -> Z (pending)
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'R', title: 'Root R', objective: 'Root', status: 'pending', roleId: 'explorer' },
      { key: 'S1', title: 'Skipped branch 1', dependsOn: ['R'], status: 'skipped' },
      { key: 'S2', title: 'Skipped branch 2', dependsOn: ['R'], status: 'skipped' },
      { key: 'S3', title: 'Skipped join', dependsOn: ['S1', 'S2'], status: 'skipped' },
      { key: 'Z', title: 'Final Z', objective: 'Depends on S3', dependsOn: ['S3'], roleId: 'explorer' },
    ]);

    // While R is pending, skipped chain S1/S2/S3 MUST NOT unlock Z
    let tasks = app.sessionTasks.listTasks(ws.id);
    const taskZBefore = tasks.find((t) => t.key === 'Z')!;
    expect(isSessionTaskReady(taskZBefore, tasks)).toBe(false);
    expect(getRunnableSessionTasks(tasks).map((t) => t.key)).toEqual(['R']);

    // Verify runTaskWave(mode='batch', dynamicBackfill=true) respects the same readiness rule:
    // Z must NOT launch before R finishes!
    const startOrder: string[] = [];
    const rGate = createDeferred();
    const rStarted = createDeferred();
    const waveBridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('Root R')) {
        startOrder.push('R');
        rStarted.resolve();
        await rGate.promise;
        return { text: '## Summary\nR done.\n## Artifacts\n- src/r.ts' };
      }
      startOrder.push('Z');
      return { text: '## Summary\nZ done.\n## Artifacts\n- src/z.ts' };
    });
    const appWave = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge: waveBridge,
    });
    openApps.push(appWave);
    seedProviders(appWave);

    const wsWave = appWave.workSessions.createWorkSession({
      title: 'G4 wave backfill readiness',
      goal: 'Ensure dynamic backfill never bypasses incomplete upstream via skipped chain',
      cwd: dir,
    });
    appWave.sessionTasks.setTree('work_session', wsWave.id, [
      { key: 'R', title: 'Root R', objective: 'Inspect src/r.ts', status: 'pending', roleId: 'explorer' },
      { key: 'S1', title: 'Skipped 1', dependsOn: ['R'], status: 'skipped' },
      { key: 'S2', title: 'Skipped 2', dependsOn: ['R'], status: 'skipped' },
      { key: 'S3', title: 'Skipped join', dependsOn: ['S1', 'S2'], status: 'skipped' },
      { key: 'Z', title: 'Final Z', objective: 'Inspect src/z.ts', dependsOn: ['S3'], roleId: 'explorer' },
    ]);

    const wavePromise = appWave.sessionTasks.runTaskWave(wsWave.id, {
      mode: 'batch',
      taskKeys: ['R', 'Z'],
      concurrency: 2,
      dynamicBackfill: true,
    });
    await rStarted.promise;
    // Wait a tick: Z must NOT have started while R is still running
    await new Promise((r) => setTimeout(r, 40));
    expect(startOrder).toEqual(['R']);

    // Once R completes, diamond S1/S2/S3 unlocks Z cleanly!
    rGate.resolve();
    const waveRes = await wavePromise;
    expect(waveRes.failedKeys).toEqual([]);
    expect(startOrder).toEqual(['R', 'Z']);

    // Also verify direct completion on ws unlocks Z via diamond skipped join
    app.sessionTasks.completeTask(ws.id, 'R', 'R done');
    tasks = app.sessionTasks.listTasks(ws.id);
    expect(isSessionTaskReady(tasks.find((t) => t.key === 'Z')!, tasks)).toBe(true);
    expect(getRunnableSessionTasks(tasks).map((t) => t.key)).toEqual(['Z']);
  });

  it('propagates failure through skipped nodes, enforces retry exhaustion on remediation, and excludes pending proposals', async () => {
    const dir = await makeIsolatedProbeDir('orc-g4-failure-');
    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G4 failure & proposal readiness',
      goal: 'Verify failure propagation, remediation budget inheritance, and proposal exclusion',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Step A', roleId: 'fixer' },
      { key: 'M', title: 'Middle M', objective: 'Step M', dependsOn: ['A'], roleId: 'fixer' },
      { key: 'Z', title: 'Final Z', objective: 'Step Z', dependsOn: ['M'], roleId: 'reviewer' },
    ]);

    const taskA = app.store.getSessionTaskByKey('work_session', ws.id, 'A')!;
    app.store.updateSessionTask(taskA.id, { status: 'failed', attempts: 1, error: 'boom' });

    // Skipping middle node M MUST preserve transitive dependency on failed A (cannot bypass failure)
    app.sessionTasks.skipTask(ws.id, 'M', 'skip middle');
    let tasks = app.sessionTasks.listTasks(ws.id);
    const zAfterSkip = tasks.find((t) => t.key === 'Z')!;
    expect(zAfterSkip.dependsOn).toEqual(['A']);
    expect(isSessionTaskBlockedByFailure(zAfterSkip, tasks)).toBe(true);
    expect(isSessionTaskReady(zAfterSkip, tasks)).toBe(false);

    // Pending proposal is never runnable
    const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Unadopted proposal',
      objective: 'Should stay excluded from runnable tasks',
      proposedByTaskRef: 'A',
    });
    tasks = app.sessionTasks.listTasks(ws.id);
    expect(getRunnableSessionTasks(tasks).map((t) => t.id)).not.toContain(prop.id);

    // Remediation replacing failed A inherits attempts=1 and unblocks remediation R1
    const remRes = app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'R1',
      title: 'Remediate A',
      taskKind: 'remediation',
      replacesFailedTaskKeys: ['A'],
      roleId: 'fixer',
    });
    expect(remRes.task.attempts).toBe(1);
    tasks = app.sessionTasks.listTasks(ws.id);
    expect(getRunnableSessionTasks(tasks).map((t) => t.key)).toEqual(['R1']);
    expect(tasks.find((t) => t.key === 'Z')!.dependsOn).toEqual(['R1']);

    // Exhaust retry budget on R1 -> remediation replacement must throw TaskRetryExhaustedError and pause session
    app.store.updateSessionTask(remRes.task.id, {
      status: 'failed',
      attempts: 3,
      error: 'still failing',
    });
    expect(() =>
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'R2',
        title: 'Should exceed retry budget',
        taskKind: 'remediation',
        replacesFailedTaskKeys: ['R1'],
        roleId: 'fixer',
      }),
    ).toThrow(TaskRetryExhaustedError);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('paused');
  });

  it('G2 hardening (P1-3): blocks status forgery via task_complete, task_set_tree, and upsertTask key-clearing, and enforces lease on completeTask & proposeDynamicTask', async () => {
    const dir = await makeIsolatedProbeDir('orc-g2-p1-3-');
    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir });
    openApps.push(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G2 status forgery & lease hardening',
      goal: 'Verify completeTask, task_set_tree, upsertTask key clearing, and proposeDynamicTask lease guard',
      cwd: dir,
    });
    const tools = getSessionTaskTools(app, ws);
    const execCtx = {
      runId: 'call_p1_3',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // 1. task_set_tree forbids directly forging done / in_progress / waiting_approval on keyed tasks
    for (const forgedStatus of ['done', 'in_progress', 'waiting_approval'] as const) {
      const setRes = await tools.get('task_set_tree')!.execute(
        {
          tasks: [
            { key: 'F1', title: 'Forged node', objective: 'Read src/f.ts', status: forgedStatus },
          ],
        },
        execCtx,
      );
      expect(setRes.isError).toBe(true);
      expect(JSON.parse(setRes.content)).toMatchObject({ code: 'PROTECTED_TASK' });
    }
    expect(app.sessionTasks.listTasks(ws.id)).toHaveLength(0);

    // Seed legitimate pending tasks via task_set_tree
    const validSet = await tools.get('task_set_tree')!.execute(
      {
        tasks: [
          { key: 'T1', title: 'Active task', objective: 'Read src/t1.ts', roleId: 'explorer' },
          { key: 'T2', title: 'Approval task', objective: 'Read src/t2.ts', roleId: 'explorer' },
          { key: 'T3', title: 'Failed task', objective: 'Read src/t3.ts', roleId: 'explorer' },
        ],
      },
      execCtx,
    );
    expect(validSet.isError).toBe(false);

    const t1 = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    const t2 = app.store.getSessionTaskByKey('work_session', ws.id, 'T2')!;
    const t3 = app.store.getSessionTaskByKey('work_session', ws.id, 'T3')!;
    app.store.updateSessionTask(t1.id, { status: 'in_progress', attempts: 1 });
    app.store.updateSessionTask(t2.id, { status: 'waiting_approval', attempts: 1 });
    app.store.updateSessionTask(t3.id, { status: 'failed', attempts: 3, error: 'exhausted' });
    const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Unadopted proposal',
      objective: 'Extra step',
      roleId: 'explorer',
    });

    // 2. task_complete / completeTask rejects in_progress, waiting_approval, failed, and unadopted proposal
    for (const ref of ['T1', 'T2', 'T3', prop.id]) {
      const compRes = await tools.get('task_complete')!.execute({ taskRef: ref }, execCtx);
      expect(compRes.isError).toBe(true);
      expect(JSON.parse(compRes.content)).toMatchObject({ code: 'PROTECTED_TASK' });
    }
    expect(app.store.getSessionTaskById(t1.id)!.status).toBe('in_progress');
    expect(app.store.getSessionTaskById(t2.id)!.status).toBe('waiting_approval');
    expect(app.store.getSessionTaskById(t3.id)!.status).toBe('failed');
    expect(app.store.getSessionTaskById(prop.id)!.status).toBe('waiting_approval');

    // 3. upsertTask clearing key ({ id, key: "", status: "pending" | "done" }) cannot bypass status-forgery guard
    const clearKeyReset = await tools.get('task_upsert')!.execute(
      { id: t3.id, key: '', status: 'pending' },
      execCtx,
    );
    expect(clearKeyReset.isError).toBe(true);
    expect(JSON.parse(clearKeyReset.content)).toMatchObject({ ok: false, retryBudgetExhausted: true });
    expect(() =>
      app.sessionTasks.upsertTask('work_session', ws.id, {
        id: t3.id,
        key: '',
        status: 'pending',
        forbidStatusForgery: true,
      }),
    ).toThrow(DynamicDagError);
    expect(app.store.getSessionTaskById(t3.id)!.key).toBe('T3');
    expect(app.store.getSessionTaskById(t3.id)!.status).toBe('failed');

    const clearKeyDone = await tools.get('task_upsert')!.execute(
      { id: t1.id, key: '', status: 'done' },
      execCtx,
    );
    expect(clearKeyDone.isError).toBe(true);
    expect(JSON.parse(clearKeyDone.content)).toMatchObject({ code: 'PROTECTED_TASK' });
    expect(app.store.getSessionTaskById(t1.id)!.key).toBe('T1');
    expect(app.store.getSessionTaskById(t1.id)!.status).toBe('in_progress');

    // 4. Foreign active WorkSession lease blocks completeTask() and proposeDynamicTask()
    const tPending = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T4',
      title: 'Pending item',
      objective: 'Read src/t4.ts',
    });
    const acquired = app.store.acquireWorkSessionLease(ws.id, process.pid, 'inst_foreign_owner');
    expect(acquired.acquired).toBe(true);

    expect(() => app.sessionTasks.completeTask(ws.id, tPending.key!)).toThrow(
      /already running|WORK_SESSION_LEASE_CONFLICT/,
    );
    expect(() =>
      app.sessionTasks.proposeDynamicTask(ws.id, {
        title: 'Foreign proposal',
        objective: 'Should be rejected by lease check',
      }),
    ).toThrow(/already running|WORK_SESSION_LEASE_CONFLICT/);
    expect(app.store.getSessionTaskById(tPending.id)!.status).toBe('pending');

    // 5. task_set_tree with replaceCompleted=true (forceReset) MUST NOT allow reusing a prior done task's id to forge status:"done"
    const wsReset = app.workSessions.createWorkSession({
      title: 'G2 setTree forceReset status forgery guard',
      goal: 'Forbid forging done/in_progress/waiting_approval via old id under replaceCompleted=true',
      cwd: dir,
    });
    const resetTools = getSessionTaskTools(app, wsReset);
    const resetCtx = {
      runId: 'call_p2_reset',
      sessionId: wsReset.transcriptSessionId,
      signal: new AbortController().signal,
    };
    const origDone = app.sessionTasks.upsertTask('work_session', wsReset.id, {
      key: 'OLD1',
      title: 'Prior completed step',
      objective: 'Read src/old.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.completeTask(wsReset.id, origDone.key!, 'completed');
    const forgeViaReset = await resetTools.get('task_set_tree')!.execute(
      {
        replaceCompleted: true,
        tasks: [
          {
            id: origDone.id,
            key: 'FAKE_DONE',
            title: 'Forged new task reusing old done id',
            objective: 'Skip real work',
            status: 'done',
          },
        ],
      },
      resetCtx,
    );
    expect(forgeViaReset.isError).toBe(true);
    expect(JSON.parse(forgeViaReset.content)).toMatchObject({ code: 'PROTECTED_TASK' });
    // Original OLD1 remains intact since the forged reset was rejected atomically
    expect(app.store.getSessionTaskByKey('work_session', wsReset.id, 'OLD1')!.status).toBe('done');
    expect(app.store.getSessionTaskByKey('work_session', wsReset.id, 'FAKE_DONE')).toBeUndefined();
  });
});

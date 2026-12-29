import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultHarnixSettings, type HarnixSettings } from 'harnix';
import { HarnixBridge, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { findScopedTask } from '../src/adapters/ipc/ipc-scope-policy.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { MAX_STICKY_WORKER_TASKS } from '../src/app/session-task-service.js';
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
    apiKey: 'test-key-s140-p14',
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
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('S-140 P1-4: Sticky Worker reuse, concurrency isolation, cap, SQLite refcount, dynamic taskKey & ACP fingerprint', () => {
  it('reuses workerSessionId serially for same worktree & role with Sticky Worker Continuation prompt, and honors explicit reuseWorkerFromTaskKey', async () => {
    const dir = await makeTempDir('orc-s140-sticky-serial-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nDone.\n## Artifacts\n- src/a.ts',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Sticky serial test',
      goal: 'Verify serial sticky reuse and explicit reuseWorkerFromTaskKey',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'First fixer task',
      objective: 'Implement base change',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Follow-up fixer task',
      objective: 'Extend base change',
      roleId: 'fixer',
      dependsOn: ['T1'],
    });

    const r1 = await app.sessionTasks.runTask(ws.id, 'T1');
    const sid1 = r1.task.workerSessionId;
    expect(sid1).toBeTruthy();
    expect(bridge.calls[0]?.input).not.toContain('Sticky Worker Continuation');

    const r2 = await app.sessionTasks.runTask(ws.id, 'T2', { stickyWorker: true });
    expect(r2.task.workerSessionId).toBe(sid1);
    expect(bridge.calls[1]?.input).toContain('## Sticky Worker Continuation');
    expect(bridge.calls[1]?.input).toContain('T1');

    // Run another fixer task on a fresh worker so it becomes the most recent done fixer
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_FRESH',
      title: 'Fresh fixer task',
      objective: 'Run isolated',
      roleId: 'fixer',
    });
    const rFresh = await app.sessionTasks.runTask(ws.id, 'T_FRESH', { stickyWorker: false });
    expect(rFresh.task.workerSessionId).toBeTruthy();
    expect(rFresh.task.workerSessionId).not.toBe(sid1);

    // Explicit reuseWorkerFromTaskKey: 'T1' must still hit T1's worker session even with stickyWorker: false
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T3',
      title: 'Explicit reuse task',
      objective: 'Continue specifically from T1',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'T1',
    });
    const r3 = await app.sessionTasks.runTask(ws.id, 'T3', { stickyWorker: false });
    expect(r3.task.workerSessionId).toBe(sid1);
    expect(bridge.calls[3]?.input).toContain('## Sticky Worker Continuation');
    expect(bridge.calls[3]?.input).toContain('T1');
  });

  it('allocates distinct workerSessionIds for concurrent same-role tasks in a parallel wave', async () => {
    const dir = await makeTempDir('orc-s140-sticky-parallel-');
    const bothInFlight = createDeferred();
    const releaseWave = createDeferred();
    const waveCallSessionIds: string[] = [];
    let isWavePhase = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (isWavePhase) {
        waveCallSessionIds.push(req.sessionId);
        if (waveCallSessionIds.length === 2) {
          bothInFlight.resolve();
        }
        await releaseWave.promise;
      }
      return { text: '## Summary\nWave task complete.\n## Artifacts\n- src/wave.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Parallel wave isolation',
      goal: 'Ensure concurrent same-role tasks never share an active worker session',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SEED',
      title: 'Seed fixer task',
      objective: 'Warm up one fixer worker session',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'P1',
      title: 'Parallel fixer 1',
      objective: 'Work on module A',
      roleId: 'fixer',
      dependsOn: ['SEED'],
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'P2',
      title: 'Parallel fixer 2',
      objective: 'Work on module B',
      roleId: 'fixer',
      dependsOn: ['SEED'],
    });

    const seedRes = await app.sessionTasks.runTask(ws.id, 'SEED');
    const seedSid = seedRes.task.workerSessionId!;
    expect(seedSid).toBeTruthy();

    isWavePhase = true;
    const wavePromise = app.sessionTasks.runTaskWave(ws.id, {
      mode: 'next_wave',
      concurrency: 2,
    });
    await bothInFlight.promise;
    releaseWave.resolve();
    const waveRes = await wavePromise;

    expect(waveRes.executed.map((e) => e.key).sort()).toEqual(['P1', 'P2']);
    expect(waveCallSessionIds).toHaveLength(2);
    expect(waveCallSessionIds[0]).not.toBe(waveCallSessionIds[1]);
    expect(waveCallSessionIds).toContain(seedSid);

    const p1 = app.store.getSessionTaskByKey('work_session', ws.id, 'P1');
    const p2 = app.store.getSessionTaskByKey('work_session', ws.id, 'P2');
    expect(p1?.workerSessionId).toBeTruthy();
    expect(p2?.workerSessionId).toBeTruthy();
    expect(p1?.workerSessionId).not.toBe(p2?.workerSessionId);
  });

  it('creates a new workerSessionId on roleId mismatch or after exceeding MAX_STICKY_WORKER_TASKS', async () => {
    const dir = await makeTempDir('orc-s140-sticky-cap-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nStep done.\n## Artifacts\n- src/step.ts',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Role mismatch & cap',
      goal: 'Verify role isolation and MAX_STICKY_WORKER_TASKS rollover',
      cwd: dir,
    });

    // Different roleId must not reuse workerSessionId
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'EXP1',
      title: 'Explorer scout',
      objective: 'Inspect code',
      roleId: 'explorer',
    });
    const expRes = await app.sessionTasks.runTask(ws.id, 'EXP1');
    const explorerSid = expRes.task.workerSessionId!;

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX1',
      title: 'Fixer 1',
      objective: 'Edit code 1',
      roleId: 'fixer',
    });
    const firstFixRes = await app.sessionTasks.runTask(ws.id, 'FIX1', { stickyWorker: true });
    const fixerSid = firstFixRes.task.workerSessionId!;
    expect(fixerSid).not.toBe(explorerSid);
    expect(bridge.calls[1]?.input).not.toContain('Sticky Worker Continuation');

    // Tasks 2..MAX_STICKY_WORKER_TASKS all reuse fixerSid
    for (let i = 2; i <= MAX_STICKY_WORKER_TASKS; i += 1) {
      const key = `FIX${i}`;
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key,
        title: `Fixer ${i}`,
        objective: `Edit code ${i}`,
        roleId: 'fixer',
      });
      const res = await app.sessionTasks.runTask(ws.id, key, { stickyWorker: true });
      expect(res.task.workerSessionId).toBe(fixerSid);
    }

    // Task MAX_STICKY_WORKER_TASKS + 1 exceeds cap and allocates a new workerSessionId
    const overKey = `FIX${MAX_STICKY_WORKER_TASKS + 1}`;
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: overKey,
      title: 'Fixer rollover',
      objective: 'Exceed sticky cap',
      roleId: 'fixer',
    });
    const overRes = await app.sessionTasks.runTask(ws.id, overKey, { stickyWorker: true });
    expect(overRes.task.workerSessionId).toBeTruthy();
    expect(overRes.task.workerSessionId).not.toBe(fixerSid);
    expect(bridge.calls.at(-1)?.input).not.toContain('Sticky Worker Continuation');
  });

  it('preserves shared worker session row in SqliteStore until all referencing tasks are deleted', async () => {
    const dir = await makeTempDir('orc-s140-sticky-refcount-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nShared session task done.\n## Artifacts\n- src/db.ts',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'SQLite refcount protection',
      goal: 'Protect shared worker session row on partial task deletion',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Shared task 1',
      objective: 'First task',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Shared task 2',
      objective: 'Second task',
      roleId: 'fixer',
      dependsOn: ['T1'],
    });

    const r1 = await app.sessionTasks.runTask(ws.id, 'T1');
    const r2 = await app.sessionTasks.runTask(ws.id, 'T2', { stickyWorker: true });
    const sharedSid = r1.task.workerSessionId!;
    expect(r2.task.workerSessionId).toBe(sharedSid);
    expect(app.store.getSession(sharedSid)).toBeDefined();

    // Deleting T1 leaves T2 referencing sharedSid, so the sessions row must remain
    expect(app.store.deleteSessionTask(r1.task.id)).toBe(true);
    expect(app.store.getSession(sharedSid)).toBeDefined();
    expect(app.store.getSessionTaskById(r2.task.id)?.workerSessionId).toBe(sharedSid);

    // Deleting the last referencing task T2 cleans up the sessions row
    expect(app.store.deleteSessionTask(r2.task.id)).toBe(true);
    expect(app.store.getSession(sharedSid)).toBeUndefined();
  });

  it('resolves findScopedTask via getActiveTaskIdForWorkerSession ahead of stale static scope.taskKey', async () => {
    const dir = await makeTempDir('orc-s140-sticky-scoped-task-');
    let resolvedKeyDuringT2: string | undefined;
    let resolvedIdDuringT2: string | undefined;
    let activeIdDuringT2: string | undefined;
    let sharedSid = '';
    let wsId = '';
    let appRef!: OrcApp;

    const bridge = new FakeBridge(async (_req, callIndex) => {
      if (callIndex === 1) {
        activeIdDuringT2 = appRef.sessionTasks.getActiveTaskIdForWorkerSession(sharedSid);
        const resolved = findScopedTask(
          appRef.store,
          wsId,
          { sessionId: sharedSid, workSessionId: wsId, taskKey: 'T1' },
          (sid) => appRef.sessionTasks.getActiveTaskIdForWorkerSession(sid),
        );
        resolvedKeyDuringT2 = resolved?.key;
        resolvedIdDuringT2 = resolved?.id;
      }
      return { text: '## Summary\nTask ok.\n## Artifacts\n- src/scope.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    appRef = app;
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Dynamic active taskKey resolution',
      goal: 'Ensure active sticky task overrides stale scope.taskKey',
      cwd: dir,
    });
    wsId = ws.id;
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task 1',
      objective: 'Initial task',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Task 2',
      objective: 'Sticky continuation task',
      roleId: 'fixer',
      dependsOn: ['T1'],
    });

    const r1 = await app.sessionTasks.runTask(ws.id, 'T1');
    sharedSid = r1.task.workerSessionId!;
    const r2 = await app.sessionTasks.runTask(ws.id, 'T2', { stickyWorker: true });
    expect(r2.task.workerSessionId).toBe(sharedSid);

    expect(activeIdDuringT2).toBe(r2.task.id);
    expect(resolvedKeyDuringT2).toBe('T2');
    expect(resolvedIdDuringT2).toBe(r2.task.id);

    // Once T2 finishes, active task map is cleared and findScopedTask falls back to scope.taskKey
    expect(app.sessionTasks.getActiveTaskIdForWorkerSession(sharedSid)).toBeUndefined();
    const fallback = findScopedTask(
      app.store,
      ws.id,
      { sessionId: sharedSid, workSessionId: ws.id, taskKey: 'T1' },
      (sid) => app.sessionTasks.getActiveTaskIdForWorkerSession(sid),
    );
    expect(fallback?.key).toBe('T1');
  });

  it('strips ORC_IPC_TASK_KEY from HarnixBridge ACP pool fingerprint so same-session tasks reuse the pool', async () => {
    const dir = await makeTempDir('orc-s140-acp-fingerprint-');
    const settings = defaultHarnixSettings();
    settings.acp.defaults.readonlyOnly = false;
    settings.acp.agents['test-acp'] = {
      id: 'test-acp',
      name: 'Test ACP',
      enabled: true,
      command: process.execPath,
      args: ['--version'],
      envPassthrough: ['PATH'],
      cwdPolicy: 'workspace',
      initTimeoutMs: 10_000,
      promptTimeoutMs: 15_000,
      idleTimeoutMs: 10_000,
      permission: {
        mode: 'auto',
        allowRead: true,
        allowSearch: true,
        allowFetch: false,
        allowWrite: true,
        allowExecute: true,
      },
    };

    const realBridge = new HarnixBridge(new MemorySecretStore());
    const getPooled = (
      realBridge as unknown as {
        getOrCreateAcpHarness: (
          settings: HarnixSettings,
          acpAgentId: string,
          cwd: string,
          extraEnvPassthrough?: readonly string[],
          extraEnvOverrides?: Readonly<Record<string, string>>,
          mcpServers?: readonly unknown[],
          concurrencyLane?: ExecuteAgentRequest['concurrencyLane'],
        ) => {
          readonly poolEntry: {
            readonly poolKey: string;
            readonly fingerprint: string;
          };
        };
      }
    ).getOrCreateAcpHarness.bind(realBridge);

    try {
      const mcpArrayT1 = [
        {
          name: 'orc-worker',
          command: process.execPath,
          args: ['mcp-bridge.js'],
          env: [
            { name: 'ORC_IPC_SESSION_ID', value: 'worker-s1' },
            { name: 'ORC_IPC_TASK_KEY', value: 'T1' },
          ],
        },
      ];
      const mcpArrayT2 = [
        {
          name: 'orc-worker',
          command: process.execPath,
          args: ['mcp-bridge.js'],
          env: [
            { name: 'ORC_IPC_SESSION_ID', value: 'worker-s1' },
            { name: 'ORC_IPC_TASK_KEY', value: 'T2' },
          ],
        },
      ];

      const e1 = getPooled(
        settings,
        'test-acp',
        dir,
        undefined,
        { ORC_IPC_SESSION_ID: 'worker-s1', ORC_IPC_TASK_KEY: 'T1' },
        mcpArrayT1,
        'worker',
      ).poolEntry;
      const e2 = getPooled(
        settings,
        'test-acp',
        dir,
        undefined,
        { ORC_IPC_SESSION_ID: 'worker-s1', ORC_IPC_TASK_KEY: 'T2' },
        mcpArrayT2,
        'worker',
      ).poolEntry;

      expect(e2).toBe(e1);
      expect(e2.poolKey).toBe(e1.poolKey);
      expect(e2.fingerprint).toBe(e1.fingerprint);
      expect(e1.fingerprint).not.toContain('ORC_IPC_TASK_KEY');

      // Record-shaped mcpServers.env also strips ORC_IPC_TASK_KEY
      const e3 = getPooled(
        settings,
        'test-acp',
        dir,
        undefined,
        { ORC_IPC_SESSION_ID: 'worker-s1', ORC_IPC_TASK_KEY: 'T3' },
        [{ name: 'orc-worker', env: { ORC_IPC_SESSION_ID: 'worker-s1', ORC_IPC_TASK_KEY: 'T3' } }],
        'worker',
      ).poolEntry;
      const e4 = getPooled(
        settings,
        'test-acp',
        dir,
        undefined,
        { ORC_IPC_SESSION_ID: 'worker-s1', ORC_IPC_TASK_KEY: 'T4' },
        [{ name: 'orc-worker', env: { ORC_IPC_SESSION_ID: 'worker-s1', ORC_IPC_TASK_KEY: 'T4' } }],
        'worker',
      ).poolEntry;
      expect(e4).toBe(e3);
      expect(e3.fingerprint).not.toContain('ORC_IPC_TASK_KEY');

      // Non-volatile env difference still creates a separate pool entry
      const eDifferentSession = getPooled(
        settings,
        'test-acp',
        dir,
        undefined,
        { ORC_IPC_SESSION_ID: 'worker-s2', ORC_IPC_TASK_KEY: 'T1' },
        [
          {
            name: 'orc-worker',
            command: process.execPath,
            args: ['mcp-bridge.js'],
            env: [
              { name: 'ORC_IPC_SESSION_ID', value: 'worker-s2' },
              { name: 'ORC_IPC_TASK_KEY', value: 'T1' },
            ],
          },
        ],
        'worker',
      ).poolEntry;
      expect(eDifferentSession).not.toBe(e1);
      expect(eDifferentSession.poolKey).not.toBe(e1.poolKey);
    } finally {
      await realBridge.closeAll();
    }
  });
});

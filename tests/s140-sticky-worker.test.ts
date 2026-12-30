import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultHarnixSettings, type HarnessUsage, type HarnixSettings } from 'harnix';
import {
  HarnixBridge,
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { findScopedTask } from '../src/adapters/ipc/ipc-scope-policy.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  MAX_STICKY_WORKER_TASKS,
  WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS,
} from '../src/app/session-task-service.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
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

class UsageStickyBridge extends FakeBridge {
  constructor(
    private readonly usageHandler: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{ readonly text: string; readonly usage?: HarnessUsage }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.usageHandler(request, idx);
    return {
      result: {
        runId: `run_sticky_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: out.usage ?? {
          turns: 1,
          toolCalls: 0,
          inputTokens: 10,
          outputTokens: 20,
          totalTokens: 30,
        },
      },
      warnings: [],
    };
  }
}

describe('S-182 Stage 3: auto-reuse contextTokens threshold, <=2000 brief cap & scoped read hint', () => {
  it('rotates auto-reuse over threshold, prefers eligible alternate, never force-rotates explicit reuse or retry, and rolls back when OFF', async () => {
    const dir = await makeTempDir('orc-s182-ctx-threshold-');
    let failRetryOnce = true;

    const bridge = new UsageStickyBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('RETRY_OVER_THRESHOLD') && failRetryOnce) {
        failRetryOnce = false;
        throw new Error('transient retryable failure');
      }
      if (req.input.includes('OVER_THRESHOLD_TASK')) {
        return {
          text: '## Summary\nHeavy task done.\n## Artifacts\n- heavy.ts',
          usage: {
            inputTokens: 180_000,
            outputTokens: 2_000,
            totalTokens: 182_000,
            contextTokens: 180_000,
            contextWindow: 256_000,
            turns: 1,
            toolCalls: 1,
          },
        };
      }
      return {
        text: '## Summary\nLight task done.\n## Artifacts\n- light.ts',
        usage: {
          inputTokens: 60_000,
          outputTokens: 1_000,
          totalTokens: 61_000,
          contextTokens: 60_000,
          contextWindow: 256_000,
          turns: 1,
          toolCalls: 1,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextAutoReuseThresholdTokens: 150_000,
      },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Auto-reuse threshold test',
      goal: 'Verify threshold rotation and explicit/retry protection',
      cwd: dir,
    });

    // T1 runs on sid1 and finishes over threshold (180k >= 150k)
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Heavy T1',
      objective: 'OVER_THRESHOLD_TASK',
      roleId: 'fixer',
    });
    const r1 = await app.sessionTasks.runTask(ws.id, 'T1', { stickyWorker: true });
    const sid1 = r1.task.workerSessionId!;
    expect(app.sessionTasks.getLatestTrustedContextTokens(sid1)).toBe(180_000);

    // T2 auto-reuse skips over-threshold sid1 and creates 1 new worker sid2 (60k < 150k)
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Light T2',
      objective: 'LIGHT_TASK_2',
      roleId: 'fixer',
    });
    const r2 = await app.sessionTasks.runTask(ws.id, 'T2', { stickyWorker: true });
    const sid2 = r2.task.workerSessionId!;
    expect(sid2).not.toBe(sid1);
    expect(app.sessionTasks.getAutoReuseThresholdStats()).toMatchObject({
      skippedOverThreshold: 1,
      rotatedToNewWorker: 1,
    });

    // Make sid1 appear more recent than sid2; T3 auto-reuse must skip sid1 and reuse eligible alternate sid2
    app.store.updateSessionTask(r1.task.id, { finishedAt: '2099-01-01T00:00:00.000Z' });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T3',
      title: 'Light T3',
      objective: 'LIGHT_TASK_3',
      roleId: 'fixer',
    });
    const r3 = await app.sessionTasks.runTask(ws.id, 'T3', { stickyWorker: true });
    expect(r3.task.workerSessionId).toBe(sid2);
    expect(app.sessionTasks.getAutoReuseThresholdStats().reusedAlternateCandidate).toBe(1);

    // Explicit reuseWorkerFromTaskKey: 't1' (case-insensitive match against 'T1') MUST reuse sid1 even though sid1 is over threshold
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T4',
      title: 'Explicit reuse over threshold',
      objective: 'RETRY_OVER_THRESHOLD',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 't1',
    });
    await expect(app.sessionTasks.runTask(ws.id, 'T4', { stickyWorker: true })).rejects.toThrow(
      'transient retryable failure',
    );
    const t4Failed = app.store.getSessionTaskByKey('work_session', ws.id, 'T4')!;
    expect(t4Failed.workerSessionId).toBe(sid1);

    // Same-task retry MUST keep sid1 (never force-rotated)
    const t4Retried = await app.sessionTasks.retryTask(ws.id, 'T4');
    expect(t4Retried.task.workerSessionId).toBe(sid1);
    expect(t4Retried.task.status).toBe('done');

    // Rollback check: with flag OFF (default), over-threshold sid is still auto-reused
    const appOff = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new UsageStickyBridge(async () => ({
        text: '## Summary\nOff mode done.',
        usage: {
          inputTokens: 300_000,
          outputTokens: 1_000,
          totalTokens: 301_000,
          contextTokens: 300_000,
        },
      })),
      env: {},
    });
    openApps.push(appOff);
    seedProviders(appOff);
    const wsOff = appOff.workSessions.createWorkSession({ title: 'Flag off', goal: 'Off', cwd: dir });
    appOff.sessionTasks.upsertTask('work_session', wsOff.id, {
      key: 'A1',
      title: 'A1',
      objective: 'A1',
      roleId: 'fixer',
    });
    appOff.sessionTasks.upsertTask('work_session', wsOff.id, {
      key: 'A2',
      title: 'A2',
      objective: 'A2',
      roleId: 'fixer',
    });
    const off1 = await appOff.sessionTasks.runTask(wsOff.id, 'A1', { stickyWorker: true });
    const off2 = await appOff.sessionTasks.runTask(wsOff.id, 'A2', { stickyWorker: true });
    expect(off2.task.workerSessionId).toBe(off1.task.workerSessionId);
  });

  it('caps deduplicated supplemental brief context to <=2000 chars and toggles scoped read hints cleanly', async () => {
    const dir = await makeTempDir('orc-s182-brief-cap-');
    const capturedOn: string[] = [];
    const appOn = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async (req: ExecuteAgentRequest) => {
        capturedOn.push(req.input);
        return { text: '## Summary\nDone.' };
      }),
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextScopedReadHint: true,
      },
    });
    openApps.push(appOn);
    seedProviders(appOn);

    const ws = appOn.workSessions.createWorkSession({
      title: 'Brief cap test',
      goal: 'ORIGINAL_GOAL_MUST_STAY_INTACT',
      cwd: dir,
    });
    appOn.checkpoints.saveCheckpoint(ws.id, {
      stage: 'active',
      confirmedIntent: 'KEEP_CONFIRMED_INTENT',
      criterion: 'KEEP_ACCEPTANCE_CRITERION',
      decisions: [
        'DECISION_DUP: Use bounded reads',
        'DECISION_DUP: Use bounded reads',
        ...Array.from({ length: 8 }, (_, i) => `DECISION_${i}: ${'detail '.repeat(35)}`),
      ],
      blockers: ['BLOCKER_DUP: No schema change', 'BLOCKER_DUP: No schema change'],
      nextAction: 'run downstream',
      contextSummary: 'active',
    });

    const depKeys: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const key = `U${i}`;
      depKeys.push(key);
      const t = appOn.sessionTasks.upsertTask('work_session', ws.id, {
        key,
        title: `Upstream ${i}`,
        objective: `Upstream ${i}`,
        roleId: 'explorer',
      });
      appOn.store.updateSessionTask(t.id, {
        status: 'done',
        summary: `Verified symbols src/mod${i}.ts:L10-L80 (${'context '.repeat(60)})`,
        artifacts: [`src/mod${i}.ts`, `src/mod${i}.ts`],
      });
    }

    appOn.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'TARGET',
      title: 'Target task',
      objective: 'TARGET_OBJECTIVE_PRESERVED',
      acceptance: 'TARGET_ACCEPTANCE_PRESERVED',
      note: 'ORCHESTRATOR_CORRECTION_PRESERVED',
      dependsOn: depKeys,
      roleId: 'fixer',
    });

    await appOn.sessionTasks.runTask(ws.id, 'TARGET');
    const brief = capturedOn[0]!;

    // Core sections preserved
    expect(brief).toContain('TARGET_OBJECTIVE_PRESERVED');
    expect(brief).toContain('TARGET_ACCEPTANCE_PRESERVED');
    expect(brief).toContain('ORCHESTRATOR_CORRECTION_PRESERVED');
    expect(brief).toContain('ORIGINAL_GOAL_MUST_STAY_INTACT');
    expect(brief).toContain('KEEP_CONFIRMED_INTENT');

    // Duplicate decision deduplicated
    expect(brief.match(/DECISION_DUP: Use bounded reads/gu)?.length ?? 0).toBe(1);

    // Supplemental handoff block between `## Confirmed Constraints & Decisions` and `## Scoped Reading Guidance` <= 2000 chars
    const startIdx = brief.indexOf('## Confirmed Constraints & Decisions');
    const endIdx = brief.indexOf('\n\n## Scoped Reading Guidance');
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const supplementalSlice = brief.slice(startIdx, endIdx);
    expect(supplementalSlice.length).toBeLessThanOrEqual(
      WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS,
    );

    // Scoped reading guidance present in brief and plugin prompt when ON
    expect(brief).toContain('## Scoped Reading Guidance');
    expect(brief).toContain('8 KiB');
    expect(brief).toContain('160 lines');
    const pluginOn = createSessionTasksPlugin(appOn.sessionTasks, appOn.workSessions);
    const domain = appOn.domains.getActive();
    const workerSysOn = pluginOn.buildSystemPrompt!({
      mode: 'task_worker',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(workerSysOn).toContain('Scoped Range Reading');

    // With flags OFF: no scoped reading section in brief or plugin prompt
    const capturedOff: string[] = [];
    const appOff = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async (req: ExecuteAgentRequest) => {
        capturedOff.push(req.input);
        return { text: '## Summary\nOff.' };
      }),
      env: {},
    });
    openApps.push(appOff);
    seedProviders(appOff);
    const wsOff = appOff.workSessions.createWorkSession({ title: 'Off brief', goal: 'G', cwd: dir });
    appOff.sessionTasks.upsertTask('work_session', wsOff.id, {
      key: 'T1',
      title: 'T1',
      objective: 'O1',
      roleId: 'fixer',
    });
    await appOff.sessionTasks.runTask(wsOff.id, 'T1');
    expect(capturedOff[0]).not.toContain('## Scoped Reading Guidance');
    const pluginOff = createSessionTasksPlugin(appOff.sessionTasks, appOff.workSessions);
    const workerSysOff = pluginOff.buildSystemPrompt!({
      mode: 'task_worker',
      domainId: appOff.domains.getActive().id,
      domainSlug: appOff.domains.getActive().slug,
      sessionId: wsOff.transcriptSessionId,
      workSessionId: wsOff.id,
      sessionCode: wsOff.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(workerSysOff).not.toContain('Scoped Range Reading');
  });
});

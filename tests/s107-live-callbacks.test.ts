import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessEvent } from 'harnix';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  parseBindingSpec,
  type SessionTask,
  type SessionTaskScopeType,
} from '../src/domain/types.js';
import type { LiveOrcStateSnapshot, OrcProcessControlPort } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-s107',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
  });
  app.agents.useProvider('openai');
}

function createStubProcessControl(
  overrides: Partial<OrcProcessControlPort> = {},
): OrcProcessControlPort {
  return {
    getState(): LiveOrcStateSnapshot {
      throw new Error('getState not used in s107 live callback test');
    },
    async executeCommand() {
      return { ok: true, output: '' };
    },
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-107 Wave 1B: live task_run and role delegation callback bus', () => {
  it('emits onTaskStart, onTaskEvent, onTaskFinish, and multiple onTasksChanged in real time before task_run(next_wave) resolves', async () => {
    const dir = await makeTempDir('orc-s107-wave-');
    const workerStarted = createDeferred<void>();
    const releaseWorker = createDeferred<void>();

    const bridge = new FakeBridge(async () => {
      workerStarted.resolve();
      await releaseWorker.promise;
      return {
        text: '## Summary\nImplemented wave callback test.\n## Artifacts\n- src/demo.ts',
        thinking: 'Checking live bus',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Live Wave Test',
        goal: 'Verify realtime callbacks for task_run',
        preset: 'epic',
        cwd: dir,
      });

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Worker task one',
        objective: 'Execute task one',
        roleId: 'fixer',
      });

      const timeline: string[] = [];
      const startedCalls: Array<{ key?: string; status: string; agentRef: string; model?: string }> = [];
      const events: Array<{ key?: string; type: HarnessEvent['type'] }> = [];
      const finishedCalls: Array<{ key?: string; status: string; warnings: readonly string[] }> = [];
      const tasksChangedCalls: Array<{ scopeType: SessionTaskScopeType; scopeId: string }> = [];

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: ws.domainId,
        domainSlug: 'default',
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: dir,
        permissionMode: 'auto',
        onTasksChanged(scopeType, scopeId) {
          tasksChangedCalls.push({ scopeType, scopeId });
        },
        processControl: createStubProcessControl({
          onTaskStart(task, agentRef, model) {
            timeline.push(`start:${task.key}`);
            startedCalls.push({
              ...(task.key ? { key: task.key } : {}),
              status: task.status,
              agentRef,
              ...(model ? { model } : {}),
            });
          },
          onTaskEvent(task, event) {
            timeline.push(`event:${task.key}:${event.type}`);
            events.push({ ...(task.key ? { key: task.key } : {}), type: event.type });
          },
          onTaskFinish(task, warnings) {
            timeline.push(`finish:${task.key}`);
            finishedCalls.push({
              ...(task.key ? { key: task.key } : {}),
              status: task.status,
              warnings,
            });
          },
          onTasksChanged(scopeType, scopeId) {
            timeline.push(`tasks_changed:${scopeType}:${scopeId}`);
          },
        }),
      });

      const taskRun = bundle.tools.find((t) => t.name === 'task_run');
      expect(taskRun).toBeDefined();

      let waveResolved = false;
      const wavePromise = Promise.resolve(
        taskRun!.execute(
          { mode: 'next_wave' },
          {
            runId: 'run_s107_wave',
            sessionId: ws.transcriptSessionId,
            signal: new AbortController().signal,
          },
        ),
      ).then((res) => {
        waveResolved = true;
        return res;
      });

      // Wait until the worker enters bridge.execute(), while task_run is still pending
      await workerStarted.promise;
      expect(waveResolved).toBe(false);
      expect(startedCalls).toHaveLength(1);
      expect(startedCalls[0]?.key).toBe('T1');
      expect(startedCalls[0]?.status).toBe('in_progress');
      expect(startedCalls[0]?.agentRef).toBe('native:openai');
      expect(startedCalls[0]?.model).toBe('gpt-4o');
      // onTasksChanged must already have fired at task start before the wave returns
      expect(tasksChangedCalls.length).toBeGreaterThanOrEqual(1);
      expect(finishedCalls).toHaveLength(0);

      // Release worker and await wave completion
      releaseWorker.resolve();
      const result = await wavePromise;
      expect(result.isError).toBe(false);
      expect(waveResolved).toBe(true);

      expect(events.some((e) => e.key === 'T1' && e.type === 'text.delta')).toBe(true);
      expect(finishedCalls).toHaveLength(1);
      expect(finishedCalls[0]?.key).toBe('T1');
      expect(finishedCalls[0]?.status).toBe('done');
      // At least start + finish + post-wave notifications
      expect(tasksChangedCalls.length).toBeGreaterThanOrEqual(2);
      expect(timeline.indexOf('start:T1')).toBeGreaterThanOrEqual(0);
      expect(timeline.indexOf('finish:T1')).toBeGreaterThan(timeline.indexOf('start:T1'));
    } finally {
      await app.close();
    }
  });

  it.each([true, false])('emits one start and one terminal callback across recovery (success=%s)', async (success) => {
    const dir = await makeTempDir('orc-s107-recovery-');
    let turns = 0;
    const bridge = new FakeBridge(async (req) => {
      turns++;
      await req.onEvent?.({
        type: 'permission.resolved', requestId: 'p', runId: 'r', timestamp: new Date().toISOString(),
        decision: { outcome: 'deny', reason: 'readonly' },
      });
      return {
        text:
          turns === 2 && success
            ? '## Summary\nRead-only inspection completed using allowed tools.'
            : '',
      };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({ title: 'Recovery', goal: 'Read', cwd: dir });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1', title: 'Inspect', objective: 'Read files', roleId: 'explorer',
      });
      const callbacks = {
        onTaskStart: vi.fn(), onTaskEvent: vi.fn(), onTaskFinish: vi.fn(), onTaskError: vi.fn(),
      };
      const run = app.sessionTasks.runTask(ws.id, 'T1', { callbacks });
      if (success) await run;
      else await expect(run).rejects.toThrow(/permission denial/);
      expect(callbacks.onTaskStart).toHaveBeenCalledTimes(1);
      expect(callbacks.onTaskFinish).toHaveBeenCalledTimes(success ? 1 : 0);
      expect(callbacks.onTaskError).toHaveBeenCalledTimes(success ? 0 : 1);
      expect(callbacks.onTaskEvent.mock.calls.filter(([, e]) => e.type === 'permission.resolved')).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('forwards live callbacks across batch, single, all, and task_retry including onTaskError', async () => {
    const dir = await makeTempDir('orc-s107-modes-');
    let failFirstT1 = true;

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· T1 —') && failFirstT1) {
        failFirstT1 = false;
        throw new Error('simulated worker crash');
      }
      return {
        text: '## Summary\nTask completed.\n## Artifacts\n- src/ok.ts',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'All Modes Test',
        goal: 'Verify live callbacks for single, batch, all, and retry',
        preset: 'epic',
        cwd: dir,
      });

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Fails once then succeeds on retry',
        objective: 'Run T1',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Runs in batch',
        objective: 'Run T2',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T3',
        title: 'Runs in all mode',
        objective: 'Run T3',
        roleId: 'fixer',
      });

      const started: string[] = [];
      const finished: string[] = [];
      const errored: Array<{ key?: string; error: string }> = [];
      const events: string[] = [];

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: ws.domainId,
        domainSlug: 'default',
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: dir,
        permissionMode: 'auto',
        processControl: createStubProcessControl({
          onTaskStart(task: SessionTask) {
            started.push(task.key ?? task.id);
          },
          onTaskEvent(task: SessionTask, ev: HarnessEvent) {
            events.push(`${task.key ?? task.id}:${ev.type}`);
          },
          onTaskFinish(task: SessionTask) {
            finished.push(task.key ?? task.id);
          },
          onTaskError(task: SessionTask, error: string) {
            errored.push({ ...(task.key ? { key: task.key } : {}), error });
          },
        }),
      });

      const taskRun = bundle.tools.find((t) => t.name === 'task_run')!;
      const taskRetry = bundle.tools.find((t) => t.name === 'task_retry')!;
      const execCtx = {
        runId: 'run_s107_modes',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // single mode -> fails and emits onTaskError
      const singleRes = await taskRun.execute({ mode: 'single', taskRef: 'T1' }, execCtx);
      expect(singleRes.isError).toBe(true);
      expect(errored).toHaveLength(1);
      expect(errored[0]?.key).toBe('T1');
      expect(errored[0]?.error).toContain('simulated worker crash');

      // task_retry -> succeeds and emits start/event/finish
      const retryRes = await taskRetry.execute({ taskRef: 'T1' }, execCtx);
      expect(retryRes.isError).toBe(false);
      expect(finished).toContain('T1');

      // batch mode -> runs T2
      const batchRes = await taskRun.execute({ mode: 'batch', taskKeys: ['T2'] }, execCtx);
      expect(batchRes.isError).toBe(false);
      expect(finished).toContain('T2');

      // all mode -> runs remaining T3
      const allRes = await taskRun.execute({ mode: 'all' }, execCtx);
      expect(allRes.isError).toBe(false);
      expect(finished).toContain('T3');

      expect(started).toEqual(['T1', 'T1', 'T2', 'T3']);
      expect(events.some((e) => e === 'T3:text.delta')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('triggers onStateChanged and onDelegationStateChanged during and after orch_consult_role, orch_run_council, and orch_delegate_role', async () => {
    const dir = await makeTempDir('orc-s107-delegations-');
    const consultStarted = createDeferred<void>();
    const releaseConsult = createDeferred<void>();
    let gateFirstConsult = true;

    const bridge = new FakeBridge(async (req) => {
      if (gateFirstConsult && req.input.includes('inspect architecture')) {
        gateFirstConsult = false;
        consultStarted.resolve();
        await releaseConsult.promise;
      }
      return { text: `Specialist reply for: ${req.input.slice(0, 40)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.roles.setRoleBinding('oracle', parseBindingSpec('native:openai@gpt-4o'));
      app.roles.setRoleBinding('fixer', parseBindingSpec('native:openai@gpt-4o'));
      app.roles.setCouncilMaster(parseBindingSpec('native:openai@gpt-4o'));
      app.roles.setCouncilSeat('alpha', parseBindingSpec('native:openai@gpt-4o'), {
        focus: 'architecture',
      });
      app.roles.setCouncilSeat('beta', parseBindingSpec('native:openai@gpt-4o-mini'), {
        focus: 'risk',
      });

      const ws = app.workSessions.createWorkSession({
        title: 'Delegation Live Test',
        goal: 'Verify realtime delegation notifications',
        preset: 'epic',
        cwd: dir,
      });

      let ctxStateChangedCount = 0;
      let processStateChangedCount = 0;
      let delegationChangedCount = 0;

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: ws.domainId,
        domainSlug: 'default',
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: dir,
        permissionMode: 'auto',
        onStateChanged() {
          ctxStateChangedCount += 1;
        },
        processControl: createStubProcessControl({
          onStateChanged() {
            processStateChangedCount += 1;
          },
          onDelegationStateChanged() {
            delegationChangedCount += 1;
          },
        }),
      });

      const consultTool = bundle.tools.find((t) => t.name === 'orch_consult_role')!;
      const councilTool = bundle.tools.find((t) => t.name === 'orch_run_council')!;
      const delegateTool = bundle.tools.find((t) => t.name === 'orch_delegate_role')!;
      const execCtx = {
        runId: 'run_s107_dlg',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // 1. orch_consult_role: must notify both on start (before resolving) and on finish
      let consultResolved = false;
      const consultPromise = Promise.resolve(
        consultTool.execute({ roleId: 'oracle', prompt: 'inspect architecture' }, execCtx),
      ).then((res) => {
        consultResolved = true;
        return res;
      });

      await consultStarted.promise;
      expect(consultResolved).toBe(false);
      const midConsultStateCount = ctxStateChangedCount;
      const midConsultDelegationCount = delegationChangedCount;
      expect(midConsultStateCount).toBeGreaterThanOrEqual(1);
      expect(processStateChangedCount).toBeGreaterThanOrEqual(1);
      expect(midConsultDelegationCount).toBeGreaterThanOrEqual(1);

      releaseConsult.resolve();
      const consultRes = await consultPromise;
      expect(consultRes.isError).toBe(false);
      expect(ctxStateChangedCount).toBeGreaterThan(midConsultStateCount);
      expect(delegationChangedCount).toBeGreaterThan(midConsultDelegationCount);

      // 2. orch_run_council: must notify on start, seat lifecycle, master start, and finish
      const beforeCouncilState = ctxStateChangedCount;
      const beforeCouncilDelegation = delegationChangedCount;
      const councilRes = await councilTool.execute(
        { prompt: 'evaluate live callback bus design' },
        execCtx,
      );
      expect(councilRes.isError).toBe(false);
      // Expect multiple ticks: start + 2 seats start/finish + master start + finish
      expect(ctxStateChangedCount - beforeCouncilState).toBeGreaterThanOrEqual(5);
      expect(delegationChangedCount - beforeCouncilDelegation).toBeGreaterThanOrEqual(5);

      // 3. orch_delegate_role (sync)
      const beforeSyncDelegate = delegationChangedCount;
      const syncDelegateRes = await delegateTool.execute(
        { roleId: 'fixer', prompt: 'implement small helper' },
        execCtx,
      );
      expect(syncDelegateRes.isError).toBe(false);
      expect(delegationChangedCount - beforeSyncDelegate).toBeGreaterThanOrEqual(2);

      // 4. orch_delegate_role (background)
      const beforeBgDelegate = delegationChangedCount;
      const bgDelegateRes = await delegateTool.execute(
        { roleId: 'fixer', prompt: 'run background polish', background: true },
        execCtx,
      );
      expect(bgDelegateRes.isError).toBe(false);
      expect(delegationChangedCount - beforeBgDelegate).toBeGreaterThanOrEqual(1);
      // Wait briefly for the background delegation to finish and trigger completion notification
      await new Promise((r) => setTimeout(r, 50));
      expect(delegationChangedCount - beforeBgDelegate).toBeGreaterThanOrEqual(2);
    } finally {
      await app.close();
    }
  });
});

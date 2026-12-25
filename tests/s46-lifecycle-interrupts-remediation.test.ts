import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BackgroundTaskEvent } from '../src/app/background-task-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  resolveEffectiveQuickActions,
} from '../src/app/task-handoff-service.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition in s46 test');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 46 (#295-s2): Task lifecycle interrupts, follow-up preservation & state-machine enforcement', () => {
  it('A2: executes queued follow-ups submitted during run_task and during handoff distillation, and surfaces droppedFollowUps on failure', async () => {
    const dir = await makeTempDir('orc-s46-a2-');
    const runStarted = createDeferred<void>();
    const releaseRun = createDeferred<void>();
    const seenInputs: string[] = [];

    const bridge = new FakeBridge(async (req) => {
      seenInputs.push(req.input);
      if (req.input.includes('Direct Task Execution')) {
        runStarted.resolve();
        await releaseRun.promise;
        return { text: '## Summary\nDirect run succeeded cleanly.\nARTIFACTS: src/a.ts' };
      }
      if (req.input.includes('FAIL_NOW')) {
        throw new Error('Simulated turn crash');
      }
      return { text: `Handled: ${req.input.slice(0, 40)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // 1. Follow-up queued during `dispatchRunTask` (mode='run_task') MUST run after run_task completes
      const task1 = app.planner.createTask({
        title: 'Run task follow-up preservation',
        problem: 'Verify run_task executes follow-up queue',
        cwd: dir,
        tier: 'simple',
      });
      const runHandle = app.backgroundTasks.dispatchRunTask({ taskRef: task1.id });
      await runStarted.promise;

      const queued = app.backgroundTasks.dispatchTaskTurn({
        taskRef: task1.id,
        input: 'FOLLOW_UP_AFTER_RUN_TASK',
      });
      expect(queued.queuedFollowUp).toBe(true);

      releaseRun.resolve();
      await runHandle.promise;
      await waitFor(
        () =>
          seenInputs.some((x) => x.includes('FOLLOW_UP_AFTER_RUN_TASK')) &&
          app.backgroundTasks.getRunningCount() === 0,
      );
      expect(seenInputs.some((x) => x.includes('FOLLOW_UP_AFTER_RUN_TASK'))).toBe(true);

      // 2. Follow-up queued while a turn fails MUST be returned via finished.droppedFollowUps
      const failStarted = createDeferred<void>();
      const releaseFail = createDeferred<void>();
      const failBridge = new FakeBridge(async (req) => {
        if (req.input.includes('FAIL_HOLD')) {
          failStarted.resolve();
          await releaseFail.promise;
          throw new Error('Backend explosion');
        }
        return { text: 'ok' };
      });
      const app2 = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: failBridge });
      try {
        seedProvider(app2);
        const events: BackgroundTaskEvent[] = [];
        app2.backgroundTasks.subscribe((ev) => events.push(ev));

        const h = app2.backgroundTasks.dispatchTaskTurn({
          title: 'Fail with queued follow-up',
          input: 'FAIL_HOLD',
          cwd: dir,
          tier: 'simple',
        });
        await failStarted.promise;
        app2.backgroundTasks.dispatchTaskTurn({
          taskRef: h.task.id,
          input: 'DO_NOT_SILENTLY_LOSE_ME',
        });
        releaseFail.resolve();
        await h.promise;

        const finished = events.find((e) => e.kind === 'finished');
        expect(finished?.kind).toBe('finished');
        if (finished?.kind === 'finished') {
          expect(finished.event.outcome).toBe('failed');
          expect(finished.event.droppedFollowUps).toEqual(['DO_NOT_SILENTLY_LOSE_ME']);
        }
      } finally {
        await app2.close();
      }
    } finally {
      await app.close();
    }
  });

  it('A3 & B3: aborting a running DAG subtask resets subtask to ready (not failed) so resume succeeds cleanly, and aborting direct/planning transitions to paused', async () => {
    const dir = await makeTempDir('orc-s46-a3-');
    let s1Attempts = 0;
    const s1Started = createDeferred<void>();
    const directStarted = createDeferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('/ S1\n') || req.input.includes('Do S1')) {
        s1Attempts += 1;
        if (s1Attempts === 1) {
          s1Started.resolve();
          await new Promise<void>((_, reject) => {
            const fail = () => {
              const err = new Error('ACP prompt cancelled by caller') as Error & { code?: string };
              err.code = 'CANCELLED';
              reject(err);
            };
            if (req.signal?.aborted) {
              fail();
              return;
            }
            req.signal?.addEventListener('abort', fail, { once: true });
          });
        }
        return { text: '## Summary\nS1 completed after resume.\nARTIFACTS: src/s1.ts' };
      }
      if (req.input.includes('/ S2\n') || req.input.includes('Do S2')) {
        return { text: '## Summary\nS2 completed cleanly.\nARTIFACTS: src/s2.ts' };
      }
      if (req.input.includes('ABORT_DIRECT')) {
        directStarted.resolve();
        await new Promise<void>((_, reject) => {
          const fail = () => {
            const err = new Error('Aborted') as Error & { code?: string };
            err.name = 'AbortError';
            reject(err);
          };
          if (req.signal?.aborted) {
            fail();
            return;
          }
          req.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // 1. DAG pause -> resume must NOT fail with phantom `Subtask(s) failed: `
      const dagTask = app.planner.createTask({
        title: 'DAG pause resume test',
        problem: 'Verify pause/resume on DAG',
        cwd: dir,
        tier: 'simple',
        policy: { executionMode: 'dag', planMode: 'none', verificationMode: 'quick' },
      });
      app.orchestrator.replaceSubtasks(dagTask.id, [
        { key: 'S1', title: 'First step', objective: 'Do S1' },
        { key: 'S2', title: 'Second step', objective: 'Do S2', dependsOn: ['S1'] },
      ]);

      const run1 = app.backgroundTasks.dispatchRunTask({ taskRef: dagTask.id });
      await s1Started.promise;
      app.backgroundTasks.pauseOrCancelTask(dagTask.id, 'User paused mid-S1');
      await run1.promise;

      const s1AfterPause = app.store.getSubtaskByKey(dagTask.id, 'S1')!;
      expect(s1AfterPause.status).toBe('ready');
      expect(app.planner.getTask(dagTask.id).status).toBe('paused');

      // Resume without resetFailed=true must cleanly execute S1 then S2 and complete
      const resumed = app.backgroundTasks.dispatchResumeTask({ taskRef: dagTask.id });
      expect(resumed.mode).toBe('dag_run');
      const finalTask = await resumed.handle.promise;
      expect(finalTask.status).toBe('completed');
      expect(app.store.getSubtaskByKey(dagTask.id, 'S1')!.status).toBe('completed');
      expect(app.store.getSubtaskByKey(dagTask.id, 'S2')!.status).toBe('completed');

      // 2. Direct execution abort -> paused (NOT failed)
      const directTask = app.planner.createTask({
        title: 'Direct abort test',
        problem: 'ABORT_DIRECT',
        cwd: dir,
        tier: 'simple',
      });
      const ac = new AbortController();
      const directPromise = app.orchestrator.runTask(directTask.id, { signal: ac.signal });
      await directStarted.promise;
      ac.abort();
      const directRes = await directPromise;
      expect(directRes.task.status).toBe('paused');
      expect(directRes.failedKeys).toEqual([]);
      // 3. Planning turn abort -> paused (NOT failed)
      const planTask = app.planner.createTask({
        title: 'Plan abort test',
        problem: 'ABORT_DIRECT plan',
        cwd: dir,
        tier: 'complex',
      });
      const planAc = new AbortController();
      const planStarted = createDeferred<void>();
      const planBridge = new FakeBridge(async (req) => {
        planStarted.resolve();
        await new Promise<void>((_, reject) => {
          const fail = () => {
            const err = new Error('Plan aborted') as Error & { code?: string };
            err.name = 'AbortError';
            reject(err);
          };
          if (req.signal?.aborted) {
            fail();
            return;
          }
          req.signal?.addEventListener('abort', fail, { once: true });
        });
        return { text: '' };
      });
      const planApp = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: planBridge });
      try {
        seedProvider(planApp);
        const pt = planApp.planner.createTask({
          title: 'Plan abort',
          problem: 'Need plan',
          cwd: dir,
          tier: 'complex',
        });
        const planPromise = planApp.planner.generatePlan(pt.id, { signal: planAc.signal });
        await planStarted.promise;
        planAc.abort();
        await expect(planPromise).rejects.toThrow(/abort/i);
        expect(planApp.planner.getTask(pt.id).status).toBe('paused');
      } finally {
        await planApp.close();
      }
      expect(planTask.status).toBe('draft');
    } finally {
      await app.close();
    }
  });

  it('A4: empty or cancelled direct/subtask runs never mark completed with fake fallback summary', async () => {
    const dir = await makeTempDir('orc-s46-a4-');
    const bridge = new FakeBridge(async () => ({ text: '   ' }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // Direct run returning empty reply -> blocked (never completed with 'Direct execution completed')
      const directTask = app.planner.createTask({
        title: 'Empty direct reply',
        problem: 'Do something',
        cwd: dir,
        tier: 'simple',
      });
      const directRes = await app.orchestrator.runTask(directTask.id);
      expect(directRes.task.status).toBe('blocked');
      expect(directRes.task.verificationSummary).toBeUndefined();

      // DAG subtask returning empty reply -> failed, parent -> failed (downstream S2 skipped/not run)
      const dagTask = app.planner.createTask({
        title: 'Empty subtask reply',
        problem: 'Run DAG',
        cwd: dir,
        tier: 'simple',
        policy: { executionMode: 'dag', planMode: 'none', verificationMode: 'quick' },
      });
      app.orchestrator.replaceSubtasks(dagTask.id, [
        { key: 'S1', title: 'Empty step', objective: 'Will return empty' },
        { key: 'S2', title: 'Downstream step', objective: 'Depends on S1', dependsOn: ['S1'] },
      ]);
      const dagRes = await app.orchestrator.runTask(dagTask.id);
      expect(dagRes.task.status).toBe('failed');
      expect(dagRes.failedKeys).toEqual(['S1']);
      expect(app.store.getSubtaskByKey(dagTask.id, 'S1')!.status).toBe('failed');
      expect(app.store.getSubtaskByKey(dagTask.id, 'S2')!.status).toBe('pending');
    } finally {
      await app.close();
    }
  });

  it('B1: enforces state machine on pauseTask, approvePlan, markSubtaskCompleted (strict verifying), retrySubtask parent sync, and replaceSubtasks guard', async () => {
    const dir = await makeTempDir('orc-s46-b1-');
    let attempt = 0;
    const bridge = new FakeBridge(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('Transient failure');
      return { text: '## Summary\nFixed cleanly.\nARTIFACTS: src/fix.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // Completed task cannot be paused or re-approved
      const doneTask = app.planner.createTask({
        title: 'Already completed',
        problem: 'Done',
        cwd: dir,
        tier: 'simple',
      });
      app.store.createTaskPlan({
        taskId: doneTask.id,
        markdown: '## 问题分析\na\n## 实施步骤\nb\n## 风险与应对\nc\n## 验收标准\nd',
        sections: { analysis: 'a', steps: 'b', risks: 'c', acceptance: 'd' },
      });
      app.planner.transitionTask(doneTask.id, 'running');
      app.planner.completeTask(doneTask.id, { verificationSummary: 'Verified' });
      expect(() => app.orchestrator.pauseTask(doneTask.id)).toThrow(/not permitted/i);
      expect(() => app.planner.approvePlan(doneTask.id)).toThrow(/Cannot approve plan/i);

      // Strict task: markSubtaskCompleted on final subtask enters verifying (NOT completed)
      const strictTask = app.planner.createTask({
        title: 'Strict verification DAG',
        problem: 'Must verify strictly',
        cwd: dir,
        tier: 'complex',
        policy: { planMode: 'none', executionMode: 'dag', verificationMode: 'strict' },
      });
      app.orchestrator.replaceSubtasks(strictTask.id, [
        { key: 'S1', title: 'Only subtask', objective: 'Build feature' },
      ]);
      app.planner.transitionTask(strictTask.id, 'running');
      app.orchestrator.markSubtaskCompleted(strictTask.id, 'S1', 'Implemented S1', ['src/x.ts']);
      expect(app.planner.getTask(strictTask.id).status).toBe('verifying');

      // replaceSubtasks refuses to wipe completed subtasks unless force=true
      expect(() =>
        app.orchestrator.replaceSubtasks(strictTask.id, [
          { key: 'S2', title: 'Replacement', objective: 'New' },
        ]),
      ).toThrow(/already completed/i);
      const forced = app.orchestrator.replaceSubtasks(
        strictTask.id,
        [{ key: 'S2', title: 'Replacement', objective: 'New' }],
        { force: true },
      );
      expect(forced.map((s) => s.key)).toEqual(['S2']);

      // retrySubtask reconciles failed parent task when the failed subtask succeeds
      const retryTask = app.planner.createTask({
        title: 'Retry sync parent',
        problem: 'Test retry sync',
        cwd: dir,
        tier: 'simple',
        policy: { planMode: 'none', executionMode: 'dag', verificationMode: 'quick' },
      });
      app.orchestrator.replaceSubtasks(retryTask.id, [
        { key: 'S1', title: 'Flaky step', objective: 'Run once fails then passes' },
      ]);
      const firstRun = await app.orchestrator.runTask(retryTask.id);
      expect(firstRun.task.status).toBe('failed');

      await app.orchestrator.retrySubtask(retryTask.id, 'S1');
      // Parent failed -> running -> completed (quick verification) via state machine
      expect(app.planner.getTask(retryTask.id).status).toBe('completed');
    } finally {
      await app.close();
    }
  });

  it('B4 & checkpoint nextAction: omits unreachable done action for draft/planning/approved handoffs and refreshes stale nextAction on stage change', async () => {
    const dir = await makeTempDir('orc-s46-b4-');
    const bridge = new FakeBridge(async (req) => {
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_s46_b4',
        timestamp: new Date().toISOString(),
        toolCallId: 'call_verify',
        toolName: 'run_command',
        input: { command: 'pnpm test' },
      });
      return { text: 'All verification checks look ready.' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // Unreachable statuses never include `done` quick action
      for (const st of ['draft', 'planning', 'plan_ready', 'approved'] as const) {
        const actions = buildQuickActionsForHandoff({
          taskStatus: st,
          outcome: 'awaiting_action',
        });
        expect(actions.some((a) => a.kind === 'complete')).toBe(false);
      }
      // Reachable status (`verifying`) still includes `done`
      const verifyingActions = buildQuickActionsForHandoff({
        taskStatus: 'verifying',
        outcome: 'awaiting_action',
      });
      expect(verifyingActions.some((a) => a.kind === 'complete')).toBe(true);

      // Legacy persisted handoff row with `done` on a `planning` task strips `done` on read
      const t = app.planner.createTask({
        title: 'Planning task handoff',
        problem: 'Drafting plan',
        cwd: dir,
        tier: 'medium',
      });
      app.planner.transitionTask(t.id, 'planning');
      const h = app.store.createTaskHandoff({
        domainId: t.domainId,
        taskId: t.id,
        taskStatus: 'planning',
        outcome: 'awaiting_action',
        headline: 'Planning update',
        summaryMarkdown: 'Drafting...',
        quickActions: [{ id: 'done', label: '验收完成', kind: 'complete' }],
        summarySource: 'heuristic',
      });
      const resolved = resolveEffectiveQuickActions(h);
      expect(resolved.some((a) => a.kind === 'complete')).toBe(false);

      // Checkpoint nextAction refreshes when task advances to a new stage
      const cpTask = app.planner.createTask({
        title: 'NextAction refresh test',
        problem: 'Verify nextAction updates',
        cwd: dir,
        tier: 'medium',
      });
      app.checkpoints.saveCheckpoint(cpTask.id, {
        stage: 'paused',
        decisions: [],
        blockers: [],
        nextAction: 'Resume task from interrupted breakpoint.',
        contextSummary: 'Paused earlier',
      });
      app.planner.transitionTask(cpTask.id, 'running');
      app.planner.transitionTask(cpTask.id, 'verifying');
      await app.chat.sendMessage({
        sessionId: cpTask.orchestratorSessionId,
        input: 'Check verification results',
        agentMode: 'orchestrator',
        activeTaskId: cpTask.id,
        permissionMode: 'auto',
      });
      const latestCp = app.store.getLatestTaskCheckpoint(cpTask.id)!;
      expect(latestCp.stage).toBe('verifying');
      expect(latestCp.nextAction).toContain('Verify acceptance criteria');
      expect(latestCp.nextAction).not.toContain('interrupted breakpoint');
    } finally {
      await app.close();
    }
  });
});

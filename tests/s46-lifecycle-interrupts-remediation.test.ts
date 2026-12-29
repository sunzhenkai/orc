import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import type { WorkSessionRunnerEvent } from '../src/app/work-session-runner.js';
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

describe('Slice 46 (#295-s2): WorkSession lifecycle interrupts, follow-up preservation & state-machine enforcement', () => {
  it('A2: executes queued follow-ups submitted during dispatchRunTasks and surfaces droppedFollowUps on failure', async () => {
    const dir = await makeTempDir('orc-s46-a2-');
    const runStarted = createDeferred<void>();
    const releaseRun = createDeferred<void>();
    const seenInputs: string[] = [];

    const bridge = new FakeBridge(async (req) => {
      seenInputs.push(req.input);
      if (req.input.includes('Direct Work Session Execution')) {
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

      // 1. Follow-up queued during `dispatchRunTasks` (mode='run_tasks') MUST run after run_tasks completes
      const ws1 = app.workSessions.createWorkSession({
        title: 'Run tasks follow-up preservation',
        goal: 'Verify dispatchRunTasks executes follow-up queue',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      const runHandle = app.workSessionRunner.dispatchRunTasks({ sessionRef: ws1.id });
      await runStarted.promise;

      const queued = app.workSessionRunner.dispatchTurn({
        sessionRef: ws1.id,
        input: 'FOLLOW_UP_AFTER_RUN_TASK',
      });
      expect(queued.queued).toBe(true);

      releaseRun.resolve();
      await runHandle.promise;
      await waitFor(
        () =>
          seenInputs.some((x) => x.includes('FOLLOW_UP_AFTER_RUN_TASK')) &&
          app.workSessionRunner.getRunningCount() === 0,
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
        const events: WorkSessionRunnerEvent[] = [];
        app2.workSessionRunner.subscribe((ev) => events.push(ev));

        const h = app2.workSessionRunner.dispatchTurn({
          title: 'Fail with queued follow-up',
          input: 'FAIL_HOLD',
          cwd: dir,
        });
        await failStarted.promise;
        app2.workSessionRunner.dispatchTurn({
          sessionRef: h.session.id,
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

  it('A3 & B3: aborting a running DAG task resets task to pending (not failed) so resume succeeds cleanly, and aborting direct/planning transitions to paused', async () => {
    const dir = await makeTempDir('orc-s46-a3-');
    let s1Attempts = 0;
    const s1Started = createDeferred<void>();
    const directStarted = createDeferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· S1') || req.input.includes('Do S1')) {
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
      if (req.input.includes('· S2') || req.input.includes('Do S2')) {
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

      // 1. DAG pause -> resume must NOT fail with phantom `Task(s) failed:`
      const dagSession = app.workSessions.createWorkSession({
        title: 'DAG pause resume test',
        goal: 'Verify pause/resume on DAG',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      app.sessionTasks.replaceExecutableTasks(dagSession.id, [
        { key: 'S1', title: 'First step', objective: 'Do S1' },
        { key: 'S2', title: 'Second step', objective: 'Do S2', dependsOn: ['S1'] },
      ]);

      const run1 = app.workSessionRunner.dispatchRunTasks({ sessionRef: dagSession.id });
      await s1Started.promise;
      app.workSessionRunner.pauseOrCancelSession(dagSession.id, 'pause', 'User paused mid-S1');
      await run1.promise;

      const s1AfterPause = app.store.getSessionTaskByKey('work_session', dagSession.id, 'S1')!;
      expect(s1AfterPause.status).toBe('pending');
      expect(app.workSessions.getWorkSession(dagSession.id).status).toBe('paused');

      // Re-dispatching DAG tasks must cleanly execute S1 then S2 and finish done
      const resumed = app.workSessionRunner.dispatchRunTasks({ sessionRef: dagSession.id });
      const finalEvent = await resumed.promise;
      expect(finalEvent.session.status).toBe('done');
      expect(app.store.getSessionTaskByKey('work_session', dagSession.id, 'S1')!.status).toBe('done');
      expect(app.store.getSessionTaskByKey('work_session', dagSession.id, 'S2')!.status).toBe('done');

      // 2. Direct execution abort -> paused (NOT failed)
      const directSession = app.workSessions.createWorkSession({
        title: 'Direct abort test',
        goal: 'ABORT_DIRECT',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      const ac = new AbortController();
      const directPromise = app.sessionTasks.runSessionTasks(directSession.id, {
        signal: ac.signal,
      });
      await directStarted.promise;
      ac.abort();
      const directRes = await directPromise;
      expect(directRes.session.status).toBe('paused');
      expect(directRes.failedKeys).toEqual([]);

      // 3. Planning turn abort -> paused (NOT failed)
      const planSession = app.workSessions.createWorkSession({
        title: 'Plan abort test',
        goal: 'ABORT_DIRECT plan',
        cwd: dir,
        preset: 'epic',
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
        const pt = planApp.workSessions.createWorkSession({
          title: 'Plan abort',
          goal: 'Need plan',
          cwd: dir,
          preset: 'epic',
        });
        const planPromise = planApp.workSessions.generatePlan(pt.id, { signal: planAc.signal });
        await planStarted.promise;
        planAc.abort();
        await expect(planPromise).rejects.toThrow(/abort/i);
        expect(planApp.workSessions.getWorkSession(pt.id).status).toBe('paused');
      } finally {
        await planApp.close();
      }
      expect(planSession.status).toBe('active');
    } finally {
      await app.close();
    }
  });

  it('A4: empty or cancelled direct/task runs never mark done with fake fallback summary', async () => {
    const dir = await makeTempDir('orc-s46-a4-');
    const bridge = new FakeBridge(async () => ({ text: '   ' }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // Direct run returning empty reply -> failed (never done with fake fallback summary)
      const directSession = app.workSessions.createWorkSession({
        title: 'Empty direct reply',
        goal: 'Do something',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      const directRes = await app.sessionTasks.runSessionTasks(directSession.id);
      expect(directRes.session.status).toBe('failed');
      expect(directRes.session.verificationSummary).toBeUndefined();

      // DAG task returning empty reply -> retries 2 times (3 attempts), then auto-pauses (never done; S2 stays pending)
      const dagSession = app.workSessions.createWorkSession({
        title: 'Empty task reply',
        goal: 'Run DAG',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      app.sessionTasks.replaceExecutableTasks(dagSession.id, [
        { key: 'S1', title: 'Empty step', objective: 'Will return empty' },
        { key: 'S2', title: 'Downstream step', objective: 'Depends on S1', dependsOn: ['S1'] },
      ]);
      const dagRes = await app.sessionTasks.runSessionTasks(dagSession.id);
      expect(dagRes.session.status).toBe('paused');
      expect(dagRes.pausedByRetryExhaustion).toBe(true);
      expect(dagRes.failedKeys).toEqual(['S1']);
      expect(app.store.getSessionTaskByKey('work_session', dagSession.id, 'S1')!.status).toBe(
        'failed',
      );
      expect(app.store.getSessionTaskByKey('work_session', dagSession.id, 'S1')!.attempts).toBe(3);
      expect(app.store.getSessionTaskByKey('work_session', dagSession.id, 'S2')!.status).toBe(
        'pending',
      );
    } finally {
      await app.close();
    }
  });

  it('B1: enforces state machine on pauseSession, approvePlan, strict verification (waiting before done), retryTask parent sync, and DAG validation', async () => {
    const dir = await makeTempDir('orc-s46-b1-');
    let flakyAttempt = 0;
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Run once fails then passes')) {
        flakyAttempt += 1;
        if (flakyAttempt === 1) throw new Error('Transient failure');
        return { text: '## Summary\nFixed cleanly.\nARTIFACTS: src/fix.ts' };
      }
      return { text: '## Summary\nBuilt feature cleanly.\nARTIFACTS: src/x.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // Done session cannot be paused or re-approved
      const doneSession = app.workSessions.createWorkSession({
        title: 'Already done',
        goal: 'Done',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      const createdPlan = app.store.createSessionPlan({
        workSessionId: doneSession.id,
        markdown: '## 问题分析\na\n## 实施步骤\nb\n## 风险与应对\nc\n## 验收标准\nd',
        sections: { analysis: 'a', steps: 'b', risks: 'c', acceptance: 'd' },
      });
      app.store.updateWorkSession(doneSession.id, { activePlanVersion: createdPlan.version });
      app.workSessions.completeWorkSession(doneSession.id, { verificationSummary: 'Verified' });
      expect(() => app.sessionTasks.pauseSession(doneSession.id)).toThrow(/Cannot transition/i);
      expect(() => app.workSessions.approvePlan(doneSession.id)).toThrow(/Cannot approve plan/i);

      // Strict session: agent transition to done without verificationSummary is refused;
      // runSessionTasks with enterWaiting enters waiting (NOT done) until verified
      const strictSession = app.workSessions.createWorkSession({
        title: 'Strict verification DAG',
        goal: 'Must verify strictly',
        cwd: dir,
        policy: { verificationMode: 'strict' },
      });
      expect(() =>
        app.workSessions.transitionWorkSession(strictSession.id, 'done', { actor: 'agent' }),
      ).toThrow(/Strict verification requires/i);

      app.sessionTasks.replaceExecutableTasks(strictSession.id, [
        { key: 'S1', title: 'Only task', objective: 'Build feature' },
      ]);
      const strictRun = await app.sessionTasks.runSessionTasks(strictSession.id, {
        enterWaiting: true,
      });
      expect(strictRun.session.status).toBe('waiting');
      expect(app.store.getSessionTaskByKey('work_session', strictSession.id, 'S1')!.status).toBe(
        'done',
      );
      const strictDone = app.workSessions.completeWorkSession(strictSession.id, {
        verificationSummary: 'Verified S1 end-to-end',
      });
      expect(strictDone.status).toBe('done');

      // replaceExecutableTasks rejects cyclic DAG
      const dagValidationSession = app.workSessions.createWorkSession({
        title: 'DAG validation',
        goal: 'Reject cycle',
        cwd: dir,
      });
      expect(() =>
        app.sessionTasks.replaceExecutableTasks(dagValidationSession.id, [
          { key: 'S1', title: 'A', objective: 'A', dependsOn: ['S2'] },
          { key: 'S2', title: 'B', objective: 'B', dependsOn: ['S1'] },
        ]),
      ).toThrow(/Invalid task DAG/i);

      // retryTask reconciles failed parent WorkSession when the failed task succeeds
      const retrySession = app.workSessions.createWorkSession({
        title: 'Retry sync parent',
        goal: 'Test retry sync',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      app.sessionTasks.replaceExecutableTasks(retrySession.id, [
        { key: 'S1', title: 'Flaky step', objective: 'Run once fails then passes' },
      ]);
      const firstRun = await app.sessionTasks.runSessionTasks(retrySession.id, {
        maxTaskRetries: 0,
      });
      expect(firstRun.session.status).toBe('failed');

      const retried = await app.sessionTasks.retryTask(retrySession.id, 'S1');
      expect(retried.task.status).toBe('done');
      expect(app.workSessions.getWorkSession(retrySession.id).status).toBe('done');
    } finally {
      await app.close();
    }
  });

  it('B4 & checkpoint nextAction: omits unreachable done action for failed/plan-gated handoffs and refreshes stale nextAction on stage change', async () => {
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
      return { text: '## Summary\nAll verification checks look ready.\nARTIFACTS: src/check.ts' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // Unreachable / plan-gated statuses never include `done` quick action
      const failedActions = buildQuickActionsForHandoff({
        workSessionStatus: 'failed',
        outcome: 'failed',
      });
      expect(failedActions.some((a) => a.kind === 'complete')).toBe(false);

      const planGatedActions = buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        phaseGate: 'plan_approval',
      });
      expect(planGatedActions.some((a) => a.kind === 'complete')).toBe(false);

      // Reachable status (`waiting` without plan gate) still includes `done`
      const waitingActions = buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        phaseGate: 'none',
      });
      expect(waitingActions.some((a) => a.kind === 'complete')).toBe(true);

      // Persisted handoff row with `done` on a plan_approval waiting session strips `done` on read
      const ws = app.workSessions.createWorkSession({
        title: 'Plan-gated session handoff',
        goal: 'Drafting plan',
        cwd: dir,
        preset: 'epic',
      });
      app.workSessions.transitionWorkSession(ws.id, 'waiting');
      const h = app.store.createSessionHandoff({
        domainId: ws.domainId,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'Plan ready for review',
        summaryMarkdown: 'Drafting...',
        quickActions: [{ id: 'done', label: '验收完成', kind: 'complete' }],
        summarySource: 'heuristic',
      });
      const resolved = resolveEffectiveQuickActions(h);
      expect(resolved.some((a) => a.kind === 'complete')).toBe(false);

      // Checkpoint nextAction refreshes when session advances from paused to waiting
      const cpSession = app.workSessions.createWorkSession({
        title: 'NextAction refresh test',
        goal: 'Verify nextAction updates',
        cwd: dir,
        policy: { verificationMode: 'strict' },
      });
      app.sessionTasks.replaceExecutableTasks(cpSession.id, [
        { key: 'S1', title: 'Verify step', objective: 'Check verification results' },
      ]);
      app.workSessions.transitionWorkSession(cpSession.id, 'paused');
      app.checkpoints.saveCheckpoint(cpSession.id, {
        stage: 'paused',
        decisions: [],
        blockers: [],
        nextAction: 'Resume session from interrupted breakpoint.',
        contextSummary: 'Paused earlier',
      });

      const res = await app.sessionTasks.runSessionTasks(cpSession.id, {
        permissionMode: 'auto',
        enterWaiting: true,
      });
      expect(res.session.status).toBe('waiting');
      const latestCp = app.store.getLatestSessionCheckpoint(cpSession.id)!;
      expect(latestCp.stage).toBe('waiting');
      expect(latestCp.nextAction).toContain('Verify acceptance criteria');
      expect(latestCp.nextAction).not.toContain('interrupted breakpoint');
    } finally {
      await app.close();
    }
  });
});

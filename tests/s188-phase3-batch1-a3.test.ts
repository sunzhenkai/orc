import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type {
  CompactTaskWaitResult,
  TaskDispatchResult,
  TaskWaitResult,
  YieldWaitAcceptedResult,
} from '../src/app/task-dispatch-manager.js';
import { resolveEfficiencyFlags } from '../src/domain/efficiency-flags.js';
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

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-a3',
    defaultModel: 'gpt-5',
    models: ['gpt-5'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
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
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 1 A3: Event-driven wait yield & compact result hardening', () => {
  it('reduces repeat-wait polling after timeout by >=80% across controlled long-running batches with ORC_EXP_WAIT_YIELD + ORC_EXP_WAIT_COMPACT_RESULT', async () => {
    const dir = await makeTempDir('orc-a3-repeat-wait-');
    const BATCH_COUNT = 8;

    const runScenario = async (useYield: boolean): Promise<{ repeatWaits: number; completed: number }> => {
      let repeatWaits = 0;
      let completed = 0;

      for (let i = 0; i < BATCH_COUNT; i += 1) {
        const workerGate = createDeferred();
        let orchTurn = 0;
        let runId = '';

        const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
          if (req.agentMode === 'task_worker') {
            await workerGate.promise;
            return { text: `## Summary\nBatch ${i} finished.` };
          }
          orchTurn += 1;
          const dispatchTool = req.extraTools!.find((t) => t.name === 'task_dispatch')!;
          const waitTool = req.extraTools!.find((t) => t.name === 'task_wait')!;
          const execCtx = { runId: `t_${orchTurn}`, sessionId: req.sessionId, signal: req.signal! };

          if (orchTurn === 1) {
            const dRes = JSON.parse(
              (await dispatchTool.execute({ mode: 'next_wave' }, execCtx)).content,
            ) as TaskDispatchResult;
            runId = dRes.runId;

            if (useYield) {
              const w = JSON.parse(
                (
                  await waitTool.execute(
                    { runId, maxWaitMs: 50, yieldToRunner: true },
                    execCtx,
                  )
                ).content,
              ) as YieldWaitAcceptedResult;
              expect(w.yieldAccepted).toBe(true);
              setTimeout(() => workerGate.resolve(), 30);
              return { text: 'Yielded to runner.' };
            }

            // Baseline polling: two 50ms timeouts before worker finishes -> 2 repeat waits on same runId
            setTimeout(() => workerGate.resolve(), 130);
            let waitRes = JSON.parse(
              (await waitTool.execute({ runId, maxWaitMs: 50 }, execCtx)).content,
            ) as TaskWaitResult;
            while (waitRes.status === 'running' && waitRes.timedOut) {
              repeatWaits += 1;
              waitRes = JSON.parse(
                (await waitTool.execute({ runId, maxWaitMs: 50 }, execCtx)).content,
              ) as TaskWaitResult;
            }
            expect(waitRes.status).toBe('completed');
            completed += 1;
            return { text: 'Baseline batch done.' };
          }

          // Turn 2 (auto-resumed by runner after yield settled)
          expect(req.input).toContain(`[Background dispatch settled: ${runId}]`);
          completed += 1;
          return { text: 'Candidate batch done.' };
        });

        const app = createOrcApp({
          dbPath: ':memory:',
          homeDir: dir,
          bridge,
          env: useYield
            ? { ORC_EXP_WAIT_YIELD: '1', ORC_EXP_WAIT_COMPACT_RESULT: '1' }
            : { ORC_EXP_WAIT_YIELD: '0', ORC_EXP_WAIT_COMPACT_RESULT: '0' },
        });
        openApps.push(app);
        seedProvider(app);

        const ws = app.workSessions.createWorkSession({
          title: `Batch ${i}`,
          goal: `Run batch ${i}`,
          cwd: dir,
          useWorktree: false,
        });
        app.sessionTasks.upsertTask('work_session', ws.id, {
          key: 'T1',
          title: `Worker ${i}`,
          objective: `Do work ${i}`,
          roleId: 'explorer',
        });

        const handle = app.workSessionRunner.dispatchTurn({
          sessionRef: ws.id,
          input: `Run batch ${i}`,
          emitHandoff: false,
        });
        const finished = await handle.promise;
        expect(finished.outcome).toBe('completed');
        await app.close();
        openApps.pop();
      }

      return { repeatWaits, completed };
    };

    const baseline = await runScenario(false);
    const candidate = await runScenario(true);

    expect(baseline.completed).toBe(BATCH_COUNT);
    expect(candidate.completed).toBe(BATCH_COUNT);
    expect(baseline.repeatWaits).toBeGreaterThanOrEqual(BATCH_COUNT);
    expect(candidate.repeatWaits).toBe(0);

    const reduction = 1 - candidate.repeatWaits / baseline.repeatWaits;
    expect(reduction).toBeGreaterThanOrEqual(0.8);
  });

  it('enforces single-consume wakeup per (sessionId, runId, turnSeq) and falls back cleanly on waitFor=any, multiple batches, missing runId, or already-completed dispatch', async () => {
    const dir = await makeTempDir('orc-a3-single-consume-fallback-');
    const gateA = createDeferred();
    const gateB = createDeferred();
    const startedA = createDeferred();
    const startedB = createDeferred();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('TASK_A')) {
        startedA.resolve();
        await gateA.promise;
        return { text: '## Summary\nA done.' };
      }
      startedB.resolve();
      await gateB.promise;
      return { text: '## Summary\nB done.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_WAIT_YIELD: '1', ORC_EXP_WAIT_COMPACT_RESULT: '1' },
    });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Single Consume & Fallback',
      goal: 'Verify exact-once wakeup and fallback rules',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A1',
      title: 'A1',
      objective: 'TASK_A',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B1',
      title: 'B1',
      objective: 'TASK_B',
      roleId: 'explorer',
    });

    const tools = getSessionTaskTools(app, ws);
    const sig = new AbortController().signal;
    app.sessionTasks.setActiveRunnerTurn(ws.id, 7);

    const dA = JSON.parse(
      (
        await tools.get('task_dispatch')!.execute(
          { mode: 'single', taskRef: 'A1' },
          { runId: 'd1', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskDispatchResult;
    await startedA.promise;

    // 1. waitFor='any' falls back to normal wait (no yieldAccepted)
    const anyWait = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: dA.runId, waitFor: 'any', yieldToRunner: true, maxWaitMs: 50 },
          { runId: 'w_any', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as CompactTaskWaitResult & { yieldAccepted?: boolean };
    expect(anyWait.yieldAccepted).toBeUndefined();
    expect(anyWait.timedOut).toBe(true);

    // 2. Missing runId falls back to normal wait
    const noRunIdWait = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { yieldToRunner: true, maxWaitMs: 50 },
          { runId: 'w_noid', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as CompactTaskWaitResult & { yieldAccepted?: boolean };
    expect(noRunIdWait.yieldAccepted).toBeUndefined();
    expect(noRunIdWait.timedOut).toBe(true);

    // 3. Single active batch + explicit runId + waitFor='all' -> accepted once, consumed EXACTLY ONCE
    const reg1 = app.sessionTasks.registerYieldWait(ws.id, { runId: dA.runId, waitFor: 'all' });
    expect(reg1.accepted).toBe(true);

    // Repeat registration for same (session, runId, turnSeq) before consume is idempotent
    const regDup = app.sessionTasks.registerYieldWait(ws.id, { runId: dA.runId, waitFor: 'all' });
    expect(regDup.accepted).toBe(true);
    if (regDup.accepted) {
      expect(regDup.alreadyRegistered).toBe(true);
    }

    // Consume with wrong runId fails; consume with matching (session, runId, turnSeq) succeeds ONCE
    expect(app.sessionTasks.consumeYieldWait(ws.id, 7, 'run_wrong')).toBeUndefined();
    const consumed1 = app.sessionTasks.consumeYieldWait(ws.id, 7, dA.runId);
    expect(consumed1?.runId).toBe(dA.runId);
    expect(consumed1?.turnSeq).toBe(7);

    // Second consume returns undefined; re-registering same (session, runId, turnSeq) is rejected
    expect(app.sessionTasks.consumeYieldWait(ws.id, 7, dA.runId)).toBeUndefined();
    const reReg = app.sessionTasks.registerYieldWait(ws.id, { runId: dA.runId, waitFor: 'all' });
    expect(reReg).toEqual({ accepted: false, reason: 'yield_already_consumed' });

    // 4. Multiple active batches reject yield on a fresh turn and fall back cleanly
    app.sessionTasks.setActiveRunnerTurn(ws.id, 8);
    const dB = JSON.parse(
      (
        await tools.get('task_dispatch')!.execute(
          { mode: 'single', taskRef: 'B1' },
          { runId: 'd2', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskDispatchResult;
    await startedB.promise;

    const multiReg = app.sessionTasks.registerYieldWait(ws.id, { runId: dA.runId, waitFor: 'all' });
    expect(multiReg).toEqual({ accepted: false, reason: 'multiple_active_batches' });
    const multiWait = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: dA.runId, yieldToRunner: true, maxWaitMs: 50 },
          { runId: 'w_multi', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as CompactTaskWaitResult & { yieldAccepted?: boolean };
    expect(multiWait.yieldAccepted).toBeUndefined();
    expect(multiWait.timedOut).toBe(true);

    // 5. Already-completed dispatch returns results immediately without yielding
    gateA.resolve();
    gateB.resolve();
    await app.sessionTasks.waitForDispatch(ws.id, { runId: dA.runId, maxWaitMs: 2000 });
    await app.sessionTasks.waitForDispatch(ws.id, { runId: dB.runId, maxWaitMs: 2000 });

    const completedWait = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: dA.runId, yieldToRunner: true, maxWaitMs: 2000 },
          { runId: 'w_done', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as CompactTaskWaitResult & { yieldAccepted?: boolean };
    expect(completedWait.yieldAccepted).toBeUndefined();
    expect(completedWait.status).toBe('completed');
    app.sessionTasks.clearActiveRunnerTurn(ws.id, 8);
  });

  it('re-queries authoritative state when snapshot is missing (NEVER synthesizing fake success) and preserves model-actionable failures and pending proposals', async () => {
    const dir = await makeTempDir('orc-a3-missing-snapshot-');
    const workerGate = createDeferred();
    let orchTurn = 0;
    const orchPrompts: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.agentMode === 'task_worker') {
        // Worker proposes a follow-up task AND then fails attempt #1 (model-actionable!)
        const proposeTool = req.extraTools?.find((t) => t.name === 'task_propose');
        if (proposeTool) {
          await proposeTool.execute(
            {
              title: 'Check missing index migration',
              objective: 'Inspect index migration safety',
              roleId: 'reviewer',
            },
            { runId: 'p1', sessionId: req.sessionId, signal: req.signal! },
          );
        }
        await workerGate.promise;
        throw new Error('Transient DB lock timeout');
      }
      orchTurn += 1;
      orchPrompts.push(req.input);
      if (orchTurn === 1) {
        const dispatchTool = req.extraTools!.find((t) => t.name === 'task_dispatch')!;
        const waitTool = req.extraTools!.find((t) => t.name === 'task_wait')!;
        const execCtx = { runId: 'c1', sessionId: req.sessionId, signal: req.signal! };
        const dRes = JSON.parse(
          (await dispatchTool.execute({ mode: 'next_wave' }, execCtx)).content,
        ) as TaskDispatchResult;
        const wRes = JSON.parse(
          (
            await waitTool.execute(
              { runId: dRes.runId, yieldToRunner: true },
              execCtx,
            )
          ).content,
        ) as YieldWaitAcceptedResult;
        expect(wRes.yieldAccepted).toBe(true);
        // Settle worker BEFORE Turn 1 finishes (result-arrives-before-yield-loop race!)
        workerGate.resolve();
        await new Promise((r) => setTimeout(r, 25));
        return { text: 'Yielding turn 1.' };
      }
      return { text: 'Inspected authoritative recovery state.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_WAIT_YIELD: '1', ORC_EXP_WAIT_COMPACT_RESULT: '1' },
    });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Missing Snapshot Recovery',
      goal: 'Never synthesize fake completed success on missing snapshot',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Failing task',
      objective: 'Run migration check',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Blocked downstream',
      objective: 'Wait for T1',
      dependsOn: ['T1'],
      roleId: 'reviewer',
    });

    // Inject missing snapshot (simulate pruned/unavailable dispatch record)
    vi.spyOn(app.sessionTasks, 'getCompactDispatchSnapshot').mockResolvedValue(undefined);

    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'Execute wave 1',
      emitHandoff: false,
    });
    const finished = await handle.promise;
    expect(finished.outcome).toBe('completed');
    expect(orchTurn).toBe(2);

    // Turn 2 MUST receive authoritative recovery snapshot (NEVER fake status: 'completed')
    const turn2Prompt = orchPrompts[1]!;
    expect(turn2Prompt).toContain('[Background dispatch recovery (snapshot unavailable):');
    expect(turn2Prompt).not.toContain('"status":"completed"');

    const jsonLine = turn2Prompt.split('\n')[1]!;
    const recovered = JSON.parse(jsonLine) as CompactTaskWaitResult;
    expect(recovered.status).toBe('unknown');
    expect(recovered.snapshotMissing).toBe(true);
    expect(recovered.authoritativeFallback).toBe(true);
    expect(recovered.failedKeys).toEqual(['T1']);
    expect(recovered.blockedKeys).toEqual(['T2']);
    expect(recovered.completed[0]?.key).toBe('T1');
    expect(recovered.completed[0]?.status).toBe('failed');
    expect(recovered.completed[0]?.error).toContain('Transient DB lock timeout');
    expect(recovered.completed[0]?.attempts).toBe(1);
    expect(recovered.completed[0]?.remainingRetries).toBe(2);
    expect(recovered.pendingProposals?.some((p) => p.title === 'Check missing index migration')).toBe(
      true,
    );
  });

  it('unblocks cleanly without deadlock or duplicate resume when retry exhaustion auto-pauses session during active yield wait', async () => {
    const dir = await makeTempDir('orc-a3-yield-autopause-');
    const workerGate = createDeferred();
    let orchTurn = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.agentMode === 'task_worker') {
        await workerGate.promise;
        throw new Error('Fatal attempt #3 failure');
      }
      orchTurn += 1;
      const dispatchTool = req.extraTools!.find((t) => t.name === 'task_dispatch')!;
      const waitTool = req.extraTools!.find((t) => t.name === 'task_wait')!;
      const execCtx = { runId: 'c_ap', sessionId: req.sessionId, signal: req.signal! };
      const dRes = JSON.parse(
        (await dispatchTool.execute({ mode: 'single', taskRef: 'T1' }, execCtx)).content,
      ) as TaskDispatchResult;
      const wRes = JSON.parse(
        (
          await waitTool.execute(
            { runId: dRes.runId, yieldToRunner: true },
            execCtx,
          )
        ).content,
      ) as YieldWaitAcceptedResult;
      expect(wRes.yieldAccepted).toBe(true);
      return { text: 'Yielding while final retry runs.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_WAIT_YIELD: '1', ORC_EXP_WAIT_COMPACT_RESULT: '1' },
    });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Yield Auto-Pause Race',
      goal: 'Ensure retry exhaustion auto-pause unblocks yield without deadlock',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Final attempt task',
      objective: 'Fail on attempt 3',
      roleId: 'fixer',
    });
    // Pre-seed attempts = 2 so the next failure hits attempt #3 and triggers pauseSessionOnRetryExhausted
    app.store.updateSessionTask(t1.id, { status: 'pending', attempts: 2 });

    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'Run final attempt',
      emitHandoff: false,
    });

    await waitFor(
      () => app.workSessionRunner.getLiveView(ws.id)?.activeToolName === 'task_wait (yielded)',
    );

    // Release worker so attempt #3 fails -> auto-pauses session -> clears yield -> must unblock immediately!
    workerGate.resolve();
    const finished = await handle.promise;
    expect(finished.session.status).toBe('paused');
    expect(orchTurn).toBe(1); // Must NOT resume Turn 2 after session auto-paused!
    expect(app.sessionTasks.getPendingYieldWait(ws.id)).toBeUndefined();

    // Registering a new yield on a paused session is explicitly rejected
    app.sessionTasks.setActiveRunnerTurn(ws.id, 99);
    const dCheck = app.sessionTasks.registerYieldWait(ws.id, {
      runId: 'run_any',
      waitFor: 'all',
    });
    expect(dCheck).toEqual({ accepted: false, reason: 'session_not_active' });
    app.sessionTasks.clearActiveRunnerTurn(ws.id, 99);
  });

  it('honors rollback off-switches ORC_EXP_WAIT_YIELD=0 and ORC_EXP_WAIT_COMPACT_RESULT=0 cleanly', async () => {
    const flagsOff = resolveEfficiencyFlags({
      env: { ORC_EXP_WAIT_YIELD: '0', ORC_EXP_WAIT_COMPACT_RESULT: '0' },
    });
    expect(flagsOff.waitYield).toBe(false);
    expect(flagsOff.waitCompactResult).toBe(false);

    const dir = await makeTempDir('orc-a3-rollback-');
    const gate = createDeferred();
    const started = createDeferred();
    const bridge = new FakeBridge(async () => {
      started.resolve();
      await gate.promise;
      return { text: '## Summary\nVerbose wait restored.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_WAIT_YIELD: '0', ORC_EXP_WAIT_COMPACT_RESULT: '0' },
    });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A3 Rollback',
      goal: 'Restore legacy wait behavior',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task 1',
      objective: 'Run T1',
      roleId: 'explorer',
    });

    app.sessionTasks.setActiveRunnerTurn(ws.id, 1);
    const tools = getSessionTaskTools(app, ws);
    const sig = new AbortController().signal;
    const dRes = JSON.parse(
      (
        await tools.get('task_dispatch')!.execute(
          { mode: 'next_wave' },
          { runId: 'd1', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskDispatchResult;
    await started.promise;

    const wTimeout = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: dRes.runId, maxWaitMs: 50, yieldToRunner: true },
          { runId: 'w1', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult & { yieldAccepted?: boolean };
    expect(wTimeout.yieldAccepted).toBeUndefined();
    expect(wTimeout.timedOut).toBe(true);

    gate.resolve();
    const wDone = JSON.parse(
      (
        await tools.get('task_wait')!.execute(
          { runId: dRes.runId, maxWaitMs: 2000 },
          { runId: 'w2', sessionId: ws.transcriptSessionId, signal: sig },
        )
      ).content,
    ) as TaskWaitResult;
    expect(wDone.status).toBe('completed');
    expect(wDone.waveResult?.executed[0]?.summary).toBe('Verbose wait restored.');
    app.sessionTasks.clearActiveRunnerTurn(ws.id, 1);
  });
});

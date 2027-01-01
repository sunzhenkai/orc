import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { MAX_TASK_ATTEMPTS, MAX_TASK_RETRIES } from '../src/app/session-task-service.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'configured-primary',
    name: 'Configured Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    defaultModel: 'primary-v1',
    models: ['primary-v1', 'primary-v2'],
    apiKey: 'test-key-primary',
  });
  app.agents.addProvider({
    id: 'senv-kimi',
    name: 'senv:kimi',
    kind: 'openai-compatible',
    baseUrl: 'https://kimi.example.com/v1',
    defaultModel: 'kimi-for-coding',
    models: ['kimi-for-coding'],
    apiKey: 'test-key-kimi',
  });
  app.agents.useProvider('configured-primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'configured-primary',
    model: 'primary-v1',
  });
  app.roles.setRoleBinding('reviewer', {
    harnessKind: 'native',
    providerId: 'configured-primary',
    model: 'primary-v2',
  });
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Slice 125: Strict role model binding, 2-retry cap, auto-pause with reason, and resume recovery', () => {
  it('blocks unauthorized provider/model overrides across agent MCP tools while keeping role assignment and Main config intact', async () => {
    const dir = await makeTempDir('orc-s125-strict-role-');
    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge(), handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Strict Role Guard',
      goal: 'Ensure agent cannot probe unconfigured providers',
      preset: 'fix',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Implement fix',
      objective: 'Fix bug strictly with fixer role',
      roleId: 'fixer',
    });

    const executedLiveCommands: string[] = [];
    const wsBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'default',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
      processControl: {
        getState: () => ({
          activeView: 'work_session',
          domain: { id: ws.domainId, slug: 'default', name: 'Personal', cwd: dir },
          sessionId: ws.transcriptSessionId,
          permissionMode: 'auto',
          reasoningEffort: 'medium',
          outputMode: 'standard',
          activeAgentLabel: 'native:configured-primary@primary-v1',
          defaultSessionStyle: 'sage',
          workSessionsCount: 1,
          pendingHandoffsCount: 0,
        }),
        executeCommand: async (command: string) => {
          executedLiveCommands.push(command);
          return { ok: true, output: `ran ${command}` };
        },
      },
    });
    const wsTools = new Map(wsBundle.tools.map((t) => [t.name, t]));
    const execCtx = { runId: 'r_guard', sessionId: ws.transcriptSessionId, signal: new AbortController().signal };

    // 1. task_assign_worker rejects arbitrary provider/model specs
    const rawAssign = await wsTools.get('task_assign_worker')!.execute(
      { taskRef: 'T1', spec: 'native:senv-kimi@kimi-for-coding' },
      execCtx,
    );
    expect(rawAssign.isError).toBe(true);
    expect(rawAssign.content).toContain('prohibited');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')?.binding).toBeUndefined();

    // 2. task_assign_worker accepts specialist @role and clears any prior explicit binding
    app.sessionTasks.assignTaskWorker(ws.id, 'T1', {
      harnessKind: 'native',
      providerId: 'senv-kimi',
      model: 'kimi-for-coding',
    });
    const roleAssign = await wsTools.get('task_assign_worker')!.execute(
      { taskRef: 'T1', spec: '@fixer' },
      execCtx,
    );
    expect(roleAssign.isError).toBe(false);
    const updatedT1 = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(updatedT1.roleId).toBe('fixer');
    expect(updatedT1.binding).toBeUndefined();

    // 3. task_retry rejects arbitrary provider/model spec
    const rawRetry = await wsTools.get('task_retry')!.execute(
      { taskRef: 'T1', spec: 'native:senv-kimi@kimi-for-coding' },
      execCtx,
    );
    expect(rawRetry.isError).toBe(true);
    expect(rawRetry.content).toContain('prohibited');

    // 4. orch_run_review rejects arbitrary provider/model agentSpec
    const rawReview = await wsTools.get('orch_run_review')!.execute(
      { agentSpec: 'native:senv-kimi@kimi-for-coding', mode: 'uncommitted' },
      execCtx,
    );
    expect(rawReview.isError).toBe(true);
    expect(rawReview.content).toContain('prohibited');

    // 5. orc_update_config inside work_session blocks mutating role/provider/harness/preset bindings
    const wsRoleMut = await wsTools.get('orc_update_config')!.execute(
      { role: { action: 'set', roleId: 'fixer', spec: 'native:senv-kimi@kimi-for-coding' } },
      execCtx,
    );
    expect(wsRoleMut.isError).toBe(true);
    expect(wsRoleMut.content).toContain('WorkSession agents cannot modify');

    const wsProvMut = await wsTools.get('orc_update_config')!.execute(
      { activeProviderId: 'senv-kimi', defaultHarness: 'native' },
      execCtx,
    );
    expect(wsProvMut.isError).toBe(true);

    // 6. orc_exec_command inside work_session blocks $role set / $provider / $agent mutations, allows readonly $role list
    const wsCmdMut = await wsTools.get('orc_exec_command')!.execute(
      { command: '$role set fixer native:senv-kimi@kimi-for-coding' },
      execCtx,
    );
    expect(wsCmdMut.isError).toBe(true);
    expect(executedLiveCommands).toEqual([]);

    const wsCmdReadonly = await wsTools.get('orc_exec_command')!.execute(
      { command: '$role list' },
      execCtx,
    );
    expect(wsCmdReadonly.isError).toBe(false);
    expect(executedLiveCommands).toEqual(['$role list']);

    // 7. Main ($orc) mode can still legitimately configure roles when user requests it
    const mainBundle = app.plugins.resolve({
      mode: 'main',
      domainId: ws.domainId,
      domainSlug: 'default',
      sessionId: 'ses_main_125',
      cwd: dir,
      permissionMode: 'auto',
    });
    const mainUpdate = mainBundle.tools.find((t) => t.name === 'orc_update_config')!;
    const mainRoleSet = await mainUpdate.execute(
      { role: { action: 'set', roleId: 'fixer', spec: 'native:configured-primary@primary-v2' } },
      { runId: 'r_main', sessionId: 'ses_main_125', signal: new AbortController().signal },
    );
    expect(mainRoleSet.isError).toBe(false);
    expect(app.roles.getRoleBinding('fixer', app.domains.getActive())?.model).toBe('primary-v2');
  });

  it('caps agent task retries at 2 (3 attempts), auto-pauses with detailed checkpoint, blocks bypasses, and resumes cleanly after user fix', async () => {
    const dir = await makeTempDir('orc-s125-wave-retry-pause-');
    let failPrimaryV1 = true;
    const seenModels: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('Task Execution Brief:')) {
        seenModels.push(`${req.binding.harnessKind}:${req.binding.providerId}@${req.binding.model}`);
      }
      if (req.binding.model === 'primary-v1' && failPrimaryV1) {
        throw new Error('Quota exhausted for primary-v1');
      }
      return {
        text: '## Summary\nFixed cleanly after model recovery.\n\n## Artifacts\n- src/fix.ts',
      };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Retry Budget & Pause',
      goal: 'Stop after 2 retries and pause cleanly',
      preset: 'fix',
      cwd: dir,
      useWorktree: false,
    });
    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'default',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const execCtx = { runId: 'r_wave', sessionId: ws.transcriptSessionId, signal: new AbortController().signal };

    await byName.get('task_set_tree')!.execute(
      {
        tasks: [
          { key: 'T1', title: 'Apply bug fix', objective: 'Edit src/fix.ts', roleId: 'fixer' },
          { key: 'T2', title: 'Verify fix', objective: 'Review diff', dependsOn: ['T1'], roleId: 'reviewer' },
        ],
      },
      execCtx,
    );

    // Attempt #1 via task_run -> fails with 2 retries remaining, session remains active
    const w1Raw = await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(w1Raw.isError).toBe(true);
    const w1 = JSON.parse(w1Raw.content) as {
      executed: Array<{ attempts: number; maxAttempts: number; remainingRetries: number }>;
      sessionPaused?: boolean;
    };
    expect(w1.executed[0]?.attempts).toBe(1);
    expect(w1.executed[0]?.maxAttempts).toBe(MAX_TASK_ATTEMPTS);
    expect(w1.executed[0]?.remainingRetries).toBe(MAX_TASK_RETRIES);
    expect(w1.sessionPaused).toBeUndefined();
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

    // Attempt #2 (Retry #1) via task_retry -> fails with 1 retry remaining
    const r1Raw = await byName.get('task_retry')!.execute({ taskRef: 'T1' }, execCtx);
    expect(r1Raw.isError).toBe(true);
    const r1 = JSON.parse(r1Raw.content) as {
      attempts: number;
      remainingRetries: number;
      sessionPaused: boolean;
    };
    expect(r1.attempts).toBe(2);
    expect(r1.remainingRetries).toBe(1);
    expect(r1.sessionPaused).toBe(false);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

    // Attempt #3 (Retry #2 — final) via task_retry -> exhausts retries and AUTO-PAUSES WorkSession
    const r2Raw = await byName.get('task_retry')!.execute({ taskRef: 'T1' }, execCtx);
    expect(r2Raw.isError).toBe(true);
    const r2 = JSON.parse(r2Raw.content) as {
      attempts: number;
      remainingRetries: number;
      retryBudgetExhausted: boolean;
      sessionPaused: boolean;
      pauseReason: string;
    };
    expect(r2.attempts).toBe(3);
    expect(r2.remainingRetries).toBe(0);
    expect(r2.retryBudgetExhausted).toBe(true);
    expect(r2.sessionPaused).toBe(true);
    expect(r2.pauseReason).toContain('T1');
    expect(r2.pauseReason).toContain('@fixer');
    expect(r2.pauseReason).toContain('primary-v1');
    expect(r2.pauseReason).toContain('Quota exhausted for primary-v1');
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('paused');

    // Checkpoint records pause stage, blocker reason, and $resume nextAction
    const cp = app.checkpoints.getLatest(ws.id)!;
    expect(cp.stage).toBe('paused');
    expect(cp.blockers[0]).toContain('Quota exhausted for primary-v1');
    expect(cp.nextAction).toContain('$resume');

    // All agent bypass attempts are mechanically blocked without calling any model
    const callsBeforeBypasses = seenModels.length;
    expect(callsBeforeBypasses).toBe(3);
    expect(seenModels.every((m) => m === 'native:configured-primary@primary-v1')).toBe(true);

    const blockedRetry = await byName.get('task_retry')!.execute({ taskRef: 'T1' }, execCtx);
    expect(blockedRetry.isError).toBe(true);
    expect(JSON.parse(blockedRetry.content).sessionPaused).toBe(true);

    const blockedRun = await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(blockedRun.isError).toBe(true);
    expect(JSON.parse(blockedRun.content).sessionPaused).toBe(true);

    const blockedUpsert = await byName.get('task_upsert')!.execute(
      { key: 'T1', status: 'pending' },
      execCtx,
    );
    expect(blockedUpsert.isError).toBe(true);

    const blockedRemove = await byName.get('task_remove')!.execute({ taskRef: 'T1' }, execCtx);
    expect(blockedRemove.isError).toBe(true);

    const blockedRemediation = await byName.get('task_insert')!.execute(
      {
        key: 'T1B',
        title: 'Workaround task',
        taskKind: 'remediation',
        replacesFailedTaskKeys: ['T1'],
        roleId: 'fixer',
      },
      execCtx,
    );
    expect(blockedRemediation.isError).toBe(true);
    expect(seenModels.length).toBe(callsBeforeBypasses);

    // User fixes the issue (reconfigures @fixer to primary-v2) and resumes via dispatchResume
    app.roles.setRoleBinding('fixer', {
      harnessKind: 'native',
      providerId: 'configured-primary',
      model: 'primary-v2',
    });
    const resumed = app.workSessionRunner.dispatchResume({ sessionRef: ws.code });
    const finished = await resumed.handle.promise;

    expect(finished.outcome).toBe('completed');
    expect(finished.session.status).toBe('done');
    const tasksAfter = app.sessionTasks.listTasks(ws.id);
    expect(tasksAfter.every((t) => t.status === 'done')).toBe(true);
    // Resumed T1 used the newly configured @fixer model (primary-v2), never senv-kimi
    expect(seenModels.slice(3)).toEqual([
      'native:configured-primary@primary-v2',
      'native:configured-primary@primary-v2',
    ]);
  });

  it('prevents infinite remediation chains (T5A2->T5A2B->T5A2C) by carrying attempts across replacements', async () => {
    const dir = await makeTempDir('orc-s125-remediation-cap-');
    let calls = 0;
    const bridge = new FakeBridge(async () => {
      calls += 1;
      throw new Error('Persistent environment failure');
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Remediation Cap',
      goal: 'Ensure remediation cannot reset retry count',
      cwd: dir,
      useWorktree: false,
    });
    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'default',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const execCtx = { runId: 'r_rem', sessionId: ws.transcriptSessionId, signal: new AbortController().signal };

    await byName.get('task_set_tree')!.execute(
      { tasks: [{ key: 'T1', title: 'Step 1', objective: 'Run step 1', roleId: 'fixer' }] },
      execCtx,
    );

    // Attempt 1: T1 fails (attempts=1)
    await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')?.attempts).toBe(1);

    // Attempt 2: Orchestrator replaces T1 with T1B (inherits attempts=1 -> runs as attempt 2)
    const ins1 = await byName.get('task_insert')!.execute(
      { key: 'T1B', title: 'Remediation 1', taskKind: 'remediation', replacesFailedTaskKeys: ['T1'], roleId: 'fixer' },
      execCtx,
    );
    expect(ins1.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1B')?.attempts).toBe(1);
    await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1B')?.attempts).toBe(2);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

    // Attempt 3: Orchestrator replaces T1B with T1C (inherits attempts=2 -> runs as attempt 3 -> AUTO-PAUSES)
    const ins2 = await byName.get('task_insert')!.execute(
      { key: 'T1C', title: 'Remediation 2', taskKind: 'remediation', replacesFailedTaskKeys: ['T1B'], roleId: 'fixer' },
      execCtx,
    );
    expect(ins2.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1C')?.attempts).toBe(2);
    const w3Raw = await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(w3Raw.isError).toBe(true);
    const w3 = JSON.parse(w3Raw.content) as { sessionPaused?: boolean; pauseReason?: string };
    expect(w3.sessionPaused).toBe(true);
    expect(w3.pauseReason).toContain('T1C');
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('paused');
    expect(calls).toBe(3);

    // Attempt 4 via T1D remediation is blocked immediately
    const ins3 = await byName.get('task_insert')!.execute(
      { key: 'T1D', title: 'Remediation 3', taskKind: 'remediation', replacesFailedTaskKeys: ['T1C'], roleId: 'fixer' },
      execCtx,
    );
    expect(ins3.isError).toBe(true);
    expect(calls).toBe(3);
  });

  it('auto-retries twice in dispatchRunTasks, emits paused handoff with retry action, and preserves completed tasks on resume', async () => {
    const dir = await makeTempDir('orc-s125-dag-pause-handoff-');
    let failT2 = true;
    let t1Calls = 0;
    let t2Calls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('· T1 —')) {
        t1Calls += 1;
        return { text: '## Summary\nT1 done.\n\n## Artifacts\n- a.ts' };
      }
      if (req.input.includes('· T2 —')) {
        t2Calls += 1;
        if (failT2) throw new Error('Upstream 429 rate limited');
        return { text: '## Summary\nT2 recovered.\n\n## Artifacts\n- b.ts' };
      }
      return { text: '## Summary\nDone.' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'DAG Auto Pause Handoff',
      goal: 'Pause after 2 retries and notify user via handoff',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.replaceExecutableTasks(ws.id, [
      { key: 'T1', title: 'Prepare', objective: 'Step 1', roleId: 'fixer' },
      { key: 'T2', title: 'Execute', objective: 'Step 2', dependsOn: ['T1'], roleId: 'fixer' },
    ]);

    const firstHandle = app.workSessionRunner.dispatchRunTasks({ sessionRef: ws.id });
    const firstFinished = await firstHandle.promise;

    expect(t1Calls).toBe(1);
    expect(t2Calls).toBe(3); // 1 initial + 2 retries
    expect(firstFinished.session.status).toBe('paused');
    expect(firstFinished.handoff).toBeDefined();
    expect(firstFinished.handoff!.workSessionStatus).toBe('paused');
    expect(firstFinished.handoff!.headline).toContain('任务已暂停');
    expect(firstFinished.handoff!.summaryMarkdown).toContain('Upstream 429 rate limited');
    expect(firstFinished.handoff!.quickActions.some((a) => a.kind === 'resume')).toBe(true);

    // User fixes rate limit and resumes -> T1 is skipped (already done), T2 gets fresh attempts and succeeds
    failT2 = false;
    const resumed = app.workSessionRunner.dispatchResume({ sessionRef: ws.id });
    const secondFinished = await resumed.handle.promise;

    expect(secondFinished.session.status).toBe('done');
    expect(t1Calls).toBe(1); // Never re-ran completed T1
    expect(t2Calls).toBe(4); // 3 prior + 1 fresh resumed run
  });

  it('resets exhausted task retries when user replies directly inside a paused session (dispatchTurn) and blocks task_replan/remove bypasses', async () => {
    const dir = await makeTempDir('orc-s125-turn-resume-and-replan-');
    let failWorker = true;
    let workerCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('Task Execution Brief:')) {
        workerCalls += 1;
        if (failWorker) throw new Error('401 invalid token for configured model');
        return { text: '## Summary\nSucceeded after user refreshed token.\n\n## Artifacts\n- src/ok.ts' };
      }
      // Layer 2 WorkSession turn after user replies "token fixed, continue"
      const runTool = req.extraTools?.find((t) => t.name === 'task_run');
      if (runTool) {
        const res = await runTool.execute(
          { mode: 'next_wave' },
          { runId: 'r_l2', sessionId: req.sessionId, signal: new AbortController().signal },
        );
        return { text: `Resumed wave result: ${res.content}` };
      }
      return { text: 'Resumed session turn.' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Turn Resume & Replan Guard',
      goal: 'Ensure replan cannot bypass 2-retry limit and user turn resumes cleanly',
      cwd: dir,
      useWorktree: false,
    });
    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'default',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const execCtx = { runId: 'r_replan', sessionId: ws.transcriptSessionId, signal: new AbortController().signal };

    await byName.get('task_set_tree')!.execute(
      { tasks: [{ key: 'T1', title: 'Step A', objective: 'Do A', roleId: 'fixer' }] },
      execCtx,
    );

    // Attempt 1 fails (attempts=1)
    await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    // Orchestrator tries task_replan to discard T1 and create fresh T1_NEW -> inherits attempts=1
    const replan1 = await byName.get('task_replan')!.execute(
      { tasks: [{ key: 'T1_NEW', title: 'Step A v2', objective: 'Do A v2', roleId: 'fixer' }] },
      execCtx,
    );
    expect(replan1.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1_NEW')?.attempts).toBe(1);

    // Attempt 2 fails (attempts=2)
    await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1_NEW')?.attempts).toBe(2);

    // Orchestrator tries task_remove + task_upsert new T1_SNEAKY -> consecutive failure streak still catches attempt #3!
    const rmRes = await byName.get('task_remove')!.execute({ taskRef: 'T1_NEW' }, execCtx);
    expect(rmRes.isError).toBe(false);
    await byName.get('task_upsert')!.execute(
      { key: 'T1_SNEAKY', title: 'Step A sneaky', objective: 'Do A sneaky', roleId: 'fixer' },
      execCtx,
    );
    const w3Raw = await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(w3Raw.isError).toBe(true);
    expect(JSON.parse(w3Raw.content).sessionPaused).toBe(true);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('paused');
    expect(workerCalls).toBe(3);

    // User fixes token and replies directly in the paused WorkSession -> dispatchTurn resets exhausted tasks and continues
    failWorker = false;
    const turnHandle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'Token 已刷新，继续执行',
      permissionMode: 'auto',
    });
    const turnFinished = await turnHandle.promise;
    expect(turnFinished.outcome).toBe('completed');
    expect(workerCalls).toBe(4);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1_SNEAKY')?.status).toBe('done');
  });
});

import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { VerificationGateError } from '../src/app/work-session-service.js';
import type { WorkSession } from '../src/domain/types.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s199-q2',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('reviewer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v2',
  });
}

function getWorkSessionTools(
  app: OrcApp,
  ws: WorkSession,
  mode: 'work_session' | 'main' = 'work_session',
): Map<string, RegisteredPluginTool> {
  const domain = app.domains.getActive();
  const ctx: AgentPluginContext = {
    mode,
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
  };
  return new Map(createWorkSessionsPlugin(app).createTools(ctx).map((t) => [t.name, t]));
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-199 Phase 5 Q2 (G2): unified verification & completion gate across all entrypoints', () => {
  it('blocks ALL entrypoints (advanceWorkflowStep, markRemainingWorkflowStepsDone, completeWorkSession, transitionWorkSession, plugin tools incl. agent force=true, completeSessionFromMain) when waiting_approval or unlabelled tasks exist', async () => {
    const dir = await makeTempDir('orc-s199-q2-all-entries-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q2 Unified Gate All Entrypoints',
      goal: 'Ensure zero bypasses across all verify and completion entrypoints',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    // Non-verify steps can advance normally
    const r1 = app.workSessions.advanceWorkflowStep(ws.id, { stepId: 'reproduce', status: 'done', summary: 'repro' });
    expect(r1.updatedStep.status).toBe('done');
    app.workSessions.advanceWorkflowStep(ws.id, { stepId: 'diagnose', status: 'done', summary: 'diag' });
    app.workSessions.advanceWorkflowStep(ws.id, { stepId: 'fix', status: 'done', summary: 'fixed' });

    // 1) Task in waiting_approval
    const tWait = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q2-WAIT',
      title: 'Awaiting approval action',
      objective: 'Run remote verification',
      stepId: 'verify',
      roleId: 'helper',
    });
    app.store.updateSessionTask(tWait.id, { status: 'waiting_approval' });

    // 2) Active task WITHOUT stepId — MUST NOT be ignored!
    const tNoStep = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q2-NO-STEP',
      title: 'Unlabelled active task',
      objective: 'Finish unlabelled work',
      roleId: 'fixer',
    });
    expect(tNoStep.stepId).toBeUndefined();

    // Entry 1: WorkSessionService.advanceWorkflowStep('verify', 'done')
    let caughtErr: unknown;
    try {
      app.workSessions.advanceWorkflowStep(ws.id, {
        stepId: 'verify',
        status: 'done',
        summary: 'non-empty summary must not bypass',
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(VerificationGateError);
    expect((caughtErr as VerificationGateError).blockingKeys).toContain('Q2-WAIT');
    expect((caughtErr as VerificationGateError).blockingKeys).toContain('Q2-NO-STEP');
    expect(app.workSessions.getWorkSession(ws.id).workflowSteps?.find((s) => s.id === 'verify')?.status).not.toBe('done');

    // Skipping required verify step must also be blocked
    expect(() =>
      app.workSessions.advanceWorkflowStep(ws.id, {
        stepId: 'verify',
        status: 'skipped',
        summary: 'skip verify',
      }),
    ).toThrow(VerificationGateError);

    // Entry 2: WorkSessionService.markRemainingWorkflowStepsDone
    expect(() => app.workSessions.markRemainingWorkflowStepsDone(ws.id, 'forced summary')).toThrow(
      VerificationGateError,
    );

    // Entry 3: WorkSessionService.completeWorkSession
    expect(() =>
      app.workSessions.completeWorkSession(ws.id, { verificationSummary: 'claimed done' }),
    ).toThrow(VerificationGateError);

    // Entry 4: WorkSessionService.transitionWorkSession(..., 'done')
    expect(() =>
      app.workSessions.transitionWorkSession(ws.id, 'done', { verificationSummary: 'bypass via transition' }),
    ).toThrow(VerificationGateError);

    // Entry 5: SessionHandoffService.completeSessionFromMain (default without explicit allowIncompleteClosure)
    expect(() =>
      app.handoffs.completeSessionFromMain(ws.id, { verificationSummary: 'main handoff complete' }),
    ).toThrow(VerificationGateError);

    // Dismissing notification MUST NOT auto-complete session
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'waiting',
      replyText: 'Waiting for approval',
      durationMs: 100,
    });
    expect(handoff).toBeDefined();
    app.handoffs.dismissForSession(ws.id, { kind: 'dismiss', label: '关闭通知' });
    expect(app.workSessions.getWorkSession(ws.id).status).not.toBe('done');

    // Entry 6: work-sessions-plugin `session_advance_step` & `session_complete` (even with agent force=true!)
    const tools = getWorkSessionTools(app, ws, 'work_session');
    const toolCtx = { runId: 'q2_tool_call', sessionId: ws.transcriptSessionId, signal: new AbortController().signal };

    const advRes = JSON.parse(
      (await tools.get('session_advance_step')!.execute({ stepId: 'verify', status: 'done', summary: 'try bypass' }, toolCtx)).content,
    ) as Record<string, unknown>;
    expect(advRes['ok']).toBe(false);
    expect(advRes['gated']).toBe(true);
    expect(advRes['blockingKeys']).toEqual(expect.arrayContaining(['Q2-WAIT', 'Q2-NO-STEP']));
    expect(typeof advRes['nextAction']).toBe('string');

    const compRes = JSON.parse(
      (await tools.get('session_complete')!.execute({ verificationSummary: 'try bypass', force: true }, toolCtx)).content,
    ) as Record<string, unknown>;
    expect(compRes['ok']).toBe(false);
    expect(compRes['gated']).toBe(true);
    expect(compRes['blockingKeys']).toEqual(expect.arrayContaining(['Q2-WAIT', 'Q2-NO-STEP']));
    expect(app.workSessions.getWorkSession(ws.id).status).not.toBe('done');
  });

  it('blocks on unresolved reviewer FAIL findings, pending proposals, and running worker runs; unlocks cleanly after remediation & passing re-review', async () => {
    const dir = await makeTempDir('orc-s199-q2-review-remediate-');
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· REV-1 —')) {
        return {
          text: [
            'Verdict: FAIL',
            '',
            '## Summary',
            'FAIL: 1 blocking P1 finding.',
            '```orc-review-result',
            '{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"Missing verification receipt check before completion."}],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (req.input.includes('· REV-2 —')) {
        return {
          text: [
            '## Summary',
            'PASS: All blocking P1 findings fixed and verified.',
            '```orc-review-result',
            '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return { text: '## Summary\nRemediation applied and tested.\n\n## Artifacts\n- 无', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q2 Review Findings Gate',
      goal: 'Block completion until reviewer FAIL & remediation proposal are resolved',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    const rev1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Initial independent review',
      objective: 'Review candidate patch',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, rev1.id);

    // Reviewer files a remediation proposal
    const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Fix verification receipt check',
      objective: 'Add receipt check before completion',
      proposedByTaskRef: rev1.id,
      roleId: 'fixer',
    });

    // Rejecting reviewer remediation proposal without a concrete note MUST throw
    expect(() =>
      app.sessionTasks.adoptTaskProposal(ws.id, prop.id, { action: 'reject' }),
    ).toThrow(/requires a non-empty note/);

    // Gate blocks on BOTH pending proposal AND unresolved reviewer FAIL
    let err1: VerificationGateError | undefined;
    try {
      app.workSessions.completeWorkSession(ws.id, { verificationSummary: 'attempt premature complete' });
    } catch (e) {
      err1 = e as VerificationGateError;
    }
    expect(err1).toBeInstanceOf(VerificationGateError);
    expect(err1!.blockingKeys).toContain('REV-1');
    expect(err1!.blockingKeys).toContain(prop.id);

    // Adopt proposal -> run remediation -> STILL blocked until follow-up passing review!
    const adopted = app.sessionTasks.adoptTaskProposal(ws.id, prop.id, { action: 'adopt', key: 'FIX-REM' });
    await app.sessionTasks.runTask(ws.id, adopted.task.id);
    expect(() =>
      app.workSessions.completeWorkSession(ws.id, { verificationSummary: 'fixed without re-review' }),
    ).toThrow(VerificationGateError);

    // Run follow-up reviewer returning PASS -> clears blocking findings
    const rev2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-2',
      title: 'Follow-up re-review',
      objective: 'Re-review remediation patch',
      dependsOn: ['FIX-REM'],
      roleId: 'reviewer',
    });
    const rev2Ran = await app.sessionTasks.runTask(ws.id, rev2.id);

    // Active running worker run in SQLite still blocks completion
    const activeRun = app.store.createRun({
      sessionId: rev2Ran.task.workerSessionId!,
      workSessionId: ws.id,
      sessionTaskId: rev2.id,
      harnessKind: 'native',
      agentRef: 'native:primary',
    });
    expect(() =>
      app.workSessions.completeWorkSession(ws.id, { verificationSummary: 'while run active' }),
    ).toThrow(/still running|active_worker_run|Verification gate blocked/);
    app.store.finishRun(activeRun.id, { status: 'completed' });

    // Now verify step & session completion succeed cleanly!
    const advanced = app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'REV-2 passed with 0 blocking findings',
      evidence: 'REV-2 PASS',
    });
    expect(advanced.updatedStep.status).toBe('done');
    expect(advanced.updatedStep.verifiedScopeFingerprint).toBeTruthy();

    const completed = app.workSessions.completeWorkSession(ws.id, {
      verificationSummary: 'Verified after REV-2 PASS',
    });
    expect(completed.status).toBe('done');
  });

  it('invalidates prior verification evidence when post-verify implementation/retry/git commit occurs, and rejects TOCTOU snapshot drift', async () => {
    const repoDir = await makeTempDir('orc-s199-q2-stale-git-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    await fsp.writeFile(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'commit A'], { cwd: repoDir, stdio: 'ignore' });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: repoDir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q2 Stale Verification & TOCTOU Test',
      goal: 'Invalidate verification evidence on post-verify implementation or git HEAD change',
      cwd: repoDir,
      preset: 'fix',
      useWorktree: false,
    });

    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-1',
      title: 'Initial implementation',
      objective: 'Implement feature v1',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t1.id, { status: 'done', summary: 'v1 done', attempts: 1 });

    // Initial verify passes at commit A and records receipt
    const firstVerify = app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified IMPL-1 on commit A',
      evidence: 'vitest 10/10 passed',
    });
    const receiptV1 = firstVerify.updatedStep.verifiedScopeFingerprint!;
    expect(receiptV1).toBeTruthy();
    expect(firstVerify.updatedStep.verifiedGitHeadSha).toMatch(/^[0-9a-f]{40}$/u);

    // 1) Post-verify new implementation task added & finished -> old verify evidence becomes STALE!
    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-2',
      title: 'Late post-verify patch',
      objective: 'Additional change after initial verify',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t2.id, { status: 'done', summary: 'v2 done', attempts: 1 });

    let staleErr: VerificationGateError | undefined;
    try {
      app.workSessions.completeWorkSession(ws.id, { verificationSummary: 'using stale verify' });
    } catch (e) {
      staleErr = e as VerificationGateError;
    }
    expect(staleErr).toBeInstanceOf(VerificationGateError);
    expect(staleErr!.blockingKeys).toContain('IMPL-2');
    expect(staleErr!.message).toContain('stale');

    // 2) New Git commit B created after verify -> ALSO detected as stale!
    await fsp.writeFile(path.join(repoDir, 'a.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'commit B'], { cwd: repoDir, stdio: 'ignore' });

    let gitDriftErr: VerificationGateError | undefined;
    try {
      app.workSessions.completeWorkSession(ws.id, { verificationSummary: 'using commit A verify' });
    } catch (e) {
      gitDriftErr = e as VerificationGateError;
    }
    expect(gitDriftErr).toBeInstanceOf(VerificationGateError);
    expect(gitDriftErr!.blockingKeys).toContain('git_head_changed');

    // 3) Re-verify on commit B with IMPL-1 + IMPL-2 -> refreshes receipt
    const secondVerify = app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Re-verified IMPL-2 on commit B',
      evidence: 'vitest 12/12 passed on commit B',
    });
    expect(secondVerify.updatedStep.verifiedScopeFingerprint).not.toBe(receiptV1);

    // 4) TOCTOU check: passing stale expectedSnapshotFingerprint (receiptV1) MUST be rejected!
    expect(() =>
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'stale fingerprint write',
        expectedSnapshotFingerprint: receiptV1,
      }),
    ).toThrow(VerificationGateError);

    // Passing fresh expectedSnapshotFingerprint succeeds!
    const done = app.workSessions.completeWorkSession(ws.id, {
      verificationSummary: 'Verified on commit B',
      expectedSnapshotFingerprint: secondVerify.updatedStep.verifiedScopeFingerprint!,
    });
    expect(done.status).toBe('done');
  });

  it('allows simple read-only zero-task Q&A, explicitly superseded historical failures, direct-path gating, and explicit user early closure with honest unverified record', async () => {
    const dir = await makeTempDir('orc-s199-q2-positive-and-user-close-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    // 1) Simple read-only Q&A with 0 tasks completes unimpeded
    const simpleWs = app.workSessions.createWorkSession({
      title: 'Simple Q&A',
      goal: 'Explain how verification gate works',
      cwd: dir,
      preset: 'ship',
      complexity: 'simple',
      useWorktree: false,
    });
    const simpleDone = app.workSessions.completeWorkSession(simpleWs.id, {
      verificationSummary: 'Answered directly with read-only inspection.',
      actor: 'agent',
    });
    expect(simpleDone.status).toBe('done');

    // 2) Explicitly superseded old failed task preserves history and does NOT permanently block new verification
    const supersededWs = app.workSessions.createWorkSession({
      title: 'Superseded History Session',
      goal: 'Old failed task replaced by clean remediation task',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });
    const oldFail = app.sessionTasks.upsertTask('work_session', supersededWs.id, {
      key: 'OLD-FAIL',
      title: 'Initial failed attempt',
      objective: 'Old approach',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(oldFail.id, {
      status: 'failed',
      error: 'Superseded approach',
      note: 'superseded_by:NEW-FIX',
    });
    const newFix = app.sessionTasks.upsertTask('work_session', supersededWs.id, {
      key: 'NEW-FIX',
      title: 'Clean replacement fix',
      objective: 'New approach',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(newFix.id, { status: 'done', summary: 'All tests passed' });

    const verifiedSuperseded = app.workSessions.advanceWorkflowStep(supersededWs.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified NEW-FIX cleanly',
      evidence: 'vitest passed',
    });
    expect(verifiedSuperseded.updatedStep.status).toBe('done');
    expect(app.workSessions.completeWorkSession(supersededWs.id, { verificationSummary: 'Done' }).status).toBe('done');
    // Historical failed task preserved intact
    expect(app.store.getSessionTaskById(oldFail.id)?.status).toBe('failed');

    // 3) Explicit user termination of incomplete work records honest unverified conclusion
    const earlyWs = app.workSessions.createWorkSession({
      title: 'User Early Termination',
      goal: 'Allow user to explicitly close incomplete session with honest record',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });
    const pendingTask = app.sessionTasks.upsertTask('work_session', earlyWs.id, {
      key: 'UNFINISHED-1',
      title: 'Unfinished task',
      objective: 'Not run yet',
      roleId: 'fixer',
    });
    expect(pendingTask.status).toBe('pending');

    // Agent cannot bypass with allowIncompleteClosure
    expect(() =>
      app.workSessions.completeWorkSession(earlyWs.id, {
        verificationSummary: 'agent trying early close',
        actor: 'agent',
        allowIncompleteClosure: true,
      }),
    ).toThrow(VerificationGateError);

    // Explicit user early closure succeeds AND preserves real unverified blockers in verificationSummary
    const userClosed = app.handoffs.completeSessionFromMain(earlyWs.id, {
      verificationSummary: 'User decided to stop early',
      actor: 'user',
      allowIncompleteClosure: true,
    });
    expect(userClosed.status).toBe('done');
    expect(userClosed.verificationSummary).toContain('[unverified_incomplete_closure]');
    expect(userClosed.verificationSummary).toContain('UNFINISHED-1');
  });

  it('prevents SessionTaskService direct completion path from bypassing when a concurrent task is pending/blocked', async () => {
    const dir = await makeTempDir('orc-s199-q2-direct-bypass-');
    let injectedWorkSessionId: string | undefined;
    let appRef: OrcApp | undefined;
    const bridge = new FakeBridge(async () => {
      // Simulate an unlabelled task created concurrently during direct execution
      if (appRef && injectedWorkSessionId) {
        appRef.store.createSessionTask({
          scopeType: 'work_session',
          scopeId: injectedWorkSessionId,
          key: 'CONCURRENT-BLOCKER',
          title: 'Concurrent pending task',
          objective: 'Must prevent direct completion bypass',
          roleId: 'fixer',
          status: 'waiting_approval',
        });
      }
      return { text: '## Summary\nDirect reply done.', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    appRef = app;
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Direct Execution Bypass Guard',
      goal: 'Direct reply must not bypass concurrent waiting_approval task',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });
    injectedWorkSessionId = ws.id;

    const runRes = await app.sessionTasks.runSessionTasks(ws.id);
    // Held in waiting instead of bypassing to done!
    expect(runRes.session.status).toBe('waiting');
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('waiting');
  });

  it('P1-2 Q2 x C1 restart safety: slices per-task reviewer output on shared workerSessionId (blocks REV-A FAIL + unrelated REV-B PASS; avoids false deadlock on REV-A PASS + resolved REV-B FAIL)', async () => {
    // Case 1: REV-A (FAIL) + unrelated REV-B (PASS) on the SAME shared workerSessionId.
    // After process restart (empty in-memory taskOutcomeByTaskId), Q2 MUST still block on REV-A!
    const dir1 = await makeTempDir('orc-s199-q2-c1-restart-fail-');
    const dbPath1 = path.join(dir1, 'orc.db');
    {
      const bridge1 = new FakeBridge(async (req) => {
        if (req.input.includes('· REV-A ')) {
          return {
            text: [
              '```orc-review-result',
              '{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"Missing authorization check on REV-A target module."}],"verifiesFindingIds":[]}',
              '```',
            ].join('\n'),
            stopReason: 'completed',
          };
        }
        return {
          text: [
            '## Summary',
            'REV-B unrelated module looks clean.',
            '```orc-review-result',
            '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      });
      const app1 = createOrcApp({ dbPath: dbPath1, homeDir: dir1, bridge: bridge1, env: {} });
      openApps.push(app1);
      seedProvidersAndRoles(app1);
      const ws1 = app1.workSessions.createWorkSession({
        title: 'Restart Shared Reviewer FAIL Guard',
        goal: 'Ensure REV-B PASS on shared worker never masks REV-A FAIL after restart',
        cwd: dir1,
        preset: 'quick',
        useWorktree: false,
      });
      const revA = app1.sessionTasks.upsertTask('work_session', ws1.id, {
        key: 'REV-A',
        title: 'Review module A',
        objective: 'Audit module A',
        roleId: 'reviewer',
      });
      const rA = await app1.sessionTasks.runTask(ws1.id, revA.id, { stickyWorker: true });
      const revB = app1.sessionTasks.upsertTask('work_session', ws1.id, {
        key: 'REV-B',
        title: 'Review unrelated module B',
        objective: 'Audit unrelated module B',
        roleId: 'reviewer',
      });
      const rB = await app1.sessionTasks.runTask(ws1.id, revB.id, {
        reuseWorkerFromTaskKey: 'REV-A',
        stickyWorker: true,
      });
      // Confirm both reviewers truly share the exact same workerSessionId!
      expect(rB.task.workerSessionId).toBe(rA.task.workerSessionId);
      await app1.close();
      openApps.pop();
    }

    // Reopen fresh OrcApp from disk (simulating process restart: in-memory outcome map is empty)
    {
      const app1Restarted = createOrcApp({
        dbPath: dbPath1,
        homeDir: dir1,
        bridge: new FakeBridge(async () => ({ text: 'unused' })),
        env: {},
      });
      openApps.push(app1Restarted);
      const ws1 = app1Restarted.workSessions.listWorkSessions()[0]!;
      let errAfterRestart: VerificationGateError | undefined;
      try {
        app1Restarted.workSessions.completeWorkSession(ws1.id, {
          verificationSummary: 'attempt complete after restart',
        });
      } catch (e) {
        errAfterRestart = e as VerificationGateError;
      }
      expect(errAfterRestart).toBeInstanceOf(VerificationGateError);
      expect(errAfterRestart!.blockingKeys).toContain('REV-A');
      expect(errAfterRestart!.blockingKeys).not.toContain('REV-B');
    }

    // Case 2: REV-A (PASS) + REV-B (FAIL) on the SAME shared workerSessionId, followed by
    // FIX-B (dependsOn REV-B) -> REV-B2 (dependsOn FIX-B, PASS).
    // After restart, Q2 MUST NOT read REV-B's FAIL as REV-A's output (no false permanent deadlock)!
    const dir2 = await makeTempDir('orc-s199-q2-c1-restart-resolved-');
    const dbPath2 = path.join(dir2, 'orc.db');
    {
      const bridge2 = new FakeBridge(async (req) => {
        if (req.input.includes('· REV-A ')) {
          return {
            text: [
              '## Summary',
              'REV-A passed with 0 issues.',
              '```orc-review-result',
              '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
              '```',
            ].join('\n'),
            stopReason: 'completed',
          };
        }
        if (req.input.includes('· REV-B ')) {
          return {
            text: [
              '```orc-review-result',
              '{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"REV-B found a null dereference bug."}],"verifiesFindingIds":[]}',
              '```',
            ].join('\n'),
            stopReason: 'completed',
          };
        }
        if (req.input.includes('· FIX-B ')) {
          return {
            text: '## Summary\nFixed null dereference for REV-B.\n## Artifacts\n- 无',
            stopReason: 'completed',
          };
        }
        return {
          text: [
            '## Summary',
            'REV-B2 verified FIX-B cleanly.',
            '```orc-review-result',
            '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      });
      const app2 = createOrcApp({ dbPath: dbPath2, homeDir: dir2, bridge: bridge2, env: {} });
      openApps.push(app2);
      seedProvidersAndRoles(app2);
      const ws2 = app2.workSessions.createWorkSession({
        title: 'Restart Shared Reviewer Resolved No-Deadlock',
        goal: 'Ensure REV-B FAIL on shared worker does not poison REV-A PASS after restart',
        cwd: dir2,
        preset: 'quick',
        useWorktree: false,
      });
      const revA = app2.sessionTasks.upsertTask('work_session', ws2.id, {
        key: 'REV-A',
        title: 'Review module A',
        objective: 'Audit module A',
        roleId: 'reviewer',
      });
      const rA = await app2.sessionTasks.runTask(ws2.id, revA.id, { stickyWorker: true });
      const revB = app2.sessionTasks.upsertTask('work_session', ws2.id, {
        key: 'REV-B',
        title: 'Review module B',
        objective: 'Audit module B',
        roleId: 'reviewer',
      });
      const rB = await app2.sessionTasks.runTask(ws2.id, revB.id, {
        reuseWorkerFromTaskKey: 'REV-A',
        stickyWorker: true,
      });
      expect(rB.task.workerSessionId).toBe(rA.task.workerSessionId);

      const fixB = app2.sessionTasks.upsertTask('work_session', ws2.id, {
        key: 'FIX-B',
        title: 'Fix REV-B finding',
        objective: 'Fix null dereference',
        roleId: 'fixer',
        dependsOn: ['REV-B'],
      });
      await app2.sessionTasks.runTask(ws2.id, fixB.id);

      const revB2 = app2.sessionTasks.upsertTask('work_session', ws2.id, {
        key: 'REV-B2',
        title: 'Re-review module B',
        objective: 'Verify FIX-B resolves REV-B',
        roleId: 'reviewer',
        dependsOn: ['FIX-B'],
      });
      await app2.sessionTasks.runTask(ws2.id, revB2.id);
      await app2.close();
      openApps.pop();
    }

    // Reopen fresh OrcApp from disk -> REV-A is sliced as PASS, REV-B FAIL is cleared by FIX-B -> REV-B2 PASS!
    {
      const app2Restarted = createOrcApp({
        dbPath: dbPath2,
        homeDir: dir2,
        bridge: new FakeBridge(async () => ({ text: 'unused' })),
        env: {},
      });
      openApps.push(app2Restarted);
      const ws2 = app2Restarted.workSessions.listWorkSessions()[0]!;
      const completed = app2Restarted.workSessions.completeWorkSession(ws2.id, {
        verificationSummary: 'All reviews passed after FIX-B -> REV-B2',
      });
      expect(completed.status).toBe('done');
    }
  });
});

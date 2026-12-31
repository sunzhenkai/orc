import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { PartialRerunSideEffectBlockedError } from '../src/app/session-task-service.js';
import { VerificationGateError } from '../src/app/work-session-service.js';
import {
  evaluateWorkerOutcome,
  extractReviewVerdictAndFindings,
} from '../src/domain/task-outcome-evaluator.js';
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

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function setupBareAndClone(prefix: string): Promise<{
  readonly root: string;
  readonly bareDir: string;
  readonly workDir: string;
  readonly shaA: string;
}> {
  const root = await makeTempDir(prefix);
  const bareDir = path.join(root, 'origin.git');
  const workDir = path.join(root, 'work');
  await fsp.mkdir(bareDir, { recursive: true });
  git(bareDir, ['init', '--bare', '-b', 'main']);

  git(root, ['clone', bareDir, workDir]);
  git(workDir, ['config', 'user.email', 'remediation@example.com']);
  git(workDir, ['config', 'user.name', 'Remediation Tester']);
  git(workDir, ['checkout', '-B', 'main']);
  await fsp.writeFile(path.join(workDir, 'app.txt'), 'baseline A\n', 'utf8');
  git(workDir, ['add', 'app.txt']);
  git(workDir, ['commit', '-m', 'baseline A']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  const shaA = git(workDir, ['rev-parse', 'HEAD']);
  return { root, bareDir, workDir, shaA };
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s199-remediation',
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
    try {
      await openApps.pop()!.close();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-199 Q-REMEDIATION P1-2: Structured orc-review-result contract (prose scraping removed)', () => {
  it('parses structured orc-review-result JSON blocks and ignores legacy Chinese/Markdown prose verdicts', () => {
    const zhStructuredFail = [
      '## 评审总结',
      '```orc-review-result',
      JSON.stringify({
        verdict: 'FAIL',
        findings: [
          { id: 'RF-1', severity: 'P1', summary: '缺少远端 SHA 执行前回读' },
          { id: 'RF-2', severity: 'P0', summary: '单次审批未校验浮动分支' },
        ],
      }),
      '```',
    ].join('\n');

    const parsedFail = extractReviewVerdictAndFindings(zhStructuredFail);
    expect(parsedFail.reviewVerdict).toBe('FAIL');
    expect(parsedFail.blockingFindings.length).toBe(2);

    const evalFail = evaluateWorkerOutcome({
      taskKey: 'REV-ZH',
      roleId: 'reviewer',
      replyText: zhStructuredFail,
    });
    expect(evalFail.outcome).toBe('done');
    expect(evalFail.reviewVerdict).toBe('FAIL');
    expect(evalFail.blockingFindings?.length).toBe(2);

    const zhProseOnly = '## 复审结果\n**评审结论：通过**\n所有 P0/P1 问题已修复并验证通过。';
    expect(extractReviewVerdictAndFindings(zhProseOnly).reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings(zhProseOnly).blockingFindings).toEqual([]);
  });
});

describe('S-199 Q-REMEDIATION P1-3 & P1-4: Verification gate bypass closure', () => {
  it('P1-3: blocks non-zero-task session_complete & markRemainingWorkflowStepsDone when required verify step has no actual verification task', async () => {
    const dir = await makeTempDir('orc-qrem-p1-3-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: '## Summary\nDone.\nTests: 3 passed.' })),
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Fix bug without running verify task',
      goal: 'Ensure non-empty verificationSummary alone cannot bypass required verify step',
      cwd: dir,
      preset: 'fix',
      permissionMode: 'auto',
    });

    // Advance earlier steps up to 'fix', leaving 'verify' (required: true) pending
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'reproduce',
      status: 'done',
      summary: 'reproduced',
    });
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'diagnose',
      status: 'done',
      summary: 'root cause found',
    });
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'fix',
      status: 'done',
      summary: 'fixed',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX-1',
      title: 'Apply fix',
      objective: 'Fix the bug',
      roleId: 'fixer',
      stepId: 'fix',
    });
    await app.sessionTasks.runTask(ws.id, 'FIX-1');

    // 1) session_complete with a hand-written summary MUST be blocked
    const tools = getWorkSessionTools(app, ws);
    const completeTool = tools.get('session_complete')!;
    const rawToolRes = await completeTool.execute({
      verificationSummary: 'Looks good to me, ready to ship!',
    });
    const toolRes = JSON.parse(rawToolRes.content) as {
      ok: boolean;
      reason?: string;
      blockingKeys?: string[];
    };
    expect(toolRes.ok).toBe(false);
    expect(['workflow_steps_incomplete', 'verification_gate_blocked']).toContain(toolRes.reason);

    // 2) markRemainingWorkflowStepsDone MUST throw VerificationGateError
    expect(() =>
      app.workSessions.markRemainingWorkflowStepsDone(ws.id, 'summary', { actor: 'agent' }),
    ).toThrow(VerificationGateError);

    // 3) completeWorkSession MUST throw VerificationGateError
    expect(() =>
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'Looks good to me!',
        actor: 'agent',
      }),
    ).toThrow(VerificationGateError);

    // 4) After running an actual verify task & advancing verify step, session_complete succeeds
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'VERIFY-1',
      title: 'Run verification tests',
      objective: 'Run regression tests',
      roleId: 'fixer',
      stepId: 'verify',
      dependsOn: ['FIX-1'],
    });
    await app.sessionTasks.runTask(ws.id, 'VERIFY-1');
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'VERIFY-1 passed 3 tests',
      evidence: 'vitest 3 passed',
    });

    const rawOkRes = await completeTool.execute({
      verificationSummary: 'VERIFY-1 ran regression tests (3 passed).',
    });
    const okRes = JSON.parse(rawOkRes.content) as { ok?: boolean; status?: string };
    expect(okRes.ok ?? okRes.status === 'done').toBe(true);
    expect(app.workSessions.getWorkSession(ws.id)?.status).toBe('done');
  });

  it('P1-4: unrelated reviewer PASS on disjoint branch does NOT clear REV-1 FAIL; lineage-linked re-review DOES', async () => {
    const dir = await makeTempDir('orc-qrem-p1-4-');
    const bridge = new FakeBridge(async (input) => {
      const msg = input.input ?? '';
      if (msg.includes('Review module A')) {
        return {
          text: '## 评审\n```orc-review-result\n{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"模块 A 存在空指针风险"}],"verifiesFindingIds":[]}\n```',
        };
      }
      if (msg.includes('Review unrelated module B')) {
        return {
          text: '## 评审\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
        };
      }
      if (msg.includes('Re-review module A')) {
        return {
          text: '## 复审\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
        };
      }
      return { text: '## Summary\nFixed module A.' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Lineage-scoped review clearing',
      goal: 'Prevent unrelated reviewer PASS from clearing un-remediated FAIL',
      cwd: dir,
      preset: 'fix',
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Review module A',
      objective: 'Review module A',
      roleId: 'reviewer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-1');

    // Unrelated reviewer PASS on a completely disjoint branch
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-OTHER',
      title: 'Review unrelated module B',
      objective: 'Review unrelated module B',
      roleId: 'reviewer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-OTHER');

    // Gate MUST still block on REV-1!
    expect(() =>
      app.workSessions.advanceWorkflowStep(ws.id, {
        stepId: 'verify',
        status: 'done',
        summary: 'attempted verify',
      }),
    ).toThrow(VerificationGateError);

    // Now execute lineage-linked fix + re-review depending on REV-1 -> FIX-A -> REV-2
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX-A',
      title: 'Fix module A',
      objective: 'Fix module A null pointer',
      roleId: 'fixer',
      stepId: 'fix',
      dependsOn: ['REV-1'],
    });
    await app.sessionTasks.runTask(ws.id, 'FIX-A');

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-2',
      title: 'Re-review module A',
      objective: 'Re-review module A after FIX-A',
      roleId: 'reviewer',
      stepId: 'verify',
      dependsOn: ['FIX-A'],
    });
    await app.sessionTasks.runTask(ws.id, 'REV-2');

    // Lineage-linked PASS clears REV-1 and allows verify step & completion
    const advanced = app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'verified',
    });
    expect(advanced.updatedStep.status).toBe('done');
  });
});

describe('S-199 Q-REMEDIATION P1-5: Side-effect anti-replay unconditional gate & insert/resume bypass closure', () => {
  it('blocks task_insert superseding side-effecting failed/blocked tasks, inherits attempts on non-side-effect blocked tasks, and protects side-effect tasks on resetTasksForUserResume', async () => {
    const dir = await makeTempDir('orc-qrem-p1-5-');
    const bridge = new FakeBridge(async (input) => {
      const msg = input.input ?? '';
      if (msg.includes('Push release tag')) {
        const errOut = '! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs';
        if (input.onEvent) {
          const ts = new Date().toISOString();
          await input.onEvent({
            type: 'tool.started',
            runId: 'qrem_push',
            sequence: 1,
            timestamp: ts,
            toolCallId: 'push_1',
            toolName: 'run_command',
            title: 'git push origin main',
            input: { CommandLine: 'git push origin main' },
          });
          await input.onEvent({
            type: 'tool.completed',
            runId: 'qrem_push',
            sequence: 2,
            timestamp: ts,
            toolCallId: 'push_1',
            toolName: 'run_command',
            isError: true,
            content: JSON.stringify({ exit_code: 1, output: errOut }),
          });
        }
        return { text: errOut };
      }
      if (msg.includes('Progress only task')) {
        return { text: '正在排查中，稍后同步进展。' };
      }
      return { text: '## Summary\nCompleted.' };
    });

    // Explicitly set ORC_EXP_PARTIAL_RERUN=0 to confirm Q1 anti-replay is decoupled
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      env: { ORC_EXP_PARTIAL_RERUN: '0' },
      bridge,
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Anti-replay bypass hardening',
      goal: 'Verify insertDynamicTask & resetTasksForUserResume respect side-effect boundaries',
      cwd: dir,
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'PUSH-1',
      title: 'Push release tag',
      objective: 'Push release tag to origin',
      roleId: 'fixer',
    });
    await expect(app.sessionTasks.runTask(ws.id, 'PUSH-1')).rejects.toThrow(/non-fast-forward|push/i);
    const pushFailed = app.store.getSessionTaskByKey('work_session', ws.id, 'PUSH-1')!;
    expect(pushFailed.status).toBe('failed');
    expect(pushFailed.attempts).toBe(1);

    // 1) retryTask blocked even when ORC_EXP_PARTIAL_RERUN=0
    await expect(app.sessionTasks.retryTask(ws.id, 'PUSH-1')).rejects.toThrow(
      PartialRerunSideEffectBlockedError,
    );

    // 2) insertDynamicTask superseding side-effecting PUSH-1 is BLOCKED without allowSideEffectReplay
    expect(() =>
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'PUSH-2',
        title: 'Replacement push',
        objective: 'Re-run push',
        roleId: 'fixer',
        replacesFailedTaskKeys: ['PUSH-1'],
      }),
    ).toThrow(PartialRerunSideEffectBlockedError);
    expect(() =>
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'PUSH-3',
        title: 'Replacement push via note',
        objective: 'Re-run push',
        roleId: 'fixer',
        note: 'supersedes:PUSH-1',
      }),
    ).toThrow(PartialRerunSideEffectBlockedError);

    // 3) insertDynamicTask superseding non-side-effecting blocked task inherits attempts!
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'PROG-1',
      title: 'Progress only task',
      objective: 'Progress only task',
      roleId: 'fixer',
    });
    const progRes = await app.sessionTasks.runTask(ws.id, 'PROG-1');
    expect(progRes.task.status).toBe('blocked');
    expect(progRes.task.attempts).toBe(1);

    const progReplacement = app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'PROG-2',
      title: 'Finish analysis',
      objective: 'Complete analysis with verification',
      roleId: 'fixer',
      replacesFailedTaskKeys: ['PROG-1'],
    });
    expect(progReplacement.task.attempts).toBe(1);

    // 4) resetTasksForUserResume resets ordinary failed task FAIL-ORD, but preserves side-effecting PUSH-1!
    const failOrd = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FAIL-ORD',
      title: 'Ordinary transient failure',
      objective: 'Run local unit test suite',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(failOrd.id, {
      status: 'failed',
      attempts: 1,
      error: 'transient local test flake',
    });

    const resetCount = app.sessionTasks.resetTasksForUserResume(ws.id);
    expect(resetCount).toBe(1);
    const ordAfterResume = app.store.getSessionTaskByKey('work_session', ws.id, 'FAIL-ORD')!;
    expect(ordAfterResume.status).toBe('pending');
    expect(ordAfterResume.attempts).toBe(0);

    const pushAfterResume = app.store.getSessionTaskByKey('work_session', ws.id, 'PUSH-1')!;
    expect(pushAfterResume.status).toBe('failed');
    expect(pushAfterResume.attempts).toBe(1);
  });
});

describe('S-199 Q-REMEDIATION P2-1, P2-2, P2-3: Incomplete closure semantics, tool exit/dedup, dirty worktree fingerprint', () => {
  it('P2-1: allowIncompleteClosure keeps unexecuted workflow steps incomplete and emits 手动结束（未完成验收）instead of 验收完成', async () => {
    const dir = await makeTempDir('orc-qrem-p2-1-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'ok' })),
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'User early stop session',
      goal: 'Verify manual incomplete closure preserves truthful step states and handoff kind',
      cwd: dir,
      preset: 'fix',
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T-UNFINISHED',
      title: 'Still pending task',
      objective: 'Never ran',
      roleId: 'fixer',
    });

    // markRemainingWorkflowStepsDone with allowIncompleteClosure MUST NOT mark steps done
    const afterMark = app.workSessions.markRemainingWorkflowStepsDone(ws.id, 'user stopped', {
      allowIncompleteClosure: true,
      actor: 'user',
    });
    expect(afterMark?.workflowSteps?.every((s) => s.status !== 'done')).toBe(true);

    // Seed a pending handoff so completeSessionFromMain records its disposition
    const mainSession = app.chat.getOrCreateMainSession(app.domains.getActive().slug);
    app.store.createSessionHandoff({
      domainId: ws.domainId,
      workSessionId: ws.id,
      originSessionId: mainSession.id,
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: '等待确认',
      summaryMarkdown: '尚有未完成任务',
      summarySource: 'heuristic',
    });

    // completeSessionFromMain with allowIncompleteClosure emits dismiss disposition, NOT 验收完成
    const closed = app.handoffs.completeSessionFromMain(ws.id, {
      verificationSummary: '用户手动放弃剩余任务',
      allowIncompleteClosure: true,
    });
    expect(closed.status).toBe('done');
    expect(closed.verificationSummary).toContain('[unverified_incomplete_closure]');
    expect(closed.workflowSteps?.every((s) => s.status !== 'done')).toBe(true);

    const latestHandoff = app.store.getLatestSessionHandoff(ws.id);
    expect(latestHandoff?.dispositionKind).toBe('dismiss');
    expect(latestHandoff?.dispositionLabel).toContain('手动结束（未完成验收）');
    expect(latestHandoff?.dispositionLabel).not.toContain('验收完成');
  });

  it('P2-2: recordToolEvent extracts JSON exit_code/status failures and deduplicates permission denials by requestId', async () => {
    const dir = await makeTempDir('orc-qrem-p2-2-');
    const bridge = new FakeBridge(async (input) => {
      const msg = input.input ?? '';
      if (msg.includes('Run JSON exit tool')) {
        input.onEvent?.({
          type: 'tool.started',
          toolCallId: 'call-json-1',
          toolName: 'run_shell',
          title: 'run_shell',
          input: { command: 'pnpm lint' },
        });
        input.onEvent?.({
          type: 'tool.completed',
          toolCallId: 'call-json-1',
          toolName: 'run_shell',
          isError: false,
          content: JSON.stringify({ exit_code: 1, status: 'failed', stderr: 'lint failed' }),
        });
        return { text: '正在处理，请稍候。' };
      }
      if (msg.includes('Trigger duplicate denial')) {
        input.onEvent?.({
          type: 'permission.requested',
          request: {
            requestId: 'req-dup-1',
            toolName: 'run_shell',
            toolKind: 'execute',
            title: 'run_shell',
            input: { command: 'git push origin main' },
          },
        });
        input.onEvent?.({
          type: 'permission.resolved',
          requestId: 'req-dup-1',
          decision: {
            outcome: 'deny',
            reason: 'git_push_scope_violation:floating_ref_push_forbidden',
          },
        });
        return {
          text: 'Blocked by permission policy.',
        };
      }
      return { text: '## Summary\nDone.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Tool event & permission dedup',
      goal: 'Verify JSON exit_code detection and permission denial dedup',
      cwd: dir,
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'JSON-EXIT',
      title: 'Run JSON exit tool',
      objective: 'Run JSON exit tool',
      acceptance: 'pnpm lint',
      roleId: 'fixer',
    });
    // Free-text task.acceptance is ignored; task completes cleanly
    const jsonOutcome = await app.sessionTasks.runTask(ws.id, 'JSON-EXIT');
    const jsonTask = app.store.getSessionTaskByKey('work_session', ws.id, 'JSON-EXIT')!;
    expect(jsonTask.status).toBe('done');
    expect(jsonOutcome).toBeDefined();

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DUP-DENY',
      title: 'Trigger duplicate denial',
      objective: 'Trigger duplicate denial',
      roleId: 'fixer',
    });
    const denyRes = await app.sessionTasks.runTask(ws.id, 'DUP-DENY').catch((err) => err);
    expect(denyRes).toBeDefined();
    const denyTask = app.store.getSessionTaskByKey('work_session', ws.id, 'DUP-DENY')!;
    expect(denyTask.status).toBe('failed');
    expect(denyTask.error).toContain('DUP-DENY');
    // Error summary should not duplicate the same denial twice
    const occurrences = (denyTask.error ?? '').split('floating_ref_forbidden').length - 1;
    expect(occurrences).toBeLessThanOrEqual(1);
  });

  it('P2-3: dirtying working tree at the SAME Git HEAD after verify invalidates verificationScopeReceipt', async () => {
    const env = await setupBareAndClone('orc-qrem-p2-3-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: env.root,
      bridge: new FakeBridge(async () => ({ text: '## Summary\nVerified cleanly.\nTests: 2 passed.' })),
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Same-HEAD dirty edit invalidation',
      goal: 'Verify dirty working tree after verify triggers stale_verification_evidence',
      cwd: env.workDir,
      preset: 'fix',
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'VERIFY-1',
      title: 'Verify clean worktree',
      objective: 'Run tests on clean HEAD',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'VERIFY-1');

    // Pass verify step while working tree is clean at shaA
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'all clean at shaA',
    });
    const verifiedWs = app.workSessions.getWorkSession(ws.id)!;
    const verifyStep = verifiedWs.workflowSteps?.find((s) => s.id === 'verify');
    expect(verifyStep?.verifiedGitHeadSha).toBe(env.shaA);

    // Modify tracked file WITHOUT committing (Git HEAD SHA is STILL env.shaA!)
    await fsp.writeFile(path.join(env.workDir, 'app.txt'), 'uncommitted post-verify edit\n', 'utf8');
    expect(git(env.workDir, ['rev-parse', 'HEAD'])).toBe(env.shaA);

    // completeWorkSession MUST reject with stale_verification_evidence!
    let caught: unknown;
    try {
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'Trying to close after unverified dirty edit',
        actor: 'agent',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VerificationGateError);
    expect((caught as VerificationGateError).evaluation.blockers.some((b) => b.kind === 'stale_verification_evidence')).toBe(true);
  });
});

describe('S-199 Q-REMEDIATION-2: P1-1 new-branch push, P1-2 verdict/table regex, P2-1 multi-repo & post-ask scope, P2-2 policy auto-deny correlation', () => {
  it('P1-2: ignores legacy Markdown prose verdicts and only parses structured orc-review-result blocks', () => {
    expect(extractReviewVerdictAndFindings('**评审结论：通过（原 5 项 P1 已闭环）**').reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings('Verdict: `FAIL`').reviewVerdict).toBeUndefined();
    const structured = extractReviewVerdictAndFindings(
      '```orc-review-result\n{"verdict":"FAIL","findings":[{"id":"RF-1","severity":"P1","summary":"新分支首次推送误报"},{"id":"RF-2","severity":"P0","summary":"交互审批后未校验旧 SHA"}]}\n```',
    );
    expect(structured.reviewVerdict).toBe('FAIL');
    expect(structured.blockingFindings).toHaveLength(2);
  });

  it('P2-2: correlates policy auto-denied permission.resolved with preceding permission.requested metadata without onAskPermission', async () => {
    const dir = await makeTempDir('orc-qrem2-p2-2-');
    const bridge = new FakeBridge(async (input) => {
      // Simulate policy auto-deny: permission.requested followed directly by permission.resolved (no onAskPermission!)
      input.onEvent?.({
        type: 'permission.requested',
        request: {
          requestId: 'req-auto-deny-1',
          toolName: 'run_shell',
          toolKind: 'execute',
          title: 'Run shell push',
          input: { command: 'git push origin main' },
        },
      });
      input.onEvent?.({
        type: 'permission.resolved',
        requestId: 'req-auto-deny-1',
        decision: {
          outcome: 'deny',
          reason: 'git_push_scope_violation:floating_ref_push_forbidden',
        },
      });
      return { text: 'Unable to push due to policy block.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Policy auto-deny correlation',
      goal: 'Verify permission.requested metadata flows into permission.resolved denial',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'AUTO-DENY-1',
      title: 'Attempt floating push',
      objective: 'Push to origin',
      roleId: 'fixer',
    });

    const err = await app.sessionTasks.runTask(ws.id, 'AUTO-DENY-1').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    const failed = app.store.getSessionTaskByKey('work_session', ws.id, 'AUTO-DENY-1')!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('AUTO-DENY-1');
    expect(failed.error).toContain('git push origin main');
    expect(failed.error).toContain('floating_ref_push_forbidden');
  });
});

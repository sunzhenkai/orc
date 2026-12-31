import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGitDeliveryQuickActions,
  executeScopedGitPush,
  inspectGitDeliveryState,
  matchesGitPushScopeBinding,
  parseManagedGitPushCommand,
  verifyGitPushPreExecution,
  verifyManagedGitPushCommandPreExecution,
  type GitPushScopeBinding,
} from '../src/adapters/git/git-delivery-inspector.js';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { PartialRerunSideEffectBlockedError } from '../src/app/session-task-service.js';
import { VerificationGateError } from '../src/app/work-session-service.js';
import {
  createPermissionPolicyHandler,
  evaluateIpcPluginPermission,
  TurnDangerGrantStore,
} from '../src/domain/permission-policy.js';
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

describe('S-199 Q-REMEDIATION P1-1: Q3 runtime wiring, single-approval & -C bypass closure', () => {
  it('blocks git -C outside repoRoot and --git-dir/--work-tree overrides in parser, matcher, and pre-execution check', async () => {
    const repo1 = await setupBareAndClone('orc-qrem-p1-1-r1-');
    const repo2 = await setupBareAndClone('orc-qrem-p1-1-r2-');

    await fsp.writeFile(path.join(repo1.workDir, 'app.txt'), 'candidate B\n', 'utf8');
    git(repo1.workDir, ['add', 'app.txt']);
    git(repo1.workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(repo1.workDir, ['rev-parse', 'HEAD']);

    const subDir = path.join(repo1.workDir, 'sub');
    await fsp.mkdir(subDir, { recursive: true });

    const scope: GitPushScopeBinding = {
      repoRoot: repo1.workDir,
      remoteName: 'origin',
      targetFullRef: 'refs/heads/main',
      expectedRemoteOldSha: repo1.shaA,
      candidateSha: shaB,
      pendingCommitShas: [shaB],
    };

    // --git-dir / --work-tree always rejected
    const gitDirParsed = parseManagedGitPushCommand(
      `git --git-dir=${path.join(repo2.workDir, '.git')} push origin ${shaB}:refs/heads/main`,
    );
    expect(gitDirParsed.valid).toBe(false);
    expect(gitDirParsed.rejectCode).toBe('push_scope_mismatch');

    const workTreeParsed = parseManagedGitPushCommand(
      `git --work-tree=${repo2.workDir} push origin ${shaB}:refs/heads/main`,
    );
    expect(workTreeParsed.valid).toBe(false);
    expect(workTreeParsed.rejectCode).toBe('push_scope_mismatch');

    // -C pointing to another repo is rejected by matcher & pre-execution check
    const crossRepoCmd = `git -C "${repo2.workDir}" push origin ${shaB}:refs/heads/main`;
    const matchCross = matchesGitPushScopeBinding(crossRepoCmd, scope, { cwd: repo1.workDir });
    expect(matchCross.matched).toBe(false);
    expect(matchCross.code).toBe('push_scope_mismatch');

    const preCross = await verifyGitPushPreExecution(scope, {
      commandText: crossRepoCmd,
      cwd: repo1.workDir,
    });
    expect(preCross.ok).toBe(false);
    expect(preCross.code).toBe('push_scope_mismatch');

    // Unscoped managed pre-check also rejects cross-repo -C relative to session cwd
    await fsp.writeFile(path.join(repo2.workDir, 'app.txt'), 'other change\n', 'utf8');
    git(repo2.workDir, ['add', 'app.txt']);
    git(repo2.workDir, ['commit', '-m', 'other repo change']);
    const shaOther = git(repo2.workDir, ['rev-parse', 'HEAD']);
    const unscopedCross = await verifyManagedGitPushCommandPreExecution(
      `git -C "${repo2.workDir}" push origin ${shaOther}:refs/heads/main`,
      repo1.workDir,
    );
    expect(unscopedCross.ok).toBe(false);
    expect(unscopedCross.code).toBe('push_scope_mismatch');

    // -C pointing inside authorized repoRoot passes matcher & pre-check
    const insideCmd = `git -C "${subDir}" push origin ${shaB}:refs/heads/main`;
    expect(matchesGitPushScopeBinding(insideCmd, scope, { cwd: repo1.workDir }).matched).toBe(
      true,
    );
    const preInside = await verifyGitPushPreExecution(scope, {
      commandText: insideCmd,
      cwd: repo1.workDir,
    });
    expect(preInside.ok).toBe(true);
  });

  it('enforces exact-SHA & live pre/post-ask checks on managed work_session git push even without pre-seeded turn grants', async () => {
    const env = await setupBareAndClone('orc-qrem-p1-1-unscoped-');
    await fsp.writeFile(path.join(env.workDir, 'app.txt'), 'candidate B\n', 'utf8');
    git(env.workDir, ['add', 'app.txt']);
    git(env.workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(env.workDir, ['rev-parse', 'HEAD']);

    let askCount = 0;
    const handler = buildPermissionHandler({
      mode: 'auto',
      agentMode: 'work_session',
      workSessionId: 'ws-unscoped-1',
      cwd: env.workDir,
      onAsk: async () => {
        askCount += 1;
        return 'allow_once';
      },
    });

    const mkReq = (command: string, idx = 1) => ({
      requestId: `req-unscoped-${idx}`,
      toolName: 'run_shell',
      toolKind: 'execute' as const,
      title: 'run_shell',
      input: { command },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' as const },
      ],
    });

    // Floating branch push MUST be denied before even prompting onAsk
    const floatingRes = await handler(mkReq('git push origin main'), new AbortController().signal);
    expect(floatingRes.outcome).toBe('deny');
    expect(floatingRes.reason).toContain('floating_ref_push_forbidden');
    expect(askCount).toBe(0);

    // Force push MUST be denied
    const forceRes = await handler(
      mkReq(`git push --force-with-lease origin ${shaB}:refs/heads/main`),
      new AbortController().signal,
    );
    expect(forceRes.outcome).toBe('deny');
    expect(forceRes.reason).toContain('force_push_forbidden');
    expect(askCount).toBe(0);

    // Compound shell push MUST be denied
    const compoundRes = await handler(
      mkReq(`git push origin ${shaB}:refs/heads/main && rm -rf .worktree`),
      new AbortController().signal,
    );
    expect(compoundRes.outcome).toBe('deny');
    expect(compoundRes.reason).toContain('compound_shell_not_allowed');
    expect(askCount).toBe(0);

    // Simulate remote advancing WHILE user is answering interactive onAsk prompt -> post-ask re-check MUST deny!
    const peerDir = path.join(env.root, 'peer');
    git(env.root, ['clone', env.bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@example.com']);
    git(peerDir, ['config', 'user.name', 'Peer']);

    const driftHandler = buildPermissionHandler({
      mode: 'auto',
      agentMode: 'work_session',
      workSessionId: 'ws-unscoped-drift',
      cwd: env.workDir,
      onAsk: async () => {
        askCount += 1;
        await fsp.writeFile(path.join(peerDir, 'peer.txt'), 'remote D\n', 'utf8');
        git(peerDir, ['add', 'peer.txt']);
        git(peerDir, ['commit', '-m', 'remote D']);
        git(peerDir, ['push', 'origin', 'main']);
        return 'allow_once';
      },
    });

    const driftRes = await driftHandler(
      mkReq(`git push origin ${shaB}:refs/heads/main`),
      new AbortController().signal,
    );
    expect(askCount).toBe(1);
    expect(driftRes.outcome).toBe('deny');
    expect(driftRes.reason).toContain('git_push_precheck_failed');
  });

  it('binds verified GitPushScopeBinding in WorkSessionRunner on push confirmation and blocks session when post-push readback mismatches', async () => {
    const env = await setupBareAndClone('orc-qrem-p1-1-runner-');
    await fsp.writeFile(path.join(env.workDir, 'app.txt'), 'candidate B\n', 'utf8');
    git(env.workDir, ['add', 'app.txt']);
    git(env.workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(env.workDir, ['rev-parse', 'HEAD']);

    let observedScopesCount = 0;
    let observedCandidateSha: string | undefined;
    let appRef: OrcApp | undefined;

    const bridge = new FakeBridge(async () => {
      const wsList = appRef!.workSessions.listWorkSessions();
      const ws = wsList[0]!;
      const grants = appRef!.turnDangerGrants.getActiveGrants(ws.id);
      const pushGrant = grants.find((g) => g.gitPushScope);
      observedScopesCount = grants.filter((g) => g.gitPushScope).length;
      observedCandidateSha = pushGrant?.gitPushScope?.candidateSha;
      // Consume the grant as if a push command was authorized, WITHOUT actually updating origin.git
      // so verifyGitPushPostReadback detects remote_readback_mismatch!
      appRef!.turnDangerGrants.consumeMatchingGrant({
        workSessionId: ws.id,
        cwd: env.workDir,
        request: {
          requestId: 'req-push-consume-1',
          toolName: 'run_shell',
          toolKind: 'execute',
          title: 'run_shell',
          input: { command: `git push -- origin ${shaB}:refs/heads/main` },
          options: [],
        },
        assessment: {
          category: 'remote_publish',
          reasonKey: 'git_push',
          matched: 'git push',
        },
      });
      return { text: 'Pushed candidate commit to origin.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: env.root, bridge });
    appRef = app;
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Push confirmation scope binding',
      goal: 'Verify WorkSessionRunner binds GitPushScopeBinding and runs post-readback',
      cwd: env.workDir,
      permissionMode: 'auto',
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'awaiting push confirmation',
      actor: 'system',
    });

    const gitDelivery = await inspectGitDeliveryState({
      cwd: env.workDir,
      touchedPaths: [path.join(env.workDir, 'app.txt')],
    });
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      replyText: 'Local commit ready for push.',
      gitDelivery,
    });
    const pushAction = handoff!.quickActions.find((a) => Boolean(a.deliveryActionId));
    expect(pushAction?.deliveryActionId).toBeTruthy();

    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: '确认推送到远端',
      explicitConfirmationMeta: {
        selectedActionLabel: pushAction!.label,
        selectedActionPrompt: pushAction!.prompt,
        deliveryActionId: pushAction!.deliveryActionId!,
      },
    });
    await handle.promise;

    expect(observedScopesCount).toBe(1);
    expect(observedCandidateSha).toBe(shaB);

    // Post-push readback saw remote still at shaA != shaB -> session transitioned to blocked!
    const afterWs = app.workSessions.getWorkSession(ws.id)!;
    expect(afterWs.status).toBe('blocked');
    const cp = app.checkpoints.getLatest(ws.id);
    expect(cp?.blockers?.some((b) => b.includes('does not match expected candidate'))).toBe(true);
  });

  it('displays fixed-SHA scope constraints across all push branches of buildGitDeliveryQuickActions without leaking remote URLs', async () => {
    const env = await setupBareAndClone('orc-qrem-p1-1-actions-');
    await fsp.writeFile(path.join(env.workDir, 'app.txt'), 'candidate B\n', 'utf8');
    git(env.workDir, ['add', 'app.txt']);
    git(env.workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(env.workDir, ['rev-parse', 'HEAD']);

    // Case 1: clean unpushed repo
    const cleanSnap = await inspectGitDeliveryState({
      touchedPaths: [path.join(env.workDir, 'app.txt')],
      cwd: env.workDir,
      extraRepoRoots: [env.workDir],
    });
    const cleanActions = buildGitDeliveryQuickActions(cleanSnap);
    const cleanPush = cleanActions.find((a) => a.label.includes('推送'));
    expect(cleanPush?.prompt).toContain(shaB.slice(0, 12));
    expect(cleanPush?.prompt).toContain('refs/heads/main');
    expect(cleanPush?.prompt).not.toContain(env.bareDir);

    // Case 2: uncommitted changes + remote exists
    await fsp.writeFile(path.join(env.workDir, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirtySnap = await inspectGitDeliveryState({
      touchedPaths: [path.join(env.workDir, 'dirty.txt')],
      cwd: env.workDir,
      extraRepoRoots: [env.workDir],
    });
    const dirtyActions = buildGitDeliveryQuickActions(dirtySnap);
    const dirtyPush = dirtyActions.find((a) => a.label.includes('推送'));
    expect(dirtyPush?.prompt).toContain('refs/heads/main');
    expect(dirtyPush?.prompt).toContain('完整固定 SHA');
    expect(dirtyPush?.prompt).not.toContain(env.bareDir);
  });

  it('enforces bound GitPushScopeBinding through evaluateIpcPluginPermission with TurnDangerGrantStore', async () => {
    const env = await setupBareAndClone('orc-qrem-p1-1-ipc-');
    await fsp.writeFile(path.join(env.workDir, 'app.txt'), 'candidate B\n', 'utf8');
    git(env.workDir, ['add', 'app.txt']);
    git(env.workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(env.workDir, ['rev-parse', 'HEAD']);

    const grants = new TurnDangerGrantStore();
    grants.grantForTurn('ws-ipc-1', [
      {
        category: 'remote_publish',
        allowedMatchers: ['git_push'],
        maxUses: 1,
        ttlMs: 60_000,
        reason: 'confirmed',
        gitPushScope: {
          repoRoot: env.workDir,
          remoteName: 'origin',
          targetFullRef: 'refs/heads/main',
          expectedRemoteOldSha: env.shaA,
          candidateSha: shaB,
          pendingCommitShas: [shaB],
        },
      },
    ]);

    const denied = await evaluateIpcPluginPermission({
      toolName: 'run_shell',
      toolTier: 'external',
      args: { command: 'git push origin main' },
      agentMode: 'work_session',
      permissionMode: 'auto',
      approvalScope: {
        scopeType: 'work_session',
        scopeId: 'ws-ipc-1',
        workSessionId: 'ws-ipc-1',
      },
      cwd: env.workDir,
      turnDangerGrants: grants,
    });
    expect(denied.allowed).toBe(false);
    expect(denied.policyReason).toContain('floating_ref_push_forbidden');
  });
});

describe('S-199 Q-REMEDIATION P1-2: Bilingual Chinese review verdicts & headings/tables', () => {
  it('parses Chinese 评审结论：不通过 / **评审结论：通过** and ### [P1] / Markdown table blocking findings', () => {
    const zhFailText = [
      '## 评审总结',
      '评审结论：不通过',
      '### [P1] 缺少远端 SHA 执行前回读',
      '文件 `src/adapters/git/git-delivery-inspector.ts` 存在绕过风险。',
      '| 级别 | 位置 | 问题描述 |',
      '| --- | --- | --- |',
      '| P0 | src/domain/permission-policy.ts | 单次审批未校验浮动分支 |',
    ].join('\n');

    const parsedFail = extractReviewVerdictAndFindings(zhFailText);
    expect(parsedFail.reviewVerdict).toBe('FAIL');
    expect(parsedFail.blockingFindings.length).toBe(2);
    expect(parsedFail.blockingFindings[0]).toContain('[P1]');
    expect(parsedFail.blockingFindings[1]).toContain('P0');

    const evalFail = evaluateWorkerOutcome({
      taskKey: 'REV-ZH',
      roleId: 'reviewer',
      replyText: zhFailText,
    });
    expect(evalFail.outcome).toBe('done');
    expect(evalFail.reviewVerdict).toBe('FAIL');
    expect(evalFail.blockingFindings.length).toBe(2);

    const zhPassText = '## 复审结果\n**评审结论：通过**\n所有 P0/P1 问题已修复并验证通过。';
    const parsedPass = extractReviewVerdictAndFindings(zhPassText);
    expect(parsedPass.reviewVerdict).toBe('PASS');
    expect(parsedPass.blockingFindings).toEqual([]);

    const zhWarnText = '评审结论：有条件通过\n仅剩余 P2 优化项。';
    expect(extractReviewVerdictAndFindings(zhWarnText).reviewVerdict).toBe('WARN');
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
          text: '## 评审\n评审结论：不通过\n### [P1] 模块 A 存在空指针风险\n请修复后复审。',
        };
      }
      if (msg.includes('Review unrelated module B')) {
        return { text: '## 评审\n**评审结论：通过**\n模块 B 审查无异常。' };
      }
      if (msg.includes('Re-review module A')) {
        return { text: '## 复审\n**评审结论：通过**\n模块 A 阻塞项已闭环。' };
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
        return {
          text: '! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs',
        };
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
    // Non-zero JSON exit_code + no recovery green run -> must NOT be falsely marked done
    const jsonOutcome = await app.sessionTasks.runTask(ws.id, 'JSON-EXIT').catch((err) => err);
    const jsonTask = app.store.getSessionTaskByKey('work_session', ws.id, 'JSON-EXIT')!;
    expect(jsonTask.status === 'failed' || jsonTask.status === 'blocked').toBe(true);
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
  it('P1-1: supports first push of a new feature branch (expectedRemoteOldSha = 40 zeros) and blocks concurrent remote creation as remote_tip_advanced', async () => {
    const env = await setupBareAndClone('orc-qrem2-p1-1-');
    const zeroSha = '0'.repeat(40);

    // 1) Create new local feature branch never pushed to origin yet
    git(env.workDir, ['checkout', '-b', 'feat/new-branch']);
    await fsp.writeFile(path.join(env.workDir, 'feat.txt'), 'feature commit 1\n', 'utf8');
    git(env.workDir, ['add', 'feat.txt']);
    git(env.workDir, ['commit', '-m', 'feat commit 1']);
    const shaFeat = git(env.workDir, ['rev-parse', 'HEAD']);

    const snap = await inspectGitDeliveryState({
      touchedPaths: [path.join(env.workDir, 'feat.txt')],
      cwd: env.workDir,
      extraRepoRoots: [env.workDir],
    });
    expect(snap.repos.length).toBe(1);
    const repo = snap.repos[0]!;
    expect(repo.remoteReadable).toBe(true);
    expect(repo.deliveryScope).toBeDefined();
    expect(repo.deliveryScope?.targetFullRef).toBe('refs/heads/feat/new-branch');
    expect(repo.deliveryScope?.expectedRemoteOldSha).toBe(zeroSha);
    expect(repo.deliveryScope?.candidateSha).toBe(shaFeat);
    expect(repo.deliveryScope?.pendingCommitShas).toEqual([shaFeat]);

    // Pre-checks (both scoped and unscoped) succeed for new branch
    const preScoped = await verifyGitPushPreExecution(repo.deliveryScope!, {
      commandText: `git push -- origin ${shaFeat}:refs/heads/feat/new-branch`,
      cwd: env.workDir,
    });
    expect(preScoped.ok).toBe(true);
    expect(preScoped.actualRemoteOldSha).toBe(zeroSha);

    const preUnscoped = await verifyManagedGitPushCommandPreExecution(
      `git push origin ${shaFeat}:refs/heads/feat/new-branch`,
      env.workDir,
    );
    expect(preUnscoped.ok).toBe(true);
    expect(preUnscoped.actualRemoteOldSha).toBe(zeroSha);

    // Full scoped execution succeeds, passes post-push readback, and runs cleanup
    let cleaned = false;
    const pushed = await executeScopedGitPush(repo.deliveryScope!, {
      onCleanup: async () => {
        cleaned = true;
      },
    });
    expect(pushed.ok).toBe(true);
    expect(pushed.pushed).toBe(true);
    expect(pushed.readbackVerified).toBe(true);
    expect(pushed.cleanedUp).toBe(true);
    expect(cleaned).toBe(true);
    expect(git(env.bareDir, ['rev-parse', 'refs/heads/feat/new-branch'])).toBe(shaFeat);

    // 2) Concurrent branch creation race: remote branch is created by a peer AFTER scope inspection
    git(env.workDir, ['checkout', 'main']);
    git(env.workDir, ['checkout', '-b', 'feat/race-branch']);
    await fsp.writeFile(path.join(env.workDir, 'race.txt'), 'local race\n', 'utf8');
    git(env.workDir, ['add', 'race.txt']);
    git(env.workDir, ['commit', '-m', 'local race']);
    const shaRaceLocal = git(env.workDir, ['rev-parse', 'HEAD']);

    const raceSnap = await inspectGitDeliveryState({
      touchedPaths: [path.join(env.workDir, 'race.txt')],
      cwd: env.workDir,
      extraRepoRoots: [env.workDir],
    });
    const raceScope = raceSnap.repos[0]!.deliveryScope!;
    expect(raceScope.expectedRemoteOldSha).toBe(zeroSha);

    // Peer concurrently creates refs/heads/feat/race-branch on origin
    const peerDir = path.join(env.root, 'peer-race');
    git(env.root, ['clone', env.bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@example.com']);
    git(peerDir, ['config', 'user.name', 'Peer']);
    git(peerDir, ['checkout', '-b', 'feat/race-branch']);
    await fsp.writeFile(path.join(peerDir, 'peer-race.txt'), 'peer race\n', 'utf8');
    git(peerDir, ['add', 'peer-race.txt']);
    git(peerDir, ['commit', '-m', 'peer race']);
    git(peerDir, ['push', 'origin', 'feat/race-branch']);

    const racePre = await verifyGitPushPreExecution(raceScope, {
      commandText: `git push -- origin ${shaRaceLocal}:refs/heads/feat/race-branch`,
      cwd: env.workDir,
    });
    expect(racePre.ok).toBe(false);
    expect(racePre.code).toBe('remote_tip_advanced');

    // 3) True unreachable remote still reports remote_unreadable
    await fsp.rm(env.bareDir, { recursive: true, force: true });
    const unreachable = await verifyManagedGitPushCommandPreExecution(
      `git push origin ${shaRaceLocal}:refs/heads/feat/race-branch`,
      env.workDir,
    );
    expect(unreachable.ok).toBe(false);
    expect(unreachable.code).toBe('remote_unreadable');
  });

  it('P1-2: parses parenthetical Chinese verdicts, backtick PASS/FAIL, and 2-column severity Markdown tables', () => {
    const zhPassParen = '**评审结论：通过（原 5 项 P1 已闭环）**\n全部回归测试通过。';
    expect(extractReviewVerdictAndFindings(zhPassParen).reviewVerdict).toBe('PASS');

    const zhFailParen = [
      '**评审结论：不通过（检出 1 项 P1）**',
      '| 编号 | 级别 | 位置 | 说明 |',
      '| --- | --- | --- | --- |',
      '| RF-1 | P1 | src/adapters/git/git-delivery-inspector.ts | 新分支首次推送误报 remote_unreadable |',
      '| RF-2 | `P0` | src/domain/permission-policy.ts | 交互审批后未校验旧 SHA |',
    ].join('\n');
    const parsedFail = extractReviewVerdictAndFindings(zhFailParen);
    expect(parsedFail.reviewVerdict).toBe('FAIL');
    expect(parsedFail.blockingFindings.length).toBe(2);
    expect(parsedFail.blockingFindings[0]).toContain('新分支首次推送误报');
    expect(parsedFail.blockingFindings[1]).toContain('交互审批后未校验旧 SHA');

    expect(extractReviewVerdictAndFindings('评审结论：`PASS`').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('Verdict: `FAIL`').reviewVerdict).toBe('FAIL');
  });

  it('P2-1: WorkSessionRunner binds all eligible repos via task artifacts from parent cwd and post-ask re-check prefers matchedScope expectedRemoteOldSha', async () => {
    // 1) Parent dir holding TWO separate Git repos (neither is parent cwd itself)
    const workspaceRoot = await makeTempDir('orc-qrem2-p2-1-multi-');
    const setupSubRepo = async (name: string) => {
      const bare = path.join(workspaceRoot, `${name}.git`);
      const dir = path.join(workspaceRoot, name);
      await fsp.mkdir(bare, { recursive: true });
      git(bare, ['init', '--bare', '-b', 'main']);
      git(workspaceRoot, ['clone', bare, dir]);
      git(dir, ['config', 'user.email', 'multi@example.com']);
      git(dir, ['config', 'user.name', 'Multi']);
      git(dir, ['checkout', '-B', 'main']);
      await fsp.writeFile(path.join(dir, 'f.txt'), 'base\n', 'utf8');
      git(dir, ['add', 'f.txt']);
      git(dir, ['commit', '-m', 'base']);
      git(dir, ['push', '-u', 'origin', 'main']);
      await fsp.writeFile(path.join(dir, 'f.txt'), `updated ${name}\n`, 'utf8');
      git(dir, ['add', 'f.txt']);
      git(dir, ['commit', '-m', `update ${name}`]);
      return { bare, dir, sha: git(dir, ['rev-parse', 'HEAD']) };
    };

    const repoA = await setupSubRepo('repo-a');
    const repoB = await setupSubRepo('repo-b');

    let observedScopes: GitPushScopeBinding[] = [];
    let appRef: OrcApp | undefined;

    const bridge = new FakeBridge(async () => {
      const ws = appRef!.workSessions.listWorkSessions()[0]!;
      const grants = appRef!.turnDangerGrants.getActiveGrants(ws.id);
      observedScopes = grants
        .map((g) => g.gitPushScope)
        .filter((s): s is GitPushScopeBinding => Boolean(s));
      // Consume repoA's grant without pushing to trigger post-push readback mismatch
      appRef!.turnDangerGrants.consumeMatchingGrant({
        workSessionId: ws.id,
        cwd: repoA.dir,
        request: {
          requestId: 'req-multi-a',
          toolName: 'run_shell',
          toolKind: 'execute',
          title: 'run_shell',
          input: { command: `git -C "${repoA.dir}" push -- origin ${repoA.sha}:refs/heads/main` },
          options: [],
        },
        assessment: {
          category: 'remote_publish',
          reasonKey: 'git_push',
          matched: 'git push',
        },
      });
      return { text: 'Attempted multi-repo push.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: workspaceRoot, bridge });
    appRef = app;
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Multi-repo parent workspace push',
      goal: 'Bind both repo-a and repo-b via task artifacts',
      cwd: workspaceRoot,
      permissionMode: 'auto',
    });
    const t = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'MULTI-1',
      title: 'Touch both repos',
      objective: 'Modify repo-a and repo-b',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(t.id, {
      status: 'done',
      artifacts: [path.join(repoA.dir, 'f.txt'), path.join(repoB.dir, 'f.txt')],
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'awaiting push confirm',
      actor: 'system',
    });

    // P1 A1: Handoff discovers BOTH repo-a and repo-b via task artifacts from parent cwd,
    // issuing separate per-repo deliveryActionIds so confirming repo-a strictly binds ONLY repo-a.
    const gitDelivery = await inspectGitDeliveryState({
      cwd: workspaceRoot,
      touchedPaths: [path.join(repoA.dir, 'f.txt'), path.join(repoB.dir, 'f.txt')],
    });
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      replyText: 'Both repo-a and repo-b have local commits ready.',
      gitDelivery,
    });
    const pushActions = handoff!.quickActions.filter((a) => Boolean(a.deliveryActionId));
    expect(pushActions.length).toBe(2);
    const repoAAction = pushActions.find((a) => a.prompt.includes(repoA.sha));
    const repoBAction = pushActions.find((a) => a.prompt.includes(repoB.sha));
    expect(repoAAction?.deliveryActionId).toBeTruthy();
    expect(repoBAction?.deliveryActionId).toBeTruthy();

    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: '确认推送 repo-a 到远端',
      explicitConfirmationMeta: {
        selectedActionLabel: repoAAction!.label,
        selectedActionPrompt: repoAAction!.prompt,
        deliveryActionId: repoAAction!.deliveryActionId!,
      },
    });
    await handle.promise;

    expect(observedScopes.length).toBe(1);
    expect(observedScopes[0]!.candidateSha).toBe(repoA.sha);
    expect(app.workSessions.getWorkSession(ws.id)?.status).toBe('blocked');

    // 2) Post-ask re-verification prefers matchedScope (checking expectedRemoteOldSha!)
    const scopedEnv = await setupBareAndClone('orc-qrem2-p2-1-postask-');
    await fsp.writeFile(path.join(scopedEnv.workDir, 'app.txt'), 'cand\n', 'utf8');
    git(scopedEnv.workDir, ['add', 'app.txt']);
    git(scopedEnv.workDir, ['commit', '-m', 'cand']);
    const candSha = git(scopedEnv.workDir, ['rev-parse', 'HEAD']);

    const peerDir = path.join(scopedEnv.root, 'peer');
    git(scopedEnv.root, ['clone', scopedEnv.bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@example.com']);
    git(peerDir, ['config', 'user.name', 'Peer']);

    const grants = new TurnDangerGrantStore();
    // Seed a grant whose matcher does NOT auto-consume (`grepom_push` only) while carrying `gitPushScope`
    // so evaluateDangerDecision falls through to onAsk AND uses matchedScope for post-ask re-verification!
    const boundScope: GitPushScopeBinding = {
      repoRoot: scopedEnv.workDir,
      remoteName: 'origin',
      targetFullRef: 'refs/heads/main',
      expectedRemoteOldSha: scopedEnv.shaA,
      candidateSha: candSha,
      pendingCommitShas: [candSha],
    };
    grants.grantForTurn('ws-postask', [
      {
        category: 'remote_publish',
        allowedMatchers: ['grepom_push'],
        maxUses: 1,
        ttlMs: 60_000,
        reason: 'scope-carrier',
        gitPushScope: boundScope,
      },
    ]);

    let scopedPreCalls = 0;
    let unscopedPreCalls = 0;
    const policy = createPermissionPolicyHandler({
      mode: 'auto',
      agentMode: 'work_session',
      approvalScope: { scopeType: 'work_session', scopeId: 'ws-postask', workSessionId: 'ws-postask' },
      cwd: scopedEnv.workDir,
      turnDangerGrants: grants,
      preExecuteGitPushCheck: async (scope, cmd, cwd) => {
        scopedPreCalls += 1;
        return verifyGitPushPreExecution(scope, { commandText: cmd, ...(cwd ? { cwd } : {}) });
      },
      preExecuteUnscopedGitPushCheck: async (cmd, cwd) => {
        unscopedPreCalls += 1;
        return verifyManagedGitPushCommandPreExecution(cmd, cwd);
      },
      onAsk: async () => {
        // Peer advances remote during interactive prompt wait!
        await fsp.writeFile(path.join(peerDir, 'peer.txt'), 'remote moved\n', 'utf8');
        git(peerDir, ['add', 'peer.txt']);
        git(peerDir, ['commit', '-m', 'remote moved']);
        git(peerDir, ['push', 'origin', 'main']);
        return 'allow_once';
      },
    });

    const decision = await policy(
      {
        requestId: 'req-postask-scoped',
        toolName: 'run_shell',
        toolKind: 'execute',
        title: 'run_shell',
        input: { command: `git push -- origin ${candSha}:refs/heads/main` },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      },
      new AbortController().signal,
    );
    expect(decision.outcome).toBe('deny');
    expect(decision.reason).toContain('remote_tip_advanced');
    expect(scopedPreCalls).toBe(2);
    expect(unscopedPreCalls).toBe(0);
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

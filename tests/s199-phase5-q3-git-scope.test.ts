import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExactGitPushCommand,
  buildGitDeliveryQuickActions,
  executeScopedGitPush,
  inspectGitDeliveryState,
  matchesGitPushScopeBinding,
  parseManagedGitPushCommand,
  verifyGitPushPostReadback,
  verifyGitPushPreExecution,
  type GitPushScopeBinding,
} from '../src/adapters/git/git-delivery-inspector.js';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import {
  evaluateIpcPluginPermission,
  TurnDangerGrantStore,
} from '../src/domain/permission-policy.js';

const tempDirs: string[] = [];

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
  git(workDir, ['config', 'user.email', 'q3@example.com']);
  git(workDir, ['config', 'user.name', 'Q3 Tester']);
  git(workDir, ['checkout', '-B', 'main']);
  await fsp.writeFile(path.join(workDir, 'app.txt'), 'baseline A\n', 'utf8');
  git(workDir, ['add', 'app.txt']);
  git(workDir, ['commit', '-m', 'baseline A']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  const shaA = git(workDir, ['rev-parse', 'HEAD']);
  return { root, bareDir, workDir, shaA };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-199 Phase 5 Q3 (G3): managed Git push parser & scope binding', () => {
  it('enforces single pinned 40-char SHA ordinary fast-forward push and rejects floating refs, force flags, and compound shell', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);
    const scope: GitPushScopeBinding = {
      repoRoot: '/tmp/synthetic-repo',
      repoName: 'synthetic-repo',
      remoteName: 'origin',
      targetFullRef: 'refs/heads/main',
      expectedRemoteOldSha: shaA,
      candidateSha: shaB,
      pendingCommitShas: [shaB],
      verificationBasis: 'vitest 42/42 passed',
    };

    const exactCmd = buildExactGitPushCommand(scope);
    expect(exactCmd).toBe(`git push -- origin ${shaB}:refs/heads/main`);
    expect(parseManagedGitPushCommand(exactCmd).valid).toBe(true);
    expect(matchesGitPushScopeBinding(exactCmd, scope).matched).toBe(true);

    // Floating branch / HEAD pushes strictly forbidden
    expect(matchesGitPushScopeBinding('git push origin main', scope)).toMatchObject({
      matched: false,
      code: 'floating_ref_push_forbidden',
    });
    expect(matchesGitPushScopeBinding('git push origin HEAD:refs/heads/main', scope)).toMatchObject({
      matched: false,
      code: 'floating_ref_push_forbidden',
    });
    expect(matchesGitPushScopeBinding(`git push origin ${shaB}:main`, scope)).toMatchObject({
      matched: false,
      code: 'floating_ref_push_forbidden',
    });

    // Force / destructive pushes strictly forbidden
    expect(
      matchesGitPushScopeBinding(`git push --force origin ${shaB}:refs/heads/main`, scope),
    ).toMatchObject({ matched: false, code: 'force_push_forbidden' });
    expect(
      matchesGitPushScopeBinding(`git push --force-with-lease origin ${shaB}:refs/heads/main`, scope),
    ).toMatchObject({ matched: false, code: 'force_push_forbidden' });
    expect(
      matchesGitPushScopeBinding(`git push origin +${shaB}:refs/heads/main`, scope),
    ).toMatchObject({ matched: false, code: 'force_push_forbidden' });

    // Compound shell commands strictly forbidden for auto-authorization
    expect(
      matchesGitPushScopeBinding(
        `git push origin ${shaB}:refs/heads/main && git branch -d feature`,
        scope,
      ),
    ).toMatchObject({ matched: false, code: 'compound_shell_not_allowed' });

    // Wrong commit SHA C or wrong remote rejected
    expect(
      matchesGitPushScopeBinding(`git push origin ${shaC}:refs/heads/main`, scope),
    ).toMatchObject({ matched: false, code: 'push_scope_mismatch' });
    expect(
      matchesGitPushScopeBinding(`git push upstream ${shaB}:refs/heads/main`, scope),
    ).toMatchObject({ matched: false, code: 'push_scope_mismatch' });
  });
});

describe('S-199 Phase 5 Q3 (G3): local bare-repo end-to-end drift, conflict, readback & permission enforcement', () => {
  it('baseline A -> verified candidate B -> concurrent local branch advance to C: blocks floating/C/force/compound pushes, allows ONLY exact B without leaking C, and runs cleanup only after readback', async () => {
    const { bareDir, workDir, shaA } = await setupBareAndClone('orc-s199-q3-abc-');

    // Create verified candidate commit B
    const appFile = path.join(workDir, 'app.txt');
    await fsp.writeFile(appFile, 'baseline A\ncandidate B\n', 'utf8');
    git(workDir, ['add', 'app.txt']);
    git(workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(workDir, ['rev-parse', 'HEAD']);

    // Inspect delivery state at candidate B
    const snapshot = await inspectGitDeliveryState({
      touchedPaths: [appFile],
      cwd: workDir,
    });
    expect(snapshot.hasPendingDelivery).toBe(true);
    expect(snapshot.repos).toHaveLength(1);
    const repo = snapshot.repos[0]!;
    expect(repo.remoteName).toBe('origin');
    expect(repo.targetFullRef).toBe('refs/heads/main');
    expect(repo.expectedRemoteOldSha).toBe(shaA);
    expect(repo.candidateSha).toBe(shaB);
    expect(repo.pendingCommitShas).toEqual([shaB]);
    expect(repo.remoteReadable).toBe(true);
    expect(repo.hasConflicts).toBe(false);
    expect(repo.worktreeMatchesCandidate).toBe(true);
    expect(repo.deliveryScope).toBeDefined();

    // Quick actions display exact scope & pinned command without leaking bareDir path/URL
    const actions = buildGitDeliveryQuickActions(snapshot, {
      verificationBasis: 'vitest 100/100 passed on B',
    });
    expect(actions[0]?.prompt).toContain(shaB);
    expect(actions[0]?.prompt).toContain('refs/heads/main');
    expect(actions[0]?.prompt).not.toContain(bareDir);

    const scopeB: GitPushScopeBinding = {
      ...repo.deliveryScope!,
      verificationBasis: 'vitest 100/100 passed on B',
    };

    // Simulate another concurrent session advancing local `main` to unverified commit C!
    await fsp.writeFile(path.join(workDir, 'concurrent-other-session.txt'), 'unverified C\n', 'utf8');
    git(workDir, ['add', 'concurrent-other-session.txt']);
    git(workDir, ['commit', '-m', 'concurrent commit C']);
    const shaC = git(workDir, ['rev-parse', 'HEAD']);
    expect(shaC).not.toBe(shaB);

    // Wire real HarnixBridge permission handler with exact-object TurnDangerGrant for scopeB
    const grants = new TurnDangerGrantStore();
    grants.grantForTurn('wses_q3_abc', {
      category: 'remote_publish',
      allowedMatchers: ['git_push'],
      maxUses: 1,
      gitPushScope: scopeB,
    });
    let askCalled = 0;
    const permHandler = buildPermissionHandler({
      mode: 'auto',
      cwd: workDir,
      dangerGuard: true,
      approvalScope: { workSessionId: 'wses_q3_abc' },
      turnDangerGrants: grants,
      onAsk: async () => {
        askCalled += 1;
        return 'allow_once';
      },
    });
    const sig = new AbortController().signal;

    // Floating `git push origin main` -> DENIED (never leaks C!)
    const floatingDec = await permHandler(
      {
        requestId: 'r_float',
        toolName: 'run_command',
        toolKind: 'execute',
        title: 'git push origin main',
        input: { command: 'git push origin main' },
      },
      sig,
    );
    expect(floatingDec.outcome).toBe('deny');
    expect(floatingDec.reason).toContain('git_push_scope_violation');

    // Pushing unverified commit C -> DENIED!
    const commitCDec = await permHandler(
      {
        requestId: 'r_c',
        toolName: 'run_command',
        toolKind: 'execute',
        title: `git push origin ${shaC}:refs/heads/main`,
        input: { command: `git push origin ${shaC}:refs/heads/main` },
      },
      sig,
    );
    expect(commitCDec.outcome).toBe('deny');
    expect(commitCDec.reason).toContain('git_push_scope_violation');

    // Force push or compound shell -> DENIED!
    const forceDec = await permHandler(
      {
        requestId: 'r_force',
        toolName: 'run_command',
        toolKind: 'execute',
        title: `git push --force origin ${shaB}:refs/heads/main`,
        input: { command: `git push --force origin ${shaB}:refs/heads/main` },
      },
      sig,
    );
    expect(forceDec.outcome).toBe('deny');

    const compoundDec = await permHandler(
      {
        requestId: 'r_compound',
        toolName: 'run_command',
        toolKind: 'execute',
        title: `git push origin ${shaB}:refs/heads/main && echo done`,
        input: { command: `git push origin ${shaB}:refs/heads/main && echo done` },
      },
      sig,
    );
    expect(compoundDec.outcome).toBe('deny');
    expect(askCalled).toBe(0);

    // Exact verified push for B -> ALLOWED via live pre-execution check!
    const exactCmd = buildExactGitPushCommand(scopeB);
    const exactDec = await permHandler(
      {
        requestId: 'r_exact',
        toolName: 'run_command',
        toolKind: 'execute',
        title: exactCmd,
        input: { command: exactCmd },
      },
      sig,
    );
    expect(exactDec.outcome).toBe('allow');

    // Execute scoped push: pushes ONLY B (remote becomes B, C is NOT leaked!), readback passes, cleanup runs after readback
    const events: string[] = [];
    const execRes = await executeScopedGitPush(scopeB, {
      commandText: exactCmd,
      onCleanup: async () => {
        events.push('cleanup');
      },
    });
    expect(execRes.ok).toBe(true);
    expect(execRes.pushed).toBe(true);
    expect(execRes.readbackVerified).toBe(true);
    expect(execRes.cleanedUp).toBe(true);
    expect(events).toEqual(['cleanup']);

    // Verify bare repo tip is strictly B (NOT C!)
    const remoteTip = git(bareDir, ['rev-parse', 'refs/heads/main']);
    expect(remoteTip).toBe(shaB);
    expect(remoteTip).not.toBe(shaC);
  });

  it('blocks push and preserves workspace when remote advances A -> D, rejects unverified merge E until re-verified, and succeeds after re-verification', async () => {
    const { root, bareDir, workDir, shaA } = await setupBareAndClone('orc-s199-q3-remote-d-');

    // Local candidate B
    await fsp.writeFile(path.join(workDir, 'b.txt'), 'candidate B\n', 'utf8');
    git(workDir, ['add', 'b.txt']);
    git(workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(workDir, ['rev-parse', 'HEAD']);

    const scopeB: GitPushScopeBinding = {
      repoRoot: workDir,
      remoteName: 'origin',
      targetFullRef: 'refs/heads/main',
      expectedRemoteOldSha: shaA,
      candidateSha: shaB,
      pendingCommitShas: [shaB],
    };

    // Another clone advances remote A -> D
    const peerDir = path.join(root, 'peer');
    git(root, ['clone', bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@example.com']);
    git(peerDir, ['config', 'user.name', 'Peer']);
    await fsp.writeFile(path.join(peerDir, 'd.txt'), 'remote D\n', 'utf8');
    git(peerDir, ['add', 'd.txt']);
    git(peerDir, ['commit', '-m', 'remote D']);
    git(peerDir, ['push', 'origin', 'HEAD:refs/heads/main']);
    const shaD = git(bareDir, ['rev-parse', 'refs/heads/main']);
    expect(shaD).not.toBe(shaA);

    // Pre-execution check & permission handler MUST detect remote tip drift A -> D and STOP!
    let cleanupRan = false;
    const failedExec = await executeScopedGitPush(scopeB, {
      onCleanup: async () => {
        cleanupRan = true;
      },
    });
    expect(failedExec.ok).toBe(false);
    expect(failedExec.pushed).toBe(false);
    expect(failedExec.cleanedUp).toBe(false);
    expect(failedExec.shouldPreserveWorkspace).toBe(true);
    expect(failedExec.autoRetryForbidden).toBe(true);
    expect(failedExec.preCheck.ok).toBe(false);
    if (!failedExec.preCheck.ok) {
      expect(failedExec.preCheck.code).toBe('remote_tip_advanced');
      expect(failedExec.preCheck.actualRemoteSha).toBe(shaD);
    }
    expect(cleanupRan).toBe(false);

    // HarnixBridge permission handler ALSO denies before execution when remote drifted
    const grants = new TurnDangerGrantStore();
    grants.grantForTurn('wses_q3_d', {
      category: 'remote_publish',
      allowedMatchers: ['git_push'],
      maxUses: 1,
      gitPushScope: scopeB,
    });
    const permHandler = buildPermissionHandler({
      mode: 'auto',
      cwd: workDir,
      dangerGuard: true,
      approvalScope: { workSessionId: 'wses_q3_d' },
      turnDangerGrants: grants,
    });
    const preDeny = await permHandler(
      {
        requestId: 'r_drift',
        toolName: 'run_command',
        toolKind: 'execute',
        title: buildExactGitPushCommand(scopeB),
        input: { command: buildExactGitPushCommand(scopeB) },
      },
      new AbortController().signal,
    );
    expect(preDeny.outcome).toBe('deny');
    expect(preDeny.reason).toContain('git_push_precheck_failed:remote_tip_advanced');

    // Merge remote D into local branch -> produces new tree / commit E
    git(workDir, ['fetch', 'origin']);
    git(workDir, ['merge', '--no-edit', 'origin/main']);
    const shaE = git(workDir, ['rev-parse', 'HEAD']);
    expect(shaE).not.toBe(shaB);

    // Old scopeB rejects pushing E until re-verified!
    expect(
      (await verifyGitPushPreExecution(scopeB, { commandText: `git push -- origin ${shaE}:refs/heads/main` })).ok,
    ).toBe(false);

    // Re-inspect & re-verify on new merge commit E -> exact push succeeds & readback matches E!
    const refreshed = await inspectGitDeliveryState({
      touchedPaths: [path.join(workDir, 'b.txt')],
      cwd: workDir,
    });
    const scopeE = refreshed.repos[0]!.deliveryScope!;
    expect(scopeE.expectedRemoteOldSha).toBe(shaD);
    expect(scopeE.candidateSha).toBe(shaE);

    const execE = await executeScopedGitPush(scopeE);
    expect(execE.ok).toBe(true);
    expect(execE.readbackVerified).toBe(true);
    expect(git(bareDir, ['rev-parse', 'refs/heads/main'])).toBe(shaE);
  });

  it('blocks push and preserves workspace on remote_unreadable, merge_conflict_detected, dirty/untracked files, and readback mismatch', async () => {
    const { root, bareDir, workDir, shaA } = await setupBareAndClone('orc-s199-q3-failures-');

    await fsp.writeFile(path.join(workDir, 'app.txt'), 'local edit B\n', 'utf8');
    git(workDir, ['add', 'app.txt']);
    git(workDir, ['commit', '-m', 'local edit B']);
    const shaB = git(workDir, ['rev-parse', 'HEAD']);

    const scopeB: GitPushScopeBinding = {
      repoRoot: workDir,
      remoteName: 'origin',
      targetFullRef: 'refs/heads/main',
      expectedRemoteOldSha: shaA,
      candidateSha: shaB,
      pendingCommitShas: [shaB],
    };

    // 1) Untracked file in workspace -> worktree_dirty_or_untracked
    const untracked = path.join(workDir, 'stray.tmp');
    await fsp.writeFile(untracked, 'untracked\n', 'utf8');
    const dirtyPre = await verifyGitPushPreExecution(scopeB);
    expect(dirtyPre.ok).toBe(false);
    if (!dirtyPre.ok) {
      expect(dirtyPre.code).toBe('worktree_dirty_or_untracked');
      expect(dirtyPre.shouldPreserveWorkspace).toBe(true);
    }
    await fsp.rm(untracked);

    // 2) Remote query failure -> remote_unreadable (via IPC permission pre-check as well)
    git(workDir, ['remote', 'set-url', 'origin', path.join(root, 'does-not-exist.git')]);
    const unreadablePre = await verifyGitPushPreExecution(scopeB);
    expect(unreadablePre.ok).toBe(false);
    if (!unreadablePre.ok) {
      expect(unreadablePre.code).toBe('remote_unreadable');
    }

    const ipcGrants = new TurnDangerGrantStore();
    ipcGrants.grantForTurn('wses_q3_ipc', {
      category: 'remote_publish',
      allowedMatchers: ['git_push'],
      maxUses: 1,
      gitPushScope: scopeB,
    });
    const ipcDecision = await evaluateIpcPluginPermission({
      toolName: 'run_command',
      toolTier: 'side_effect',
      args: { command: buildExactGitPushCommand(scopeB) },
      permissionMode: 'auto',
      agentMode: 'work_session',
      cwd: workDir,
      approvalScope: { workSessionId: 'wses_q3_ipc' },
      turnDangerGrants: ipcGrants,
      preExecuteGitPushCheck: (s, cmd, cwd) =>
        verifyGitPushPreExecution(s, { commandText: cmd, ...(cwd ? { cwd } : {}) }),
    });
    expect(ipcDecision.allowed).toBe(false);
    expect(ipcDecision.policyReason).toContain('git_push_precheck_failed:remote_unreadable');

    // Restore valid remote URL and create a real merge conflict
    git(workDir, ['remote', 'set-url', 'origin', bareDir]);
    const peerDir = path.join(root, 'peer-conflict');
    git(root, ['clone', bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@example.com']);
    git(peerDir, ['config', 'user.name', 'Peer']);
    await fsp.writeFile(path.join(peerDir, 'app.txt'), 'conflicting remote change D\n', 'utf8');
    git(peerDir, ['add', 'app.txt']);
    git(peerDir, ['commit', '-m', 'conflicting D']);
    git(peerDir, ['push', 'origin', 'HEAD:refs/heads/main']);

    // Post-push readback check detects mismatch when remote tip is D instead of B
    const badReadback = await verifyGitPushPostReadback(scopeB);
    expect(badReadback.ok).toBe(false);
    if (!badReadback.ok) {
      expect(badReadback.code).toBe('remote_readback_mismatch');
      expect(badReadback.canProceedToCleanup).toBe(false);
    }

    // Trigger merge conflict in workDir
    git(workDir, ['fetch', 'origin']);
    let mergeFailed = false;
    try {
      git(workDir, ['merge', 'origin/main']);
    } catch {
      mergeFailed = true;
    }
    expect(mergeFailed).toBe(true);

    const conflictSnap = await inspectGitDeliveryState({
      touchedPaths: [path.join(workDir, 'app.txt')],
      cwd: workDir,
    });
    expect(conflictSnap.repos[0]?.hasConflicts).toBe(true);
    expect(conflictSnap.repos[0]?.worktreeMatchesCandidate).toBe(false);

    let cleanupRan = false;
    const conflictExec = await executeScopedGitPush(scopeB, {
      onCleanup: async () => {
        cleanupRan = true;
      },
    });
    expect(conflictExec.ok).toBe(false);
    expect(conflictExec.cleanedUp).toBe(false);
    expect(conflictExec.shouldPreserveWorkspace).toBe(true);
    if (!conflictExec.preCheck.ok) {
      expect(conflictExec.preCheck.code).toBe('merge_conflict_detected');
    }
    expect(cleanupRan).toBe(false);
  });
});

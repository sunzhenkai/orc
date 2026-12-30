import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExactGitPushCommand,
  buildGitDeliveryQuickActions,
  executeScopedGitPush,
  extractTouchedPathsFromRunEvents,
  inspectGitDeliveryState,
  matchesGitPushScopeBinding,
  parseManagedGitPushCommand,
  verifyGitPushPostReadback,
  verifyGitPushPreExecution,
  type GitPushScopeBinding,
} from '../src/adapters/git/git-delivery-inspector.js';
import {
  buildPermissionHandler,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  evaluateIpcPluginPermission,
  TurnDangerGrantStore,
} from '../src/domain/permission-policy.js';
import { BUILT_IN_ROLE_SPECS } from '../src/domain/roles.js';
import { buildDeliveryWrapupProtocolLines } from '../src/domain/work-session-presets.js';
import { FakeBridge } from './helpers/fake-bridge.js';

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

describe('S-208 regression: Markdown link path resolution, nested sub-repo push scope binding, multi-line artifacts & helper push discipline', () => {
  it('resolves Markdown file:// links, line anchors, and annotations to nested sub-repo while ignoring external URLs and deleted worktrees', async () => {
    const root = await makeTempDir('orc-s208-md-links-');
    // Outer meta-workspace repo (like ~/projects) with its own bare remote and linked session worktree
    const metaBare = path.join(root, 'meta-origin.git');
    const metaDir = path.join(root, 'code');
    await fsp.mkdir(metaBare, { recursive: true });
    git(metaBare, ['init', '--bare', '-b', 'main']);
    git(root, ['clone', metaBare, metaDir]);
    git(metaDir, ['config', 'user.email', 's208@example.com']);
    git(metaDir, ['config', 'user.name', 'S208']);
    await fsp.writeFile(path.join(metaDir, 'README.md'), '# meta\n', 'utf8');
    git(metaDir, ['add', 'README.md']);
    git(metaDir, ['commit', '-m', 'init meta']);
    git(metaDir, ['push', '-u', 'origin', 'main']);

    const sessionWt = path.join(metaDir, '.worktrees', 's-208-session');
    await fsp.mkdir(path.dirname(sessionWt), { recursive: true });
    git(metaDir, ['worktree', 'add', '-b', 'session/s-208', sessionWt, 'main']);

    // Nested sub-repo (like ~/projects/orc)
    const subBare = path.join(root, 'orc-origin.git');
    const subDir = path.join(metaDir, 'repos', 'github', 'sunzhenkai', 'orc');
    await fsp.mkdir(subBare, { recursive: true });
    await fsp.mkdir(path.dirname(subDir), { recursive: true });
    git(subBare, ['init', '--bare', '-b', 'main']);
    git(path.dirname(subDir), ['clone', subBare, subDir]);
    git(subDir, ['config', 'user.email', 's208@example.com']);
    git(subDir, ['config', 'user.name', 'S208']);
    await fsp.mkdir(path.join(subDir, 'src', 'cli'), { recursive: true });
    const fileA = path.join(subDir, 'src', 'cli', 'mission-strip.ts');
    const fileB = path.join(subDir, 'src', 'cli', 'tui.ts');
    await fsp.writeFile(fileA, 'export const v = 1;\n', 'utf8');
    await fsp.writeFile(fileB, 'export const t = 1;\n', 'utf8');
    git(subDir, ['add', '.']);
    git(subDir, ['commit', '-m', 'init orc']);
    git(subDir, ['push', '-u', 'origin', 'main']);
    const shaA = git(subDir, ['rev-parse', 'HEAD']);

    // Simulate T2-FIX editing in a sub-repo worktree, then T4-LOCAL-DELIVER merging to main & removing sub-repo worktree
    const subWt = path.join(metaDir, 'worktrees', 's-208', 'orc');
    await fsp.mkdir(path.dirname(subWt), { recursive: true });
    git(subDir, ['worktree', 'add', '-b', 'fix/s208', subWt, 'main']);
    const wtFileA = path.join(subWt, 'src', 'cli', 'mission-strip.ts');
    await fsp.writeFile(wtFileA, 'export const v = 2;\n', 'utf8');
    git(subWt, ['add', 'src/cli/mission-strip.ts']);
    git(subWt, ['commit', '-m', 'fix(tui): s208']);
    const shaB = git(subWt, ['rev-parse', 'HEAD']);
    git(subDir, ['merge', '--ff-only', 'fix/s208']);
    git(subDir, ['worktree', 'remove', subWt]);
    await fsp.rmdir(path.dirname(subWt));

    // Exact S-208-style artifacts: deleted worktree + Markdown file:// links + line anchors + external URL
    const snapshot = await inspectGitDeliveryState({
      cwd: metaDir,
      extraRepoRoots: [sessionWt],
      touchedPaths: [
        `[${wtFileA}](file://${wtFileA})`,
        wtFileA,
        `[mission-strip.ts](file://${fileA}#L1-L2)`,
        `[tui.ts](${fileB})`,
        `\`${fileA}:1\`（已修改）`,
        '[PR #374](https://github.com/sunzhenkai/orc/pull/374)',
        'src/cli/mission-strip.ts',
      ],
    });

    const subRepo = snapshot.repos.find((r) => r.repoRoot === path.resolve(subDir));
    expect(subRepo).toBeDefined();
    expect(subRepo!.aheadCount).toBe(1);
    expect(subRepo!.candidateSha).toBe(shaB);
    expect(subRepo!.expectedRemoteOldSha).toBe(shaA);
    expect(subRepo!.pendingCommitShas).toEqual([shaB]);
    expect(subRepo!.deliveryScope?.repoRoot).toBe(path.resolve(subDir));

    // Standalone exact push via `git -C <subDir>` matches scope; compound & floating pushes remain denied
    const standaloneCmd = `git -C ${subDir} push origin ${shaB}:refs/heads/main`;
    expect(
      matchesGitPushScopeBinding(standaloneCmd, subRepo!.deliveryScope!, { cwd: sessionWt }),
    ).toMatchObject({ matched: true });
    expect(
      matchesGitPushScopeBinding(
        `${standaloneCmd} && git -C ${subDir} status -sb`,
        subRepo!.deliveryScope!,
        { cwd: sessionWt },
      ),
    ).toMatchObject({ matched: false, code: 'compound_shell_not_allowed' });
    expect(
      matchesGitPushScopeBinding(`git -C ${subDir} push origin main`, subRepo!.deliveryScope!, {
        cwd: sessionWt,
      }),
    ).toMatchObject({ matched: false, code: 'floating_ref_push_forbidden' });
  });

  it('binds WorkSession turn gitPushScope to the nested sub-repo on push confirmation (S-208 task Markdown artifacts & direct handoff/run-event artifacts)', async () => {
    const root = await makeTempDir('orc-s208-runner-');
    const orcHome = path.join(root, 'orc-home');
    const metaBare = path.join(root, 'meta.git');
    const metaDir = path.join(root, 'code');
    await fsp.mkdir(metaBare, { recursive: true });
    git(metaBare, ['init', '--bare', '-b', 'main']);
    git(root, ['clone', metaBare, metaDir]);
    git(metaDir, ['config', 'user.email', 's208@example.com']);
    git(metaDir, ['config', 'user.name', 'S208']);
    await fsp.writeFile(path.join(metaDir, 'README.md'), '# meta\n', 'utf8');
    git(metaDir, ['add', 'README.md']);
    git(metaDir, ['commit', '-m', 'init meta']);
    git(metaDir, ['push', '-u', 'origin', 'main']);

    const subBare = path.join(root, 'sub.git');
    const subDir = path.join(metaDir, 'repos', 'orc');
    await fsp.mkdir(subBare, { recursive: true });
    await fsp.mkdir(path.dirname(subDir), { recursive: true });
    git(subBare, ['init', '--bare', '-b', 'main']);
    git(path.dirname(subDir), ['clone', subBare, subDir]);
    git(subDir, ['config', 'user.email', 's208@example.com']);
    git(subDir, ['config', 'user.name', 'S208']);
    const subFile = path.join(subDir, 'src', 'index.ts');
    await fsp.mkdir(path.dirname(subFile), { recursive: true });
    await fsp.writeFile(subFile, 'export const a = 1;\n', 'utf8');
    git(subDir, ['add', '.']);
    git(subDir, ['commit', '-m', 'init sub']);
    git(subDir, ['push', '-u', 'origin', 'main']);

    // Local unpushed commit in nested sub-repo
    await fsp.writeFile(subFile, 'export const a = 2;\n', 'utf8');
    git(subDir, ['add', '.']);
    git(subDir, ['commit', '-m', 'fix: s208 subrepo commit']);
    const shaB = git(subDir, ['rev-parse', 'HEAD']);

    let capturedScopes: readonly GitPushScopeBinding[] = [];
    let standaloneDecision: { outcome: string; reason?: string } | undefined;
    let compoundDecision: { outcome: string; reason?: string } | undefined;
    let activeWsId = '';
    let appRef: ReturnType<typeof createOrcApp> | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (activeWsId && req.input.includes('确认推送')) {
        capturedScopes = appRef!.turnDangerGrants.getActiveGitPushScopes(activeWsId);
        const permHandler = buildPermissionHandler({
          mode: 'auto',
          agentMode: 'task_worker',
          cwd: req.cwd,
          dangerGuard: true,
          approvalScope: { workSessionId: activeWsId },
          turnDangerGrants: appRef!.turnDangerGrants,
        });
        const sig = new AbortController().signal;
        compoundDecision = await permHandler(
          {
            requestId: 'req_compound',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'compound push',
            input: {
              command: `git -C ${subDir} push origin ${shaB}:refs/heads/main && git -C ${subDir} status -sb`,
            },
          },
          sig,
        );
        standaloneDecision = await permHandler(
          {
            requestId: 'req_standalone',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'standalone push',
            input: {
              command: `git -C ${subDir} push origin ${shaB}:refs/heads/main`,
            },
          },
          sig,
        );
      }
      return { text: '已核验推送授权。' };
    });

    const app = createOrcApp({ orcHome, bridge });
    appRef = app;
    try {
      app.agents.addProvider({
        id: 'mock-openai',
        name: 'Mock OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        defaultModel: 'mock-model',
        models: ['mock-model'],
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: 'S-208 repro',
        goal: 'Fix sub-repo and push',
        cwd: metaDir,
        useWorktree: true,
        preset: 'fix',
      });
      app.workSessions.transitionWorkSession(ws.id, 'waiting', {
        reason: 'awaiting push confirmation',
        actor: 'agent',
      });

      // Seed T4 task with Markdown file:// link artifact (matching S-208 DB record)
      const t4 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T4-LOCAL-DELIVER',
        title: 'Local deliver',
        status: 'done',
      });
      const t4Artifacts = [`[index.ts](file://${subFile})`, 'src/index.ts'];
      app.store.updateSessionTask(t4.id, {
        artifacts: t4Artifacts,
      });

      const snapCaseA = await inspectGitDeliveryState({
        cwd: metaDir,
        touchedPaths: t4Artifacts,
        extraRepoRoots: ws.worktree ? [ws.worktree.worktreePath] : [],
      });
      const subRepoCaseA = snapCaseA.repos.find((r) => r.repoRoot === path.resolve(subDir));
      expect(subRepoCaseA?.deliveryScope).toBeDefined();
      const actionCaseA = app.deliveryActions.registerAction({
        workSessionId: ws.id,
        repoRoot: subRepoCaseA!.repoRoot,
        scope: subRepoCaseA!.deliveryScope!,
      });

      activeWsId = ws.id;
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: '选 1：确认推送 orc 的提交到 origin/main',
        explicitConfirmationMeta: {
          selectedActionLabel: '推送到远端',
          selectedActionPrompt: '密钥扫描并将 orc 的提交推送到 origin/main',
          deliveryActionId: actionCaseA.actionId,
        },
      }).promise;

      // Must bind to the nested sub-repo with unpushed commits (not the untouched outer meta worktree)
      expect(capturedScopes.map((s) => s.repoRoot)).toEqual([path.resolve(subDir)]);
      expect(capturedScopes[0]?.candidateSha).toBe(shaB);
      expect(compoundDecision?.outcome).toBe('deny');
      expect(compoundDecision?.reason).toContain('compound_shell_not_allowed');
      expect(standaloneDecision?.outcome).toBe('allow');

      // Case B: single-layer session with NO SessionTasks — recovers nested sub-repo from prior run events
      const wsQuick = app.workSessions.createWorkSession({
        title: 'Quick sub-repo push',
        goal: 'Edit sub-repo directly and push',
        cwd: metaDir,
        useWorktree: true,
        preset: 'quick',
      });
      const priorRun = app.store.createRun({
        sessionId: wsQuick.transcriptSessionId,
        workSessionId: wsQuick.id,
        harnessKind: 'native',
        agentRef: 'native:mock-openai',
      });
      app.store.appendRunEvent(priorRun.id, 'tool.started', {
        toolName: 'edit_file',
        input: { Path: subFile },
      });
      app.store.finishRun(priorRun.id, { status: 'completed' });
      app.workSessions.transitionWorkSession(wsQuick.id, 'waiting', {
        reason: 'awaiting push confirmation',
        actor: 'agent',
      });

      const snapCaseB = await inspectGitDeliveryState({
        cwd: metaDir,
        touchedPaths: extractTouchedPathsFromRunEvents(
          app.store.listRunEvents(priorRun.id),
          metaDir,
        ),
        extraRepoRoots: wsQuick.worktree ? [wsQuick.worktree.worktreePath] : [],
      });
      const subRepoCaseB = snapCaseB.repos.find((r) => r.repoRoot === path.resolve(subDir));
      expect(subRepoCaseB?.deliveryScope).toBeDefined();
      const actionCaseB = app.deliveryActions.registerAction({
        workSessionId: wsQuick.id,
        repoRoot: subRepoCaseB!.repoRoot,
        scope: subRepoCaseB!.deliveryScope!,
      });

      capturedScopes = [];
      standaloneDecision = undefined;
      activeWsId = wsQuick.id;
      await app.workSessionRunner.dispatchTurn({
        sessionRef: wsQuick.id,
        input: '选 1：确认推送到 origin/main',
        explicitConfirmationMeta: {
          selectedActionLabel: '推送到远端',
          selectedActionPrompt: '推送到远端',
          deliveryActionId: actionCaseB.actionId,
        },
      }).promise;

      expect(capturedScopes.map((s) => s.repoRoot)).toEqual([path.resolve(subDir)]);
      expect(standaloneDecision?.outcome).toBe('allow');
    } finally {
      app.close();
    }
  });

  it('captures all lines (including long Markdown links >180 chars) from multi-line ## Artifacts blocks in SessionTaskService', async () => {
    const root = await makeTempDir('orc-s208-multiline-art-');
    const orcHome = path.join(root, 'orc-home');
    const longDir = path.join(
      root,
      'very-long-workspace-prefix',
      'repos',
      'github',
      'sunzhenkai',
      'orc',
      'tests',
    );
    await fsp.mkdir(longDir, { recursive: true });
    const file1 = path.join(longDir, 'mission-strip.ts');
    const file2 = path.join(longDir, 's136-mission-strip-todos-visibility-regression.test.ts');
    await fsp.writeFile(file1, 'export const x = 1;\n', 'utf8');
    await fsp.writeFile(file2, 'export const y = 2;\n', 'utf8');

    const longMdLink2 = `[${file2}](file://${file2})`;
    expect(longMdLink2.length).toBeGreaterThan(180);

    const bridge = new FakeBridge(async () => ({
      text: [
        '## Summary',
        'Updated two files cleanly.',
        '',
        '## Artifacts',
        `- [mission-strip.ts](file://${file1})`,
        `- ${longMdLink2}`,
      ].join('\n'),
    }));

    const app = createOrcApp({ orcHome, bridge });
    try {
      app.agents.addProvider({
        id: 'mock-openai',
        name: 'Mock OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        defaultModel: 'mock-model',
        models: ['mock-model'],
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: 'Multi-line artifacts test',
        goal: 'Ensure all ## Artifacts bullets are preserved',
        cwd: root,
        useWorktree: false,
      });
      const task = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Update files',
        objective: 'Update files and list artifacts',
        roleId: 'helper',
      });

      const res = await app.sessionTasks.runTask(ws.id, task.key!);
      expect(res.task.status).toBe('done');
      expect(res.task.artifacts).toContain(`[mission-strip.ts](file://${file1})`);
      expect(res.task.artifacts).toContain(longMdLink2);
    } finally {
      app.close();
    }
  });

  it('instructs @helper and Delivery Wrap-up Protocol to prefer dedicated git_push tool or standalone literal push command', () => {
    const helperPrompt = BUILT_IN_ROLE_SPECS.helper.systemPrompt;
    expect(helperPrompt).toContain('git_push');
    expect(helperPrompt).toContain('git push');
    expect(helperPrompt).toMatch(/standalone|separate/iu);
    expect(helperPrompt).toContain('refs/heads/');
    expect(helperPrompt).toContain('&&');

    for (const mode of ['auto_local_confirm_remote', 'confirm_all'] as const) {
      const slim = buildDeliveryWrapupProtocolLines(mode, { slim: true }).join('\n');
      const full = buildDeliveryWrapupProtocolLines(mode, { slim: false }).join('\n');
      expect(slim).toContain('git_push');
      expect(slim).toContain('refs/heads/');
      expect(full).toContain('git_push');
      expect(full).toContain('refs/heads/');
      expect(full).toMatch(/standalone|separate/iu);
      expect(Buffer.byteLength(slim, 'utf8')).toBeLessThan(Buffer.byteLength(full, 'utf8'));
    }
  });

  it('preserves nested sub-repo root before sub-repo worktree cleanup, rejects unresolved/ambiguous confirmations without falling back to session repo, and executes authorized push via dedicated git_push tool', async () => {
    const root = await makeTempDir('orc-s208-git-push-tool-');
    const orcHome = path.join(root, 'orc-home');

    // Outer meta repo (like ~/projects)
    const metaBare = path.join(root, 'meta.git');
    const metaDir = path.join(root, 'code');
    await fsp.mkdir(metaBare, { recursive: true });
    git(metaBare, ['init', '--bare', '-b', 'main']);
    git(root, ['clone', metaBare, metaDir]);
    git(metaDir, ['config', 'user.email', 's208@example.com']);
    git(metaDir, ['config', 'user.name', 'S208']);
    await fsp.writeFile(path.join(metaDir, 'README.md'), '# meta\n', 'utf8');
    git(metaDir, ['add', 'README.md']);
    git(metaDir, ['commit', '-m', 'init meta']);
    git(metaDir, ['push', '-u', 'origin', 'main']);

    // Nested sub-repo (like ~/projects/orc)
    const subBare = path.join(root, 'orc.git');
    const subDir = path.join(metaDir, 'repos', 'orc');
    await fsp.mkdir(subBare, { recursive: true });
    await fsp.mkdir(path.dirname(subDir), { recursive: true });
    git(subBare, ['init', '--bare', '-b', 'main']);
    git(path.dirname(subDir), ['clone', subBare, subDir]);
    git(subDir, ['config', 'user.email', 's208@example.com']);
    git(subDir, ['config', 'user.name', 'S208']);
    const subFile = path.join(subDir, 'src', 'app.ts');
    await fsp.mkdir(path.dirname(subFile), { recursive: true });
    await fsp.writeFile(subFile, 'export const v = 1;\n', 'utf8');
    git(subDir, ['add', '.']);
    git(subDir, ['commit', '-m', 'init orc']);
    git(subDir, ['push', '-u', 'origin', 'main']);

    // Sub-repo linked worktree (will be cleaned BEFORE Turn 2 push confirmation)
    const subWt = path.join(metaDir, 'worktrees', 's-208', 'orc');
    await fsp.mkdir(path.dirname(subWt), { recursive: true });
    git(subDir, ['worktree', 'add', '-b', 'fix/s208-wt', subWt, 'main']);
    const wtFile = path.join(subWt, 'src', 'app.ts');
    await fsp.writeFile(wtFile, 'export const v = 2;\n', 'utf8');
    git(subWt, ['add', 'src/app.ts']);
    git(subWt, ['commit', '-m', 'fix: s208 via worktree']);
    const shaB = git(subWt, ['rev-parse', 'HEAD']);

    let appRef: ReturnType<typeof createOrcApp> | undefined;
    let activeWsId = '';
    let pushToolExecResult: Record<string, unknown> | undefined;
    let mismatchedPermDecision: { allowed: boolean; policyReason?: string } | undefined;
    let unresolvedScopeError: string | undefined;
    let unresolvedActiveScopes = -1;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('FIX_IN_WORKTREE')) {
        return {
          text: `## Summary\nEdited in sub-repo worktree.\n\n## Artifacts\n- ${wtFile}`,
        };
      }
      if (activeWsId && req.input.includes('PUSH_WRONG_SHA')) {
        unresolvedActiveScopes = appRef!.turnDangerGrants.getActiveGitPushScopes(activeWsId).length;
        unresolvedScopeError = appRef!.turnDangerGrants.getGitPushScopeError(activeWsId);
        mismatchedPermDecision = await evaluateIpcPluginPermission({
          toolName: 'git_push',
          toolTier: 'side_effect',
          args: {},
          permissionMode: 'auto',
          agentMode: 'task_worker',
          cwd: req.cwd,
          approvalScope: { workSessionId: activeWsId },
          turnDangerGrants: appRef!.turnDangerGrants,
          preExecuteGitPushCheck: (s, cmd, cwd) =>
            verifyGitPushPreExecution(s, { commandText: cmd, ...(cwd ? { cwd } : {}) }),
        });
        return { text: 'Checked unresolved scope.' };
      }
      if (activeWsId && req.input.includes('PUSH_WITH_TOOL')) {
        const domain = appRef!.domains.getActive();
        const workerBundle = appRef!.plugins.resolve({
          mode: 'task_worker',
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: req.sessionId,
          workSessionId: activeWsId,
          cwd: req.cwd,
          permissionMode: 'auto',
        });
        const gitPushTool = workerBundle.tools.find((t) => t.name === 'git_push');
        expect(gitPushTool).toBeDefined();

        // Readonly role MUST be blocked from calling git_push
        const readonlyDec = await evaluateIpcPluginPermission({
          toolName: 'git_push',
          toolTier: 'side_effect',
          args: {},
          permissionMode: 'readonly',
          agentMode: 'task_worker',
          cwd: req.cwd,
          approvalScope: { workSessionId: activeWsId },
          turnDangerGrants: appRef!.turnDangerGrants,
        });
        expect(readonlyDec.allowed).toBe(false);

        // Authorized worker call passes permission policy and executes push + remote readback
        const allowDec = await evaluateIpcPluginPermission({
          toolName: 'git_push',
          toolTier: 'side_effect',
          args: { repo: 'orc', sha: shaB.slice(0, 7) },
          permissionMode: 'auto',
          agentMode: 'task_worker',
          cwd: req.cwd,
          approvalScope: { workSessionId: activeWsId },
          turnDangerGrants: appRef!.turnDangerGrants,
          preExecuteGitPushCheck: (s, cmd, cwd) =>
            verifyGitPushPreExecution(s, { commandText: cmd, ...(cwd ? { cwd } : {}) }),
        });
        expect(allowDec.allowed).toBe(true);

        const out = await gitPushTool!.execute(
          { repo: 'orc', sha: shaB.slice(0, 7) },
          { signal: req.signal },
        );
        pushToolExecResult = JSON.parse(out.content) as Record<string, unknown>;
        return { text: 'Pushed via git_push tool.' };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ orcHome, bridge });
    appRef = app;
    try {
      app.agents.addProvider({
        id: 'mock-openai',
        name: 'Mock OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        defaultModel: 'mock-model',
        models: ['mock-model'],
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: 'S-208 worktree root + git_push tool',
        goal: 'Preserve sub-repo root and push via git_push',
        cwd: metaDir,
        useWorktree: true,
        preset: 'fix',
      });
      activeWsId = ws.id;

      // Step 1: T2 runs while sub-repo worktree exists -> preserves real `subDir` in task artifacts
      const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2-FIX',
        title: 'Fix in worktree',
        objective: 'FIX_IN_WORKTREE',
        roleId: 'fixer',
      });
      const t2Res = await app.sessionTasks.runTask(ws.id, t2.key!);
      expect(t2Res.task.artifacts).toContain(path.resolve(subDir));

      // Step 2: Merge into subDir main and REMOVE subWt (no Markdown link left anywhere!)
      git(subDir, ['merge', '--ff-only', 'fix/s208-wt']);
      git(subDir, ['worktree', 'remove', subWt]);
      await fsp.rmdir(path.dirname(subWt));

      // Discover subDir solely from preserved task artifact root after subWt deletion
      const snapAfterCleanup = await inspectGitDeliveryState({
        cwd: metaDir,
        touchedPaths: t2Res.task.artifacts,
        extraRepoRoots: ws.worktree ? [ws.worktree.worktreePath] : [],
      });
      const subRepoAfterCleanup = snapAfterCleanup.repos.find(
        (r) => r.repoRoot === path.resolve(subDir),
      );
      expect(subRepoAfterCleanup?.deliveryScope).toBeDefined();

      // Step 3: User confirms with wrong SHA -> MUST fail explicitly and NEVER bind outer meta session worktree
      const actionStep3 = app.deliveryActions.registerAction({
        workSessionId: ws.id,
        repoRoot: subRepoAfterCleanup!.repoRoot,
        scope: subRepoAfterCleanup!.deliveryScope!,
      });
      app.workSessions.transitionWorkSession(ws.id, 'waiting', {
        reason: 'awaiting push confirmation',
        actor: 'agent',
      });
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'PUSH_WRONG_SHA 选 1：推送 deadbee 到 origin/main',
        explicitConfirmationMeta: {
          selectedActionLabel: '推送到远端',
          selectedActionPrompt: '推送 deadbee 到 origin/main',
          deliveryActionId: actionStep3.actionId,
        },
      }).promise;

      expect(unresolvedActiveScopes).toBe(0);
      expect(unresolvedScopeError).toContain('deadbee');
      expect(mismatchedPermDecision?.allowed).toBe(false);
      expect(mismatchedPermDecision?.policyReason).toContain('git_push_scope_violation');

      // Step 4: User confirms real SHA -> binds `subDir` even after `subWt` deletion and `git_push` pushes & verifies remote!
      const actionStep4 = app.deliveryActions.registerAction({
        workSessionId: ws.id,
        repoRoot: subRepoAfterCleanup!.repoRoot,
        scope: subRepoAfterCleanup!.deliveryScope!,
      });
      app.workSessions.transitionWorkSession(ws.id, 'waiting', {
        reason: 'awaiting push confirmation',
        actor: 'agent',
      });
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: `PUSH_WITH_TOOL 选 1：推送 orc 的 ${shaB.slice(0, 7)} 到 origin/main`,
        explicitConfirmationMeta: {
          selectedActionLabel: '推送到远端',
          selectedActionPrompt: `推送 orc 的 ${shaB.slice(0, 7)} 到 origin/main`,
          deliveryActionId: actionStep4.actionId,
        },
      }).promise;

      expect(pushToolExecResult?.['ok']).toBe(true);
      expect(pushToolExecResult?.['pushed']).toBe(true);
      expect(pushToolExecResult?.['readbackVerified']).toBe(true);
      expect(pushToolExecResult?.['verifiedRemoteSha']).toBe(shaB);
      expect(git(subBare, ['rev-parse', 'refs/heads/main'])).toBe(shaB);
    } finally {
      app.close();
    }
  });
});

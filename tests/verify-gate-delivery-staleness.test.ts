import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureWorkspaceSnapshotSync } from '../src/adapters/git/workspace-snapshot.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { VerificationGateError } from '../src/app/work-session-service.js';
import { formatSessionScopedError } from '../src/cli/tui/app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(cwd: string): void {
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.email', 'test@example.com']);
  git(cwd, ['config', 'user.name', 'Test User']);
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd, stdio: 'pipe' });
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-verify-gate-delivery',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  for (const role of ['fixer', 'reviewer', 'helper', 'explorer'] as const) {
    app.roles.setRoleBinding(role, {
      harnessKind: 'native',
      providerId: 'primary',
      model: role === 'reviewer' ? 'model-v2' : 'model-v1',
    });
  }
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

describe('Verification gate delivery staleness & session-scoped errors', () => {
  it('keeps contentDigest identical across pure git add/commit while changing on any 1-byte file edit', async () => {
    const dir = await makeTempDir('orc-content-digest-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'export const value = 1;\n', 'utf8');

    const beforeCommit = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(beforeCommit.ok).toBe(true);
    if (!beforeCommit.ok) throw new Error('expected ok snapshot');

    git(dir, ['add', 'mod.js']);
    git(dir, ['commit', '-m', 'feat: add mod']);

    const afterCommit = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(afterCommit.ok).toBe(true);
    if (!afterCommit.ok) throw new Error('expected ok snapshot');

    // Full snapshotDigest changes because HEAD & index stage tags changed,
    // while contentDigest remains identical because the workspace tree is byte-for-byte unchanged.
    expect(afterCommit.snapshotDigest).not.toBe(beforeCommit.snapshotDigest);
    expect(afterCommit.contentDigest).toBe(beforeCommit.contentDigest);

    // Editing 1 byte immediately invalidates contentDigest.
    await fsp.writeFile(path.join(dir, 'mod.js'), 'export const value = 2;\n', 'utf8');
    const afterEdit = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(afterEdit.ok).toBe(true);
    if (!afterEdit.ok) throw new Error('expected ok snapshot');
    expect(afterEdit.contentDigest).not.toBe(beforeCommit.contentDigest);
  });

  it('does not falsely trigger stale_verified or git_head_changed after pure git commit of verified uncommitted edits, but still blocks on real post-verify code edits', async () => {
    const dir = await makeTempDir('orc-pure-commit-gate-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'const x = 1;\nmodule.exports = { x };\n', 'utf8');
    git(dir, ['add', 'mod.js']);
    git(dir, ['commit', '-m', 'base']);

    const bridge = new FakeBridge(async (req) => {
      const prompt = req.input;
      if (prompt.includes('· REV-2 —')) {
        return {
          text: '## Summary\nVerified fix cleanly.\n\n## Artifacts\n- 无\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      if (prompt.includes('· REM-1 —')) {
        await fsp.writeFile(path.join(dir, 'mod.js'), 'const x = 2;\nmodule.exports = { x };\n', 'utf8');
        return { text: '## Summary\nFixed off-by-one in mod.js.\n\n## Artifacts\n- mod.js', stopReason: 'completed' };
      }
      if (prompt.includes('· REV-1 —')) {
        return {
          text: '## Summary\nFound P1.\n\n## Artifacts\n- 无\n```orc-review-result\n{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"Off-by-one bug in mod.js."}],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      return { text: '## Summary\nDone.\n\n## Artifacts\n- 无', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Pure commit after review',
      goal: 'Ensure pure git commit does not invalidate verified findings or verify step',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Initial review',
      objective: 'Review mod.js',
      roleId: 'reviewer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-1');
    const finding = app.store.listReviewFindings(ws.id)[0]!;
    expect(finding.status).toBe('open');

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REM-1',
      title: 'Fix P1 finding',
      objective: 'Fix mod.js',
      afterTaskKeys: ['REV-1'],
      roleId: 'fixer',
      taskKind: 'remediation',
      acceptanceSpec: {
        version: 1,
        kind: 'remediation',
        remediationForFindingIds: [finding.findingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REM-1', { permissionMode: 'auto' });

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REV-2',
      title: 'Re-review P1 finding',
      objective: 'Verify mod.js fix',
      afterTaskKeys: ['REM-1'],
      roleId: 'reviewer',
      stepId: 'verify',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [finding.findingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REV-2');
    expect(app.store.listReviewFindings(ws.id)[0]!.status).toBe('verified');

    // Advance verify step while mod.js change is still uncommitted (dirty snapshot)
    const verifyRes = app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'REV-2 PASS on uncommitted fix',
    });
    expect(verifyRes.updatedStep.verifiedContentDigest).toBeTruthy();

    // Now perform pure git commit of the exact verified tree + post-verify helper delivery task
    git(dir, ['add', 'mod.js']);
    git(dir, ['commit', '-m', 'fix: off-by-one']);
    const deliverTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DELIVER-LOCAL',
      title: 'Commit and push local main',
      objective: 'Commit verified diff',
      roleId: 'helper',
      taskKind: 'delivery',
      stepId: 'verify',
    });
    app.store.updateSessionTask(deliverTask.id, { status: 'done', summary: 'Committed cleanly', attempts: 1 });

    // Gate MUST allow completion!
    const gateAfterCommit = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(gateAfterCommit.allowed).toBe(true);

    // Real code edit after commit MUST still trigger stale_verified!
    await fsp.writeFile(path.join(dir, 'mod.js'), 'const x = 999;\nmodule.exports = { x };\n', 'utf8');
    const gateAfterMutation = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(gateAfterMutation.allowed).toBe(false);
    expect(gateAfterMutation.reason).toContain('stale_verified');
    expect(gateAfterMutation.sessionCode).toBe(ws.code);
  });

  it('allows completion after worktree rebase/merge/cleanup even when concurrent sessions advance main, while still blocking if a post-review mutating task ran before cleanup', async () => {
    const root = await makeTempDir('orc-wt-delivery-');
    const repoDir = path.join(root, 'repo');
    await fsp.mkdir(repoDir, { recursive: true });
    initGitRepo(repoDir);
    await fsp.writeFile(path.join(repoDir, 'a.txt'), 'base\n', 'utf8');
    git(repoDir, ['add', 'a.txt']);
    git(repoDir, ['commit', '-m', 'base']);

    const bridge = new FakeBridge(async (req) => {
      const prompt = req.input;
      if (prompt.includes('· REV-2 —')) {
        return {
          text: '## Summary\nAll clean.\n\n## Artifacts\n- 无\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      if (prompt.includes('· REM-1 —')) {
        return { text: '## Summary\nAdjusted code cleanly.\n\n## Artifacts\n- feature.txt', stopReason: 'completed' };
      }
      if (prompt.includes('· REV-1 —')) {
        return {
          text: '## Summary\nRe-review needed.\n\n## Artifacts\n- 无\n```orc-review-result\n{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"Conflicting review verdicts detected."}],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      return { text: '## Summary\nDone.\n\n## Artifacts\n- 无', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: root, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Worktree concurrent delivery',
      goal: 'Reproduce S-214 worktree rebase/merge/cleanup with concurrent main commits',
      cwd: repoDir,
      preset: 'fix',
      useWorktree: true,
      permissionMode: 'auto',
    });
    const provisioned = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
    expect(provisioned.status).toBe('created');
    const wtPath = provisioned.worktree!.worktreePath;

    // Make feature change in worktree
    await fsp.writeFile(path.join(wtPath, 'feature.txt'), 'feature v1\n', 'utf8');

    // Run failing review -> remediation -> passing re-review inside worktree
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Review feature',
      objective: 'Review feature.txt',
      roleId: 'reviewer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-1');
    const finding = app.store.listReviewFindings(ws.id)[0]!;

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REM-1',
      title: 'Remediate finding',
      objective: 'Apply fix',
      afterTaskKeys: ['REV-1'],
      roleId: 'fixer',
      taskKind: 'remediation',
      acceptanceSpec: {
        version: 1,
        kind: 'remediation',
        remediationForFindingIds: [finding.findingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REM-1', { permissionMode: 'auto' });

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REV-2',
      title: 'Re-review feature',
      objective: 'Confirm PASS',
      afterTaskKeys: ['REM-1'],
      roleId: 'reviewer',
      stepId: 'verify',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [finding.findingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REV-2');
    expect(app.store.listReviewFindings(ws.id)[0]!.status).toBe('verified');

    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'REV-2 PASS in worktree',
    });

    // Simulate concurrent session (like S-215) advancing main while S-214 delivers
    await fsp.writeFile(path.join(repoDir, 'concurrent-s215.txt'), 'from S-215\n', 'utf8');
    git(repoDir, ['add', 'concurrent-s215.txt']);
    git(repoDir, ['commit', '-m', 'feat: concurrent S-215 commit']);

    // Deliver in worktree: commit -> rebase onto main -> ff-merge into main -> cleanup worktree
    git(wtPath, ['add', 'feature.txt']);
    git(wtPath, ['commit', '-m', 'feat: S-214 feature']);
    git(wtPath, ['rebase', 'main']);
    git(repoDir, ['merge', '--ff-only', provisioned.worktree!.branch]);
    const cleaned = await app.worktrees.cleanupSessionWorktree(ws.id);
    expect(cleaned.result.ok).toBe(true);
    expect(cleaned.session.worktree?.status).toBe('cleaned');

    // Add post-verify helper delivery tasks (DELIVER-LOCAL, PUSH-MAIN)
    const deliver = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DELIVER-LOCAL',
      title: 'Commit, rebase onto main, ff-merge locally & secret-scan',
      objective: 'Local git delivery',
      roleId: 'helper',
      taskKind: 'delivery',
      stepId: 'verify',
    });
    app.store.updateSessionTask(deliver.id, { status: 'done', summary: 'Merged to main', attempts: 1 });
    const push = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'PUSH-MAIN',
      title: 'Secret scan and push main to origin/main',
      objective: 'Push main',
      roleId: 'helper',
      taskKind: 'delivery',
      stepId: 'verify',
    });
    app.store.updateSessionTask(push.id, { status: 'done', summary: 'Pushed main', attempts: 1 });

    // Even if another concurrent commit lands on main afterwards, S-214 must still complete cleanly
    await fsp.writeFile(path.join(repoDir, 'concurrent-s216.txt'), 'from S-216\n', 'utf8');
    git(repoDir, ['add', 'concurrent-s216.txt']);
    git(repoDir, ['commit', '-m', 'feat: concurrent S-216 commit']);

    const gateClean = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(gateClean.allowed).toBe(true);

    // Security boundary: if a post-review code-mutating task ran after REV-2, cleaning the worktree
    // MUST NOT bypass stale_verified / stale_verification_evidence!
    await new Promise((r) => setTimeout(r, 15));
    const lateFix = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'LATE-FIX',
      title: 'Patch feature after review',
      objective: 'Sneaky post-review mutation',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(lateFix.id, {
      status: 'done',
      summary: 'Patched',
      attempts: 1,
      finishedAt: new Date(Date.now() + 5_000).toISOString(),
    });
    const gateMutated = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(gateMutated.allowed).toBe(false);
    expect(gateMutated.reason).toContain('stale_verified');
  });

  it('F-2: allows pre-planned delivery tasks and post-verify untyped helper tasks when contentDigest is unchanged, while still blocking post-verify fixer tasks', async () => {
    const dir = await makeTempDir('orc-f2-delivery-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'export const x = 1;\n', 'utf8');
    git(dir, ['add', 'mod.js']);
    git(dir, ['commit', '-m', 'base']);

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'F-2 pre-planned delivery and untyped helper',
      goal: 'Ensure pre-planned pending delivery and unchanged-content helper tasks do not falsely block completion',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    const impl = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-1',
      title: 'Implement change',
      objective: 'Write mod.js',
      roleId: 'fixer',
      stepId: 'fix',
    });
    app.store.updateSessionTask(impl.id, { status: 'done', summary: 'Implemented', attempts: 1 });

    // Pre-planned delivery task in a post-verify step (remains pending when verify passes)
    const prePlannedDelivery = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DELIVER-PREPLANNED',
      title: 'Commit and push verified change',
      objective: 'Deliver cleanly',
      roleId: 'helper',
      taskKind: 'delivery',
      stepId: 'ship',
    });
    expect(prePlannedDelivery.status).toBe('pending');

    const verifyStep = app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified on clean tree',
      evidence: 'tests passed',
    });
    expect(verifyStep.updatedStep.verifiedTaskKeys).not.toContain('DELIVER-PREPLANNED');

    // session_complete MUST still block while the pre-planned delivery task is pending
    const blockedWhilePending = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(blockedWhilePending.allowed).toBe(false);
    expect(blockedWhilePending.blockingKeys).toContain('DELIVER-PREPLANNED');

    // Complete the pre-planned delivery task after verify
    app.store.updateSessionTask(prePlannedDelivery.id, {
      status: 'done',
      summary: 'Delivered',
      attempts: 1,
    });
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(true);

    // Add a post-verify untyped @helper task (no taskKind:'delivery') while contentDigest stays identical
    const untypedHelper = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'HELPER-POST',
      title: 'Create MR link note',
      objective: 'Post-verify helper chore',
      roleId: 'helper',
    });
    app.store.updateSessionTask(untypedHelper.id, {
      status: 'done',
      summary: 'MR created',
      attempts: 1,
    });
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(true);

    // A post-verify @fixer task STILL blocks even when contentDigest is unchanged
    const lateFixer = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIXER-LATE',
      title: 'Late unverified edit task',
      objective: 'Should invalidate verify',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(lateFixer.id, {
      status: 'done',
      summary: 'Done',
      attempts: 1,
    });
    const blockedByFixer = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(blockedByFixer.allowed).toBe(false);
    expect(blockedByFixer.blockingKeys).toContain('FIXER-LATE');
  });

  it('attaches sessionCode to VerificationGateError and formats session-scoped TUI errors without duplication', () => {
    const gateErr = new VerificationGateError({
      allowed: false,
      targetKind: 'session_complete',
      sessionCode: 'S-214',
      blockingKeys: ['REVIEW-OPT'],
      blockers: [
        {
          kind: 'unresolved_review_findings',
          key: 'REVIEW-OPT',
          reason: 'Unresolved P0/P1 review finding(s) [tsk_1:1:F-1-1(stale_verified)]',
          nextAction: 'Re-review',
        },
      ],
      reason: 'Verification gate blocked (session_complete): Unresolved P0/P1 review finding(s)',
      nextAction: 'Re-review',
      receipt: {
        fingerprint: 'abc123',
        taskKeys: ['REVIEW-OPT'],
        taskCount: 1,
        verifiedAt: new Date().toISOString(),
      },
    });
    expect(gateErr.sessionCode).toBe('S-214');
    expect(formatSessionScopedError(gateErr.sessionCode, gateErr)).toBe(
      '[S-214] Verification gate blocked (session_complete): Unresolved P0/P1 review finding(s)',
    );
    // Does not double-prefix messages that already mention the session code
    expect(formatSessionScopedError('S-214', new Error("Cannot transition work session 'S-214'"))).toBe(
      "Cannot transition work session 'S-214'",
    );
  });
});

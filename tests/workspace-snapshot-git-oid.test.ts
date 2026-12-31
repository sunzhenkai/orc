import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureWorkspaceSnapshot,
  captureWorkspaceSnapshotSync,
} from '../src/adapters/git/workspace-snapshot.js';
import type { SessionTask } from '../src/domain/types.js';
import { computeVerificationScopeReceipt } from '../src/domain/verification-gate.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(cwd: string, withInitialCommit = true): void {
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.email', 'test@example.com']);
  git(cwd, ['config', 'user.name', 'Test User']);
  git(cwd, ['config', 'core.excludesfile', '/dev/null']);
  if (withInitialCommit) {
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd, stdio: 'pipe' });
  }
}

function listGitObjectFiles(repoDir: string): string[] {
  const objectsDir = path.join(repoDir, '.git', 'objects');
  if (!fs.existsSync(objectsDir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(objectsDir, { withFileTypes: true })) {
    if (!/^[0-9a-f]{2}$/u.test(entry.name)) continue;
    const sub = path.join(objectsDir, entry.name);
    for (const obj of fs.readdirSync(sub)) {
      results.push(`${entry.name}/${obj}`);
    }
  }
  return results.sort();
}

function makeTask(overrides: Partial<SessionTask> & Pick<SessionTask, 'id'>): SessionTask {
  return {
    scopeType: 'work_session',
    scopeId: 'ws_1',
    position: 0,
    title: 'Sample task',
    objective: 'Do work',
    status: 'done',
    attempts: 1,
    dependsOn: [],
    artifacts: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('workspace-snapshot O(dirty) Git-OID contentDigest', () => {
  it('writes zero objects to .git/objects and keeps sync/async digests identical', async () => {
    const dir = await makeTempDir('orc-snap-readonly-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'tracked.txt'), 'hello\n', 'utf8');
    git(dir, ['add', 'tracked.txt']);
    git(dir, ['commit', '-m', 'add tracked']);

    const objectsBefore = listGitObjectFiles(dir);

    // Dirty tracked edit + new untracked file + special filename + symlink
    await fsp.writeFile(path.join(dir, 'tracked.txt'), 'hello!\n', 'utf8');
    await fsp.writeFile(path.join(dir, 'untracked.txt'), 'new file\n', 'utf8');
    await fsp.writeFile(path.join(dir, 'space "quoted".txt'), 'quoted\n', 'utf8');
    await fsp.symlink('tracked.txt', path.join(dir, 'link.txt'));

    const syncSnap = captureWorkspaceSnapshotSync({ cwd: dir });
    const asyncSnap = await captureWorkspaceSnapshot({ cwd: dir });
    expect(syncSnap.ok).toBe(true);
    expect(asyncSnap.ok).toBe(true);
    if (!syncSnap.ok || !asyncSnap.ok) throw new Error('expected ok snapshots');

    expect(asyncSnap.contentDigest).toBe(syncSnap.contentDigest);
    expect(asyncSnap.snapshotDigest).toBe(syncSnap.snapshotDigest);
    expect(syncSnap.fileCount).toBe(4);
    expect(listGitObjectFiles(dir)).toEqual(objectsBefore);
  });

  it('keeps contentDigest unchanged across git add, git commit, gitignored files, and content-preserving touch', async () => {
    const dir = await makeTempDir('orc-snap-invariant-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, '.gitignore'), 'ignored.log\ndist/\n', 'utf8');
    git(dir, ['add', '.gitignore']);
    git(dir, ['commit', '-m', 'add gitignore']);

    await fsp.writeFile(path.join(dir, 'src.ts'), 'export const n = 1;\n', 'utf8');
    await fsp.symlink('src.ts', path.join(dir, 'src-link.ts'));

    const beforeStage = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(beforeStage.ok).toBe(true);
    if (!beforeStage.ok) throw new Error('expected ok snapshot');

    // Adding gitignored files does not affect digest
    await fsp.writeFile(path.join(dir, 'ignored.log'), 'noise\n', 'utf8');
    await fsp.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'dist', 'bundle.js'), 'minified\n', 'utf8');
    const afterIgnored = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(afterIgnored.ok).toBe(true);
    if (!afterIgnored.ok) throw new Error('expected ok snapshot');
    expect(afterIgnored.contentDigest).toBe(beforeStage.contentDigest);
    expect(afterIgnored.snapshotDigest).toBe(beforeStage.snapshotDigest);

    // git add keeps contentDigest identical
    git(dir, ['add', 'src.ts', 'src-link.ts']);
    const afterStage = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(afterStage.ok).toBe(true);
    if (!afterStage.ok) throw new Error('expected ok snapshot');
    expect(afterStage.contentDigest).toBe(beforeStage.contentDigest);

    // git commit keeps contentDigest identical while advancing snapshotDigest & headSha
    git(dir, ['commit', '-m', 'feat: add src and symlink']);
    const afterCommit = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(afterCommit.ok).toBe(true);
    if (!afterCommit.ok) throw new Error('expected ok snapshot');
    expect(afterCommit.contentDigest).toBe(beforeStage.contentDigest);
    expect(afterCommit.snapshotDigest).not.toBe(beforeStage.snapshotDigest);
    expect(afterCommit.hasUncommittedOrUntracked).toBe(false);

    // Touching mtime without changing bytes keeps contentDigest identical
    const future = new Date(Date.now() + 10_000);
    await fsp.utimes(path.join(dir, 'src.ts'), future, future);
    const afterTouch = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(afterTouch.ok).toBe(true);
    if (!afterTouch.ok) throw new Error('expected ok snapshot');
    expect(afterTouch.contentDigest).toBe(beforeStage.contentDigest);
  });

  it('changes contentDigest on 1-byte edit, addition, deletion, mode change, and symlink create/retarget/delete', async () => {
    const dir = await makeTempDir('orc-snap-mutations-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'a.txt'), 'abc\n', 'utf8');
    await fsp.writeFile(path.join(dir, 'b.txt'), 'xyz\n', 'utf8');
    git(dir, ['add', 'a.txt', 'b.txt']);
    git(dir, ['commit', '-m', 'base']);

    const base = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(base.ok).toBe(true);
    if (!base.ok) throw new Error('expected ok');

    // 1-byte edit
    await fsp.writeFile(path.join(dir, 'a.txt'), 'abd\n', 'utf8');
    const edited = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(edited.ok).toBe(true);
    if (!edited.ok) throw new Error('expected ok');
    expect(edited.contentDigest).not.toBe(base.contentDigest);

    // Addition
    await fsp.writeFile(path.join(dir, 'c.txt'), 'new\n', 'utf8');
    const added = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(added.ok).toBe(true);
    if (!added.ok) throw new Error('expected ok');
    expect(added.contentDigest).not.toBe(edited.contentDigest);

    // Deletion
    await fsp.rm(path.join(dir, 'b.txt'));
    const deleted = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) throw new Error('expected ok');
    expect(deleted.contentDigest).not.toBe(added.contentDigest);
    expect(deleted.fileCount).toBe(2); // a.txt + c.txt

    // Symlink creation (including dangling target outside root — must NOT follow)
    const linkPath = path.join(dir, 'sym');
    await fsp.symlink('../nonexistent-target-1', linkPath);
    const symAdded = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(symAdded.ok).toBe(true);
    if (!symAdded.ok) throw new Error('expected ok');
    expect(symAdded.contentDigest).not.toBe(deleted.contentDigest);

    // Symlink retarget
    await fsp.rm(linkPath);
    await fsp.symlink('../nonexistent-target-2', linkPath);
    const symRetargeted = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(symRetargeted.ok).toBe(true);
    if (!symRetargeted.ok) throw new Error('expected ok');
    expect(symRetargeted.contentDigest).not.toBe(symAdded.contentDigest);

    // Symlink deletion
    await fsp.rm(linkPath);
    const symDeleted = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(symDeleted.ok).toBe(true);
    if (!symDeleted.ok) throw new Error('expected ok');
    expect(symDeleted.contentDigest).toBe(deleted.contentDigest);

    // Executable mode bit change
    await fsp.chmod(path.join(dir, 'a.txt'), 0o755);
    const chmodded = captureWorkspaceSnapshotSync({ cwd: dir });
    expect(chmodded.ok).toBe(true);
    if (!chmodded.ok) throw new Error('expected ok');
    expect(chmodded.contentDigest).not.toBe(deleted.contentDigest);
  });

  it('handles empty unborn repos, clean/dirty submodules (mode 160000), and non-Git fallback', async () => {
    // 1) Empty unborn repo
    const emptyRepo = await makeTempDir('orc-snap-unborn-');
    initGitRepo(emptyRepo, false);
    const emptySnap = captureWorkspaceSnapshotSync({ cwd: emptyRepo });
    expect(emptySnap.ok).toBe(true);
    if (!emptySnap.ok) throw new Error('expected ok');
    expect(emptySnap.headSha).toBe('UNBORN');
    expect(emptySnap.fileCount).toBe(0);

    await fsp.writeFile(path.join(emptyRepo, 'first.txt'), 'init\n', 'utf8');
    const firstFileSnap = captureWorkspaceSnapshotSync({ cwd: emptyRepo });
    expect(firstFileSnap.ok).toBe(true);
    if (!firstFileSnap.ok) throw new Error('expected ok');
    expect(firstFileSnap.fileCount).toBe(1);
    expect(firstFileSnap.contentDigest).not.toBe(emptySnap.contentDigest);

    // 2) Submodule (gitlink mode 160000)
    const subRepo = await makeTempDir('orc-snap-sub-');
    initGitRepo(subRepo);
    await fsp.writeFile(path.join(subRepo, 'lib.txt'), 'v1\n', 'utf8');
    git(subRepo, ['add', 'lib.txt']);
    git(subRepo, ['commit', '-m', 'sub v1']);

    const parentRepo = await makeTempDir('orc-snap-parent-');
    initGitRepo(parentRepo);
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'vendor/sub'], {
      cwd: parentRepo,
      stdio: 'pipe',
    });
    git(parentRepo, ['commit', '-m', 'add submodule']);

    const cleanSubSnap = captureWorkspaceSnapshotSync({ cwd: parentRepo });
    expect(cleanSubSnap.ok).toBe(true);

    // Dirty submodule fails closed
    await fsp.writeFile(path.join(parentRepo, 'vendor', 'sub', 'lib.txt'), 'dirty\n', 'utf8');
    const dirtySubSnap = captureWorkspaceSnapshotSync({ cwd: parentRepo });
    expect(dirtySubSnap.ok).toBe(false);
    if (dirtySubSnap.ok) throw new Error('expected proof_incomplete');
    expect(dirtySubSnap.reasonCode).toBe('submodule_dirty_or_error');

    // 3) Non-Git fallback
    const nonGit = await makeTempDir('orc-snap-nogit-');
    await fsp.writeFile(path.join(nonGit, 'input.txt'), 'abc\n', 'utf8');
    const ng1 = captureWorkspaceSnapshotSync({ cwd: nonGit, explicitInputPaths: ['input.txt'] });
    const ng2 = await captureWorkspaceSnapshot({ cwd: nonGit, explicitInputPaths: ['input.txt'] });
    expect(ng1.ok).toBe(true);
    expect(ng2.ok).toBe(true);
    if (!ng1.ok || !ng2.ok) throw new Error('expected ok');
    expect(ng1.isGitRepo).toBe(false);
    expect(ng2.contentDigest).toBe(ng1.contentDigest);
    expect(ng2.snapshotDigest).toBe(ng1.snapshotDigest);
  });

  it('F-6: limits maxPaths to dirty/untracked files instead of total tracked index count in Git mode', async () => {
    const dir = await makeTempDir('orc-snap-maxpaths-');
    initGitRepo(dir);
    for (let i = 0; i < 8; i += 1) {
      await fsp.writeFile(path.join(dir, `f${i}.txt`), `content-${i}\n`, 'utf8');
    }
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'seed 8 tracked files']);

    // Only 1 dirty file: succeeds even with maxPaths: 2 (sync & async)
    await fsp.writeFile(path.join(dir, 'f0.txt'), 'edited\n', 'utf8');
    const syncOk = captureWorkspaceSnapshotSync({ cwd: dir, limits: { maxPaths: 2 } });
    const asyncOk = await captureWorkspaceSnapshot({ cwd: dir, limits: { maxPaths: 2 } });
    expect(syncOk.ok).toBe(true);
    expect(asyncOk.ok).toBe(true);
    if (syncOk.ok && asyncOk.ok) {
      expect(syncOk.fileCount).toBe(8);
      expect(asyncOk.contentDigest).toBe(syncOk.contentDigest);
    }

    // 3 dirty/untracked files exceed maxPaths: 2 -> fails closed with path_limit_exceeded
    await fsp.writeFile(path.join(dir, 'f1.txt'), 'edited-1\n', 'utf8');
    await fsp.writeFile(path.join(dir, 'new.txt'), 'untracked\n', 'utf8');
    const syncFail = captureWorkspaceSnapshotSync({ cwd: dir, limits: { maxPaths: 2 } });
    const asyncFail = await captureWorkspaceSnapshot({ cwd: dir, limits: { maxPaths: 2 } });
    expect(syncFail.ok).toBe(false);
    expect(asyncFail.ok).toBe(false);
    if (!syncFail.ok) expect(syncFail.reasonCode).toBe('path_limit_exceeded');
    if (!asyncFail.ok) expect(asyncFail.reasonCode).toBe('path_limit_exceeded');
  });
});

describe('computeVerificationScopeReceipt deterministic fields', () => {
  it('ignores volatile fields (updatedAt, summary, note, error, gitHeadSha) and completed explicit delivery tasks', () => {
    const baseTask = makeTask({
      id: 'tsk_1',
      key: 'IMPL-1',
      status: 'done',
      attempts: 1,
      stepId: 'fix',
      summary: 'initial summary',
      note: 'note 1',
      error: undefined,
      updatedAt: '2026-12-31T01:00:00.000Z',
    });
    const receipt1 = computeVerificationScopeReceipt([baseTask], {
      gitHeadSha: '1111111111111111111111111111111111111111',
      contentDigest: 'digest-aaa',
    });

    const mutatedVolatile = makeTask({
      ...baseTask,
      summary: 'updated summary',
      note: 'note 2',
      error: 'transient warning',
      updatedAt: '2026-12-31T05:00:00.000Z',
    });
    const completedDelivery = makeTask({
      id: 'tsk_del',
      key: 'DELIVER-1',
      roleId: 'helper',
      taskKind: 'delivery',
      status: 'done',
      attempts: 1,
    });
    const receipt2 = computeVerificationScopeReceipt([mutatedVolatile, completedDelivery], {
      gitHeadSha: '2222222222222222222222222222222222222222',
      contentDigest: 'digest-aaa',
    });
    expect(receipt2.fingerprint).toBe(receipt1.fingerprint);

    // Changing any deterministic field changes the fingerprint
    expect(
      computeVerificationScopeReceipt([{ ...baseTask, attempts: 2 }], { contentDigest: 'digest-aaa' }).fingerprint,
    ).not.toBe(receipt1.fingerprint);
    expect(
      computeVerificationScopeReceipt([{ ...baseTask, status: 'failed' }], { contentDigest: 'digest-aaa' }).fingerprint,
    ).not.toBe(receipt1.fingerprint);
    expect(
      computeVerificationScopeReceipt([baseTask], { contentDigest: 'digest-bbb' }).fingerprint,
    ).not.toBe(receipt1.fingerprint);
    // Title-sniffed helper task without explicit taskKind:'delivery' is NOT ignored
    const untypedHelper = makeTask({
      id: 'tsk_hlp',
      key: 'DELIVER-LOCAL',
      title: 'Commit and push main',
      roleId: 'helper',
      status: 'done',
      attempts: 1,
    });
    expect(
      computeVerificationScopeReceipt([baseTask, untypedHelper], { contentDigest: 'digest-aaa' }).fingerprint,
    ).not.toBe(receipt1.fingerprint);
  });
});

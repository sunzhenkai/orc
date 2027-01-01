import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  expandHomeAndResolve,
  inspectGitDeliveryState,
  repoDirtyPathsIntersectTouched,
} from '../src/adapters/git/git-delivery-inspector.js';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  extractMarkdownLinkTarget,
  isNoiseArtifact,
  sanitizeArtifacts,
} from '../src/domain/handoff-content.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'orc-test',
      GIT_AUTHOR_EMAIL: 'orc-test@example.com',
      GIT_COMMITTER_NAME: 'orc-test',
      GIT_COMMITTER_EMAIL: 'orc-test@example.com',
    },
  }).trim();
}

async function initRepoWithBareRemote(
  parentDir: string,
  name: string,
): Promise<{ readonly repoDir: string; readonly remoteDir: string }> {
  const remoteDir = path.join(parentDir, `${name}.git`);
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(remoteDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });
  git(remoteDir, ['init', '--bare', '-b', 'main']);
  git(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'chore: init']);
  git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  git(repoDir, ['push', '-u', 'origin', 'main']);
  return { repoDir, remoteDir };
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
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
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Issue #9: Markdown link stripping and invalid path filtering in gitDelivery & handoff-content', () => {
  it('strips standard and prefixed/suffixed Markdown links, rejects non-file URIs and malformed syntax, and preserves valid bracketed paths', async () => {
    const root = await makeTempDir('orc-issue9-');
    const target = path.join(root, 'src', 'domain', 'session-duration.ts');
    const spaceTarget = path.join(root, 'src', 'with space', 'file (v2).ts');
    const routeTarget = path.join(root, 'src', 'app', '[id]', 'page.tsx');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.mkdir(path.dirname(spaceTarget), { recursive: true });
    await fs.mkdir(path.dirname(routeTarget), { recursive: true });
    await fs.writeFile(target, 'export const d = 1;\n', 'utf8');
    await fs.writeFile(spaceTarget, 'export const v = 2;\n', 'utf8');
    await fs.writeFile(routeTarget, 'export default function Page() {}\n', 'utf8');

    // Standard, line-anchored, relative, backtick-wrapped, bullet-prefixed, and annotated Markdown links
    expect(
      expandHomeAndResolve(
        `[src/domain/session-duration.ts](file://${target})`,
        root,
      ),
    ).toBe(target);
    expect(
      expandHomeAndResolve(
        `- \`[session-duration.ts](file://${target}#L10-L20)\` — 已修改`,
        root,
      ),
    ).toBe(target);
    expect(
      expandHomeAndResolve(
        `Modified [session-duration.ts](file://${target}) (new helper)`,
        root,
      ),
    ).toBe(target);
    expect(
      expandHomeAndResolve(
        `[session-duration.ts](src/domain/session-duration.ts)`,
        root,
      ),
    ).toBe(target);
    expect(
      expandHomeAndResolve(
        `[session-duration.ts](file://localhost${target}#L1)`,
        root,
      ),
    ).toBe(target);
    expect(
      expandHomeAndResolve(
        `[session-duration.ts](file:${target})`,
        root,
      ),
    ).toBe(target);
    expect(
      expandHomeAndResolve(
        `[file (v2).ts](file://${encodeURI(spaceTarget)})`,
        root,
      ),
    ).toBe(spaceTarget);
    // Valid Next.js dynamic route with balanced brackets and balanced parens
    expect(expandHomeAndResolve('src/app/[id]/page.tsx', root)).toBe(routeTarget);
    expect(expandHomeAndResolve('src/with space/file (v2).ts', root)).toBe(spaceTarget);

    // Non-file URIs (bare and inside Markdown links with prefixes/suffixes) must be rejected
    expect(expandHomeAndResolve('https://example.com/pr/9', root)).toBeUndefined();
    expect(expandHomeAndResolve('[PR #9](https://github.com/org/repo/pull/9)', root)).toBeUndefined();
    expect(expandHomeAndResolve('- [Docs](http://example.com/docs) — external', root)).toBeUndefined();
    expect(expandHomeAndResolve('[Mail](mailto:dev@example.com)', root)).toBeUndefined();

    // Malformed Markdown fragments and prose sentences must never resolve into cwd paths
    expect(expandHomeAndResolve(`[broken](file://${target}`, root)).toBeUndefined();
    expect(expandHomeAndResolve('foo](bar)', root)).toBeUndefined();
    expect(expandHomeAndResolve(`${root}/[src/domain/session-duration.ts](file:${target})`, root)).toBeUndefined();
    expect(expandHomeAndResolve('updated three files in repo', root)).toBeUndefined();

    // handoff-content helpers unwrap Markdown links and catch Markdown-wrapped noise
    expect(extractMarkdownLinkTarget(`- [src/a.ts](file:///repo/src/a.ts#L1)`)).toBe('file:///repo/src/a.ts#L1');
    expect(extractMarkdownLinkTarget('/repo/[a](file:/wt/a.ts)')).toBeUndefined();
    expect(isNoiseArtifact('[无](none)')).toBe(true);
    expect(isNoiseArtifact('[session-duration.ts](file:///repo/src/domain/session-duration.ts)')).toBe(false);
    expect(
      sanitizeArtifacts([
        `[session-duration.ts](file://${target})`,
        `[broken](file://${target}`,
        '无',
      ], { unwrapMarkdownLinks: true }),
    ).toEqual([`file://${target}`, `[broken](file://${target}`]);
  });

  it('excludes malformed and nonexistent paths from touchedPaths/touchedDisplayPaths while preserving tracked deleted files', async () => {
    const root = await makeTempDir('orc-issue9-snap-');
    const { repoDir } = await initRepoWithBareRemote(root, 'demo');
    const liveFile = path.join(repoDir, 'src', 'session-duration.ts');
    const deletedFile = path.join(repoDir, 'src', 'removed.ts');
    await fs.mkdir(path.dirname(liveFile), { recursive: true });
    await fs.writeFile(liveFile, 'export const live = true;\n', 'utf8');
    await fs.writeFile(deletedFile, 'export const gone = true;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'feat: add live and removed files']);
    git(repoDir, ['push', 'origin', 'main']);

    // Delete tracked file on disk
    await fs.unlink(deletedFile);

    const bogusNonExistent = path.join(repoDir, 'does-not-exist-anywhere.ts');
    const snap = await inspectGitDeliveryState({
      cwd: repoDir,
      touchedPaths: [
        `- [src/session-duration.ts](file://${liveFile}#L1-L5) — 已修改`,
        `${repoDir}/[src/session-duration.ts](file:${liveFile})`,
        '[PR #9](https://github.com/org/repo/pull/9)',
        `[broken](file://${liveFile}`,
        'plain prose summary without file path',
        bogusNonExistent,
        deletedFile,
      ],
    });

    expect(snap.touchedPaths).toEqual([liveFile, deletedFile]);
    expect(snap.touchedDisplayPaths).toHaveLength(2);
    expect(snap.touchedPaths.some((p) => p.includes('](') || p.includes('file:'))).toBe(false);
    expect(snap.touchedPaths).not.toContain(bogusNonExistent);
    expect(snap.hasPendingDelivery).toBe(true);
    expect(snap.repos[0]?.dirtyPaths).toEqual(['src/removed.ts']);
  });

  it('parses git status --porcelain=v1 -z without truncating leading-space modified entries or renames, and preserves rename origPath', async () => {
    const root = await makeTempDir('orc-issue9-porcelain-');
    const { repoDir } = await initRepoWithBareRemote(root, 'demo');
    const renameSrc = path.join(repoDir, 'old-name.ts');
    const renameDst = path.join(repoDir, 'new-name.ts');
    await fs.writeFile(renameSrc, 'export const r = 1;\n', 'utf8');
    git(repoDir, ['add', 'old-name.ts']);
    git(repoDir, ['commit', '-m', 'feat: add old-name']);
    git(repoDir, ['push', 'origin', 'main']);

    // First status line will be unstaged modify ` M README.md` (leading space!)
    await fs.writeFile(path.join(repoDir, 'README.md'), '# modified\n', 'utf8');
    git(repoDir, ['mv', 'old-name.ts', 'new-name.ts']);

    const snap = await inspectGitDeliveryState({
      cwd: root,
      touchedPaths: [path.join(repoDir, 'README.md'), renameSrc, renameDst],
    });
    expect(snap.touchedPaths).toContain(renameSrc);
    expect(snap.touchedPaths).toContain(renameDst);
    expect(snap.repos[0]?.dirtyPaths).toContain('README.md');
    expect(snap.repos[0]?.dirtyPaths).toContain('new-name.ts');
    expect(snap.repos[0]?.dirtyPaths).toContain('old-name.ts');
    expect(snap.repos[0]?.touchedInRepo).toContain('old-name.ts');
    expect(repoDirtyPathsIntersectTouched({ dirtyPaths: ['README.md'], touchedInRepo: ['README.md'] })).toBe(true);
    expect(repoDirtyPathsIntersectTouched({ dirtyPaths: ['other.ts'], touchedInRepo: ['README.md'] })).toBe(false);
    expect(repoDirtyPathsIntersectTouched({ dirtyPaths: ['newdir'], touchedInRepo: ['newdir/file.ts'] })).toBe(true);
    expect(repoDirtyPathsIntersectTouched({ dirtyPaths: ['src/a.ts'], touchedInRepo: ['src/a.ts.bak'] })).toBe(false);
  });

  it('F-2: keeps repo detection for committed deletion-only paths while still excluding hallucinated nonexistent paths', async () => {
    const root = await makeTempDir('orc-f2-committed-del-');
    const { repoDir } = await initRepoWithBareRemote(root, 'demo');
    const committedDel = path.join(repoDir, 'src', 'committed-gone.ts');
    await fs.mkdir(path.dirname(committedDel), { recursive: true });
    await fs.writeFile(committedDel, 'export const bye = true;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'feat: add committed-gone']);
    git(repoDir, ['push', 'origin', 'main']);

    // Delete and commit locally WITHOUT pushing (clean working tree, unpushed commit!)
    git(repoDir, ['rm', 'src/committed-gone.ts']);
    git(repoDir, ['commit', '-m', 'chore: remove committed-gone']);

    const snap = await inspectGitDeliveryState({
      cwd: root,
      touchedPaths: [committedDel],
    });
    expect(snap.hasPendingDelivery).toBe(true);
    expect(snap.repos).toHaveLength(1);
    expect(snap.repos[0]?.repoRoot).toBe(repoDir);
    expect(snap.repos[0]?.touchedInRepo).toContain('src/committed-gone.ts');
    expect(snap.repos[0]?.pendingItems).toContain('unpushed_commits');
    expect(snap.touchedPaths).toContain(committedDel);
  });
});

describe('Issue #10: delivery-gate avoids false-positive blocks on unrelated concurrent dirty main repo', () => {
  it('allows session_complete when isolated worktree is cleaned, synced (ahead=0, unmerged=0), and main repo has unrelated dirty files', async () => {
    const root = await makeTempDir('orc-issue10-cleaned-');
    const orcHome = path.join(root, 'orc-home');
    const { repoDir } = await initRepoWithBareRemote(root, 'shared-repo');
    const concurrentFile = path.join(repoDir, 'session-b.ts');

    let gateResult: Record<string, unknown> | undefined;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const out = await completeTool!.execute(
        { verificationSummary: 'merged, pushed, and worktree cleaned' },
        { signal: req.signal },
      );
      gateResult = JSON.parse(out.content) as Record<string, unknown>;
      return { text: 'done' };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: 'WorkSession A (cleaned worktree)',
        goal: 'Finish cleanly in worktree',
        cwd: repoDir,
        preset: 'ship',
        useWorktree: true,
      });
      const provisioned = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      const activeWt = provisioned.worktree!;

      // Simulate WorkSession A finishing inside its isolated worktree, merging, pushing, and cleaning up
      const wtPath = activeWt.worktreePath;
      const wtBranch = activeWt.branch;
      await fs.writeFile(path.join(wtPath, 'session-a.ts'), 'export const a = 1;\n', 'utf8');
      git(wtPath, ['add', 'session-a.ts']);
      git(wtPath, ['commit', '-m', 'feat: session A']);
      git(repoDir, ['merge', '--ff-only', wtBranch]);
      git(repoDir, ['push', 'origin', 'main']);
      git(repoDir, ['worktree', 'remove', wtPath]);
      app.store.updateWorkSession(ws.id, {
        worktree: {
          ...activeWt,
          status: 'cleaned',
          cleanedAt: new Date().toISOString(),
        },
      });
      // Concurrent WorkSession B leaves unrelated uncommitted changes in the shared main repo
      await fs.writeFile(concurrentFile, 'export const b = 2;\n', 'utf8');
      await fs.writeFile(path.join(repoDir, 'README.md'), '# concurrent edit by B\n', 'utf8');

      // Case 1: no task artifacts / touchedInRepo (cleaned worktree root only via extraRepoRoots)
      const finished = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'complete session A',
        emitHandoff: false,
      }).promise;

      expect(gateResult?.['ok'], JSON.stringify(gateResult)).toBe(true);
      expect(Array.isArray(gateResult?.['deliveryWarnings'])).toBe(true);
      expect((gateResult?.['deliveryWarnings'] as string[]).join(' ')).toContain('Ignored unrelated uncommitted changes');
      expect(finished.session.status).toBe('done');
    } finally {
      app.close();
    }
  });

  it('allows session_complete in shared main repo when dirty paths do not intersect touchedInRepo, but STILL blocks when touched files are dirty or untracked dir overlaps or unpushed commits remain', async () => {
    const root = await makeTempDir('orc-issue10-main-');
    const orcHome = path.join(root, 'orc-home');
    const { repoDir } = await initRepoWithBareRemote(root, 'shared-main');
    const fileA = path.join(repoDir, 'a.ts');
    const fileB = path.join(repoDir, 'b.ts');
    await fs.writeFile(fileA, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(fileB, 'export const b = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'chore: add a and b']);
    git(repoDir, ['push', 'origin', 'main']);

    let mode: 'disjoint' | 'own_dirty' | 'own_untracked_dir' | 'unpushed_plus_other_dirty' = 'disjoint';
    let lastGate: Record<string, unknown> | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const touched =
        mode === 'own_untracked_dir' ? path.join(repoDir, 'newdir', 'inside.ts') : fileA;
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_issue10',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: `tc_${mode}`,
        toolName: 'edit_file',
        input: { Path: touched },
      });
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const out = await completeTool!.execute(
        { verificationSummary: 'verified' },
        { signal: req.signal },
      );
      lastGate = JSON.parse(out.content) as Record<string, unknown>;
      return { text: 'ok' };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      // 1. Disjoint dirty file (b.ts dirty, session only touched clean a.ts) -> PASS with warning
      mode = 'disjoint';
      await fs.writeFile(fileB, 'export const b = 999;\n', 'utf8');
      const fin1 = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'Disjoint dirty test',
        goal: 'only touch a.ts',
        input: 'complete',
        cwd: repoDir,
        useWorktree: false,
        emitHandoff: false,
      }).promise;
      expect(lastGate?.['ok']).toBe(true);
      expect(fin1.session.status).toBe('done');
      expect((lastGate?.['deliveryWarnings'] as string[] | undefined)?.length).toBe(1);

      // 2. Own file dirty (a.ts dirty, session touched a.ts) -> STILL BLOCKED
      mode = 'own_dirty';
      await fs.writeFile(fileA, 'export const a = 2;\n', 'utf8');
      const fin2 = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'Own dirty test',
        goal: 'touch a.ts',
        input: 'complete',
        cwd: repoDir,
        useWorktree: false,
        emitHandoff: false,
      }).promise;
      expect(lastGate?.['ok']).toBe(false);
      expect(lastGate?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(fin2.session.status).toBe('waiting');

      // 3. Untracked directory overlap (newdir/inside.ts touched, git reports ?? newdir/) -> STILL BLOCKED
      await git(repoDir, ['checkout', '--', 'a.ts']);
      mode = 'own_untracked_dir';
      await fs.mkdir(path.join(repoDir, 'newdir'), { recursive: true });
      await fs.writeFile(path.join(repoDir, 'newdir', 'inside.ts'), 'export const x = 1;\n', 'utf8');
      const fin3 = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'Untracked dir overlap test',
        goal: 'touch newdir/inside.ts',
        input: 'complete',
        cwd: repoDir,
        useWorktree: false,
        emitHandoff: false,
      }).promise;
      expect(lastGate?.['ok']).toBe(false);
      expect(lastGate?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(fin3.session.status).toBe('waiting');
      await fs.rm(path.join(repoDir, 'newdir'), { recursive: true, force: true });

      // 4. Disjoint dirty b.ts + unpushed commit on a.ts -> STILL BLOCKED for unpushed_commits only
      mode = 'unpushed_plus_other_dirty';
      await fs.writeFile(fileA, 'export const a = 3;\n', 'utf8');
      git(repoDir, ['add', 'a.ts']);
      git(repoDir, ['commit', '-m', 'feat: unpushed a']);
      const fin4 = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'Unpushed plus unrelated dirty test',
        goal: 'touch a.ts',
        input: 'complete',
        cwd: repoDir,
        useWorktree: false,
        emitHandoff: false,
      }).promise;
      expect(lastGate?.['ok']).toBe(false);
      expect(lastGate?.['reason']).toBe('delivery_gate_pending_git_changes');
      const pendingRepos = lastGate?.['pendingRepos'] as Array<{ pendingItems: string[] }>;
      expect(pendingRepos[0]?.pendingItems).toEqual(['unpushed_commits']);
      expect(fin4.session.status).toBe('waiting');
    } finally {
      app.close();
    }
  });

  it('still blocks session_complete when an active isolated worktree has uncommitted changes', async () => {
    const root = await makeTempDir('orc-issue10-active-wt-');
    const orcHome = path.join(root, 'orc-home');
    const { repoDir } = await initRepoWithBareRemote(root, 'active-wt-repo');

    let gateResult: Record<string, unknown> | undefined;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const out = await completeTool!.execute(
        { verificationSummary: 'verified' },
        { signal: req.signal },
      );
      gateResult = JSON.parse(out.content) as Record<string, unknown>;
      return { text: 'done' };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: 'Active dirty worktree',
        goal: 'Should block on dirty worktree',
        cwd: repoDir,
        preset: 'fix',
        useWorktree: true,
      });
      const provisioned = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      const wtPath = provisioned.worktree!.worktreePath;
      // Leave an uncommitted file inside this session's own active isolated worktree
      await fs.writeFile(path.join(wtPath, 'generated.ts'), 'export const g = 1;\n', 'utf8');

      const finished = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'complete',
        emitHandoff: false,
      }).promise;

      expect(gateResult?.['ok']).toBe(false);
      expect(gateResult?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(finished.session.status).toBe('waiting');
    } finally {
      app.close();
    }
  });

  it('F-3: aggregates touched paths across all multi-turn runs (not oldest run) and blocks on dirty file from a later turn', async () => {
    const root = await makeTempDir('orc-f3-multirun-');
    const orcHome = path.join(root, 'orc-home');
    const { repoDir } = await initRepoWithBareRemote(root, 'multi-run');
    const cleanFile = path.join(repoDir, 'turn1.ts');
    const dirtyFile = path.join(repoDir, 'turn2.ts');
    await fs.writeFile(cleanFile, 'export const t1 = 1;\n', 'utf8');
    await fs.writeFile(dirtyFile, 'export const t2 = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'chore: init files']);
    git(repoDir, ['push', 'origin', 'main']);

    let turn = 0;
    let lastGate: Record<string, unknown> | undefined;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      turn += 1;
      if (turn === 1) {
        // Older run: touches turn1.ts (clean)
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_t1',
          sessionId: req.sessionId,
          sequence: 1,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_t1',
          toolName: 'edit_file',
          input: { Path: cleanFile },
        });
        return { text: 'turn 1 done' };
      }
      if (turn === 2) {
        // Newer run: touches turn2.ts and leaves it dirty!
        await fs.writeFile(dirtyFile, 'export const t2 = 2;\n', 'utf8');
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_t2',
          sessionId: req.sessionId,
          sequence: 1,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_t2',
          toolName: 'edit_file',
          input: { Path: dirtyFile },
        });
        return { text: 'turn 2 edited' };
      }
      // Turn 3: calls session_complete with NO new tool calls of its own
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const out = await completeTool!.execute(
        { verificationSummary: 'verified' },
        { signal: req.signal },
      );
      lastGate = JSON.parse(out.content) as Record<string, unknown>;
      return { text: 'attempt complete' };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: 'Multi-turn runs check',
        goal: 'Ensure session_complete scans all runs',
        cwd: repoDir,
        preset: 'ship',
        useWorktree: false,
      });

      await app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'turn 1', emitHandoff: false }).promise;
      await app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'turn 2', emitHandoff: false }).promise;
      const fin3 = await app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'complete', emitHandoff: false }).promise;

      expect(lastGate?.['ok']).toBe(false);
      expect(lastGate?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(fin3.session.status).toBe('waiting');
    } finally {
      app.close();
    }
  });

  it('F-3: remaps cleaned worktree touched paths to main repoRoot (blocks squash/--no-commit leftovers) and blocks on main repo merge conflicts', async () => {
    const root = await makeTempDir('orc-f3-cleaned-squash-');
    const orcHome = path.join(root, 'orc-home');
    const { repoDir } = await initRepoWithBareRemote(root, 'squash-repo');

    let phase: 'record_wt_edit' | 'try_complete' = 'record_wt_edit';
    let wtPath = '';
    let gateResult: Record<string, unknown> | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (phase === 'record_wt_edit') {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_wt',
          sessionId: req.sessionId,
          sequence: 1,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_wt',
          toolName: 'edit_file',
          input: { Path: path.join(wtPath, 'squashed.ts') },
        });
        return { text: 'edited in worktree' };
      }
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const out = await completeTool!.execute(
        { verificationSummary: 'verified' },
        { signal: req.signal },
      );
      gateResult = JSON.parse(out.content) as Record<string, unknown>;
      return { text: 'attempt complete' };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      // Subcase A: squash merge leftover (staged in main, aheadCount=0, unmergedCount=0, worktree cleaned)
      const ws = app.workSessions.createWorkSession({
        title: 'Cleaned worktree squash leftover',
        goal: 'Should block uncommitted squash merge of own file',
        cwd: repoDir,
        preset: 'ship',
        useWorktree: true,
      });
      const provisioned = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      const activeWt = provisioned.worktree!;
      wtPath = activeWt.worktreePath;
      const wtBranch = activeWt.branch;

      await app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'edit in wt', emitHandoff: false }).promise;
      await fs.writeFile(path.join(wtPath, 'squashed.ts'), 'export const s = 1;\n', 'utf8');
      git(wtPath, ['add', 'squashed.ts']);
      git(wtPath, ['commit', '-m', 'feat: squashed file']);
      git(repoDir, ['merge', '--squash', wtBranch]);
      git(repoDir, ['worktree', 'remove', wtPath]);
      app.store.updateWorkSession(ws.id, {
        worktree: {
          ...activeWt,
          status: 'cleaned',
          cleanedAt: new Date().toISOString(),
        },
      });

      phase = 'try_complete';
      const finSquash = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'complete',
        emitHandoff: false,
      }).promise;
      expect(gateResult?.['ok']).toBe(false);
      expect(gateResult?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(finSquash.session.status).toBe('waiting');

      // Subcase B: clean repo + cleaned worktree, but main repo has active merge conflict (UU)
      git(repoDir, ['reset', '--hard', 'HEAD']);
      git(repoDir, ['clean', '-fd']);
      git(repoDir, ['checkout', '-b', 'conflict-branch']);
      await fs.writeFile(path.join(repoDir, 'README.md'), '# branch side\n', 'utf8');
      git(repoDir, ['add', 'README.md']);
      git(repoDir, ['commit', '-m', 'branch edit']);
      git(repoDir, ['checkout', 'main']);
      await fs.writeFile(path.join(repoDir, 'README.md'), '# main side\n', 'utf8');
      git(repoDir, ['add', 'README.md']);
      git(repoDir, ['commit', '-m', 'main edit']);
      git(repoDir, ['push', 'origin', 'main']);
      try {
        git(repoDir, ['merge', 'conflict-branch']);
      } catch {
        // Expected merge conflict leaving UU on README.md
      }

      const finConflict = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'complete during conflict',
        emitHandoff: false,
      }).promise;
      expect(gateResult?.['ok']).toBe(false);
      expect(gateResult?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(finConflict.session.status).toBe('waiting');
    } finally {
      app.close();
    }
  });
});

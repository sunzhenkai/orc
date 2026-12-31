import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  expandHomeAndResolve,
  inspectGitDeliveryState,
  resolveGitCommonRepoRoot,
} from '../src/adapters/git/git-delivery-inspector.js';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { TurnDangerGrantStore } from '../src/domain/permission-policy.js';
import { BUILT_IN_ROLE_SPECS } from '../src/domain/roles.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim();
}

describe('Git delivery inspection & confirmation-based push permissions', () => {
  it('resolves Markdown links, file:// URIs, and line anchors via expandHomeAndResolve', async () => {
    const root = await makeTempDir('orc-git-path-resolve-');
    const file = path.join(root, 'src', 'app.ts');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'export const ok = true;\n', 'utf8');

    expect(expandHomeAndResolve(`[app.ts](file://${file}#L10-L20)`, root)).toBe(file);
    expect(expandHomeAndResolve(`\`src/app.ts:42\` — updated`, root)).toBe(file);
    expect(expandHomeAndResolve('https://example.com/pr/1', root)).toBeUndefined();
  });

  it('resolves common repo root for linked worktree and ignores deleted .worktrees paths instead of climbing into outer meta-workspace', async () => {
    const root = await makeTempDir('orc-git-wt-common-');
    const metaDir = path.join(root, 'meta');
    const subBare = path.join(root, 'sub.git');
    const subDir = path.join(metaDir, 'repos', 'sub');
    const subWt = path.join(metaDir, '.worktrees', 's-211-sub');

    await fsp.mkdir(metaDir, { recursive: true });
    git(metaDir, ['init', '-b', 'main']);
    git(metaDir, ['config', 'user.email', 'test@example.com']);
    git(metaDir, ['config', 'user.name', 'Test']);
    await fsp.writeFile(path.join(metaDir, 'README.md'), 'meta\n', 'utf8');
    git(metaDir, ['add', '.']);
    git(metaDir, ['commit', '-m', 'init meta']);

    await fsp.mkdir(subBare, { recursive: true });
    git(subBare, ['init', '--bare', '-b', 'main']);
    await fsp.mkdir(path.dirname(subDir), { recursive: true });
    git(path.dirname(subDir), ['clone', subBare, subDir]);
    git(subDir, ['config', 'user.email', 'test@example.com']);
    git(subDir, ['config', 'user.name', 'Test']);
    await fsp.writeFile(path.join(subDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    git(subDir, ['add', '.']);
    git(subDir, ['commit', '-m', 'init sub']);
    git(subDir, ['push', '-u', 'origin', 'main']);

    git(subDir, ['worktree', 'add', '-b', 'session/s-211', subWt, 'main']);
    const wtFile = path.join(subWt, 'index.ts');
    expect(await resolveGitCommonRepoRoot(wtFile, metaDir)).toBe(subDir);

    await fsp.writeFile(wtFile, 'export const v = 2;\n', 'utf8');
    git(subWt, ['add', '.']);
    git(subWt, ['commit', '-m', 'feat: update']);
    git(subDir, ['merge', '--ff-only', 'session/s-211']);
    git(subDir, ['worktree', 'remove', subWt]);

    // Deleted worktree path must NOT fall back to outer meta-workspace
    const snapWithoutExtra = await inspectGitDeliveryState({
      touchedPaths: [wtFile],
      cwd: metaDir,
    });
    expect(snapWithoutExtra.repos.map((r) => r.repoRoot)).not.toContain(metaDir);

    // Passing preserved repoRoot via extraRepoRoots still detects unpushed commits on subDir
    const snapWithRepoRoot = await inspectGitDeliveryState({
      touchedPaths: [wtFile],
      cwd: metaDir,
      extraRepoRoots: [subDir],
    });
    expect(snapWithRepoRoot.hasPendingDelivery).toBe(true);
    expect(snapWithRepoRoot.repos[0]?.repoRoot).toBe(subDir);
    expect(snapWithRepoRoot.repos[0]?.pendingItems).toContain('unpushed_commits');
  });

  it('allows non-force git push after user confirmation (text or quick action) without deliveryActionId while still blocking --force', async () => {
    const root = await makeTempDir('orc-push-confirm-');
    const bareDir = path.join(root, 'origin.git');
    const workDir = path.join(root, 'repo');
    const orcHome = path.join(root, 'orc-home');

    await fsp.mkdir(bareDir, { recursive: true });
    git(bareDir, ['init', '--bare', '-b', 'main']);
    git(root, ['clone', bareDir, workDir]);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'user.name', 'Test']);
    git(workDir, ['checkout', '-B', 'main']);
    await fsp.writeFile(path.join(workDir, 'a.txt'), 'a\n', 'utf8');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', 'init']);
    git(workDir, ['push', '-u', 'origin', 'main']);
    await fsp.writeFile(path.join(workDir, 'a.txt'), 'b\n', 'utf8');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', 'second']);

    const decisions: Array<{ cmd: string; outcome: string; reason?: string }> = [];
    let wsTurn = 0;
    const bridge = new FakeBridge(async (req) => {
      if (req.agentMode !== 'work_session') {
        return { text: '{"headline":"ok","conclusion":"ok"}' };
      }
      wsTurn += 1;
      if (wsTurn === 1) {
        return { text: '已本地提交，请确认是否推送到 origin/main。' };
      }
      const handler = buildPermissionHandler({
        mode: 'auto',
        agentMode: 'work_session',
        cwd: workDir,
        dangerGuard: true,
        approvalScope: req.approvalScope,
        turnDangerGrants: req.turnDangerGrants,
      });
      const sig = new AbortController().signal;
      for (const cmd of [
        `git -C ${workDir} push origin main`,
        `git -C ${workDir} push --force origin main`,
      ]) {
        const res = await handler(
          { requestId: `r-${cmd}`, toolName: 'run_command', toolKind: 'execute', input: { command: cmd } },
          sig,
        );
        decisions.push({ cmd, outcome: res.outcome, reason: res.reason });
      }
      return { text: 'done' };
    });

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
      app.agents.useProvider('mock-openai');
      app.agents.setDefaultHarnessKind('native');
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: 'Push confirmation without deliveryActionId',
        goal: 'Modify file and push after confirmation',
        cwd: workDir,
        useWorktree: false,
      });

      const r1 = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'prepare commit',
      }).promise;
      expect(r1.outcome).toBe('completed');

      // Plain-text user confirmation without any deliveryActionId must authorize standard non-force git push
      const r2 = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: '选 1：密钥扫描并推送到 origin/main',
        explicitConfirmationMeta: {
          selectedActionLabel: '密钥扫描并推送到 origin/main',
          selectedActionPrompt: '选 1：密钥扫描并推送到 origin/main',
        },
      }).promise;
      expect(r2.outcome).toBe('completed');

      expect(decisions).toHaveLength(2);
      expect(decisions[0]?.outcome).toBe('allow');
      expect(decisions[0]?.reason).toBe('user_granted_turn_danger:remote_publish');
      expect(decisions[1]?.outcome).toBe('deny');

      // Free-form text reply without explicitConfirmationMeta must also authorize standard non-force git push
      decisions.length = 0;
      const r3 = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: '直接推送到 origin/main 吧',
      }).promise;
      expect(r3.outcome).toBe('completed');
      expect(decisions).toHaveLength(2);
      expect(decisions[0]?.outcome).toBe('allow');
      expect(decisions[1]?.outcome).toBe('deny');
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

  it('keeps TurnDangerGrantStore scoped and forbids force push in @helper prompt', () => {
    const store = new TurnDangerGrantStore();
    expect(store.getActiveGrants('wses_none')).toEqual([]);
    expect(BUILT_IN_ROLE_SPECS.helper.systemPrompt).toContain('--force');
  });
});

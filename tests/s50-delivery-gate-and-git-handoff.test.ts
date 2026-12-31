import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGitDeliveryQuickActions,
  extractTouchedPathsFromRunEvents,
  extractTouchedPathsFromTools,
  inspectGitDeliveryState,
} from '../src/adapters/git/git-delivery-inspector.js';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import {
  buildDeliveryWrapupProtocolLines,
  buildWorkSessionPresetSystemDirective,
  resolvePresetLaunchConfig,
} from '../src/domain/work-session-presets.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'orc-test',
      GIT_AUTHOR_EMAIL: 'orc-test@example.com',
      GIT_COMMITTER_NAME: 'orc-test',
      GIT_COMMITTER_EMAIL: 'orc-test@example.com',
    },
  });
  return stdout.trim();
}

async function initRepoWithBareRemote(
  parentDir: string,
  name: string,
): Promise<{ readonly repoDir: string; readonly remoteDir: string }> {
  const remoteDir = path.join(parentDir, `${name}.git`);
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(remoteDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '-b', 'main']);
  await git(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
  await git(repoDir, ['add', 'README.md']);
  await git(repoDir, ['commit', '-m', 'chore: init']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);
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
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 50: Delivery Gate, Real Git Status Handoff Injection, and $ship Completion Discipline', () => {
  it('instructs $ship preset not to close via session_complete while uncommitted/unmerged/undeployed changes remain', () => {
    const ship = resolvePresetLaunchConfig('ship');
    const directive = buildWorkSessionPresetSystemDirective({
      code: 'S-29',
      status: 'active',
      policy: ship.policy,
    });
    expect(directive).toBeDefined();
    expect(directive).toContain('Delivery Wrap-up Protocol');
    expect(directive).toContain('uncommitted/unmerged/unpushed');
    expect(directive).toContain('session_complete');
    const protocol = buildDeliveryWrapupProtocolLines().join('\n');
    expect(protocol).toContain('uncommitted, unmerged, unpushed');
    expect(protocol).toContain('do **NOT** call `session_complete`');
    expect(protocol).toContain('waiting');
  });

  it('extracts touched file paths from mutating tool calls and ignores readonly tools', () => {
    const cwd = '/tmp/workspace-root';
    const touched = extractTouchedPathsFromTools(
      [
        { name: 'read_file', input: { Path: '/tmp/workspace-root/repos/app/a.ts' } },
        { name: 'run_command', input: { CommandLine: 'pnpm test' } },
        { name: 'edit_file', input: { Path: 'repos/app/src/NotesPage.tsx' } },
        { name: 'write_file', input: { file_path: '/tmp/workspace-root/repos/app/src/doc-search.ts' } },
        {
          name: 'apply_patch',
          input: {
            patch: [
              '*** Begin Patch',
              '*** Update File: repos/app/src/NotesHomePage.tsx',
              '*** End Patch',
            ].join('\n'),
          },
        },
        { name: 'default_api:edit_file', title: 'File repos/app/src/index.css' },
      ],
      cwd,
    );

    expect(touched).toEqual([
      '/tmp/workspace-root/repos/app/src/NotesPage.tsx',
      '/tmp/workspace-root/repos/app/src/doc-search.ts',
      '/tmp/workspace-root/repos/app/src/NotesHomePage.tsx',
      '/tmp/workspace-root/repos/app/src/index.css',
    ]);

    const fromEvents = extractTouchedPathsFromRunEvents(
      [
        {
          id: 1,
          runId: 'run_1',
          type: 'tool.started',
          payload: { toolName: 'edit_file', input: { Path: 'repos/app/src/NotesPage.tsx' } },
          createdAt: new Date().toISOString(),
        },
        {
          id: 2,
          runId: 'run_1',
          type: 'tool.started',
          payload: { toolName: 'read_file', input: { Path: 'repos/app/README.md' } },
          createdAt: new Date().toISOString(),
        },
      ],
      cwd,
    );
    expect(fromEvents).toEqual(['/tmp/workspace-root/repos/app/src/NotesPage.tsx']);
  });

  it('inspects real Git delivery states across nested repo, linked worktree, unpushed commit, and clean synced repo', async () => {
    const root = await makeTempDir('orc-s50-git-');
    const workspaceDir = path.join(root, 'workspace');
    const reposDir = path.join(workspaceDir, 'repos');
    await fs.mkdir(reposDir, { recursive: true });
    const { repoDir } = await initRepoWithBareRemote(reposDir, 'demo-app');

    // 1. Uncommitted edit + untracked file in nested repo (like ~/projects -> repos/private/demo-app)
    const readmePath = path.join(repoDir, 'README.md');
    const newFilePath = path.join(repoDir, 'doc-search.ts');
    await fs.writeFile(readmePath, '# demo updated\n', 'utf8');
    await fs.writeFile(newFilePath, 'export const search = true;\n', 'utf8');

    const dirtySnap = await inspectGitDeliveryState({
      touchedPaths: [readmePath, newFilePath],
      cwd: workspaceDir,
    });
    expect(dirtySnap.hasPendingDelivery).toBe(true);
    expect(dirtySnap.repos).toHaveLength(1);
    expect(dirtySnap.repos[0]!.repoName).toBe('demo-app');
    expect(dirtySnap.repos[0]!.branch).toBe('main');
    expect(dirtySnap.repos[0]!.isWorktree).toBe(false);
    expect(dirtySnap.repos[0]!.dirtyCount).toBe(1);
    expect(dirtySnap.repos[0]!.untrackedCount).toBe(1);
    expect(dirtySnap.repos[0]!.pendingItems).toEqual(['uncommitted_changes']);
    const dirtyActions = buildGitDeliveryQuickActions(dirtySnap);
    expect(dirtyActions.map((a) => a.label)).toContain('提交并推送改动');

    // 2. Committed locally on main, not pushed to origin
    await git(repoDir, ['add', 'README.md', 'doc-search.ts']);
    await git(repoDir, ['commit', '-m', 'feat: add doc search']);

    const unpushedSnap = await inspectGitDeliveryState({
      touchedPaths: [readmePath],
      cwd: workspaceDir,
    });
    expect(unpushedSnap.hasPendingDelivery).toBe(true);
    expect(unpushedSnap.repos[0]!.dirtyCount).toBe(0);
    expect(unpushedSnap.repos[0]!.aheadCount).toBe(1);
    expect(unpushedSnap.repos[0]!.pendingItems).toEqual(['unpushed_commits']);
    expect(buildGitDeliveryQuickActions(unpushedSnap).map((a) => a.label)).toContain('推送到远端');

    // 3. Pushed cleanly to origin -> no pending delivery
    await git(repoDir, ['push', 'origin', 'main']);
    const cleanSnap = await inspectGitDeliveryState({
      touchedPaths: [readmePath],
      cwd: workspaceDir,
    });
    expect(cleanSnap.hasPendingDelivery).toBe(false);
    expect(cleanSnap.repos[0]!.pendingItems).toEqual([]);
    expect(buildGitDeliveryQuickActions(cleanSnap)).toEqual([]);

    // 4. Linked worktree feature branch with committed unmerged work
    const wtDir = path.join(workspaceDir, 'worktrees', 'P-50', 'demo-app');
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    await git(repoDir, ['worktree', 'add', '-b', 'feat/search-wt', wtDir, 'main']);
    const wtFile = path.join(wtDir, 'wt.ts');
    await fs.writeFile(wtFile, 'export const wt = 1;\n', 'utf8');
    await git(wtDir, ['add', 'wt.ts']);
    await git(wtDir, ['commit', '-m', 'feat: worktree change']);

    const wtSnap = await inspectGitDeliveryState({
      touchedPaths: [wtFile],
      cwd: workspaceDir,
    });
    expect(wtSnap.hasPendingDelivery).toBe(true);
    expect(wtSnap.repos[0]!.isWorktree).toBe(true);
    expect(wtSnap.repos[0]!.branch).toBe('feat/search-wt');
    expect(wtSnap.repos[0]!.unmergedCount).toBe(1);
    expect(wtSnap.repos[0]!.pendingItems).toContain('unmerged_branch');
    const wtLabels = buildGitDeliveryQuickActions(wtSnap).map((a) => a.label);
    expect(wtLabels).toEqual(['合入主分支并推送', '仅本地合入主分支']);
  });

  it('gates premature session_complete in $ship when touched Git repo is dirty and injects real Git status + quick actions into handoff', async () => {
    const orcHome = await makeTempDir('orc-s50-home-');
    const workspaceDir = await makeTempDir('orc-s50-ws-');
    const { repoDir } = await initRepoWithBareRemote(workspaceDir, 'demo-app');
    const editedFile = path.join(repoDir, 'README.md');

    let gateResultJson: Record<string, unknown> | undefined;
    let summarizerInput = '';

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        summarizerInput = req.input;
        // Simulate an LLM summarizer that forgets to mention uncommitted state and returns no quickActions
        return {
          text: JSON.stringify({
            headline: 'DemoApp 笔记与日记搜索已实现，验证全部通过',
            conclusion: '已完成笔记与日记文内查找实现，70 项单测全部通过。',
            outputs: ['修改了 README.md'],
            nextStep: '',
            quickActions: [],
          }),
        };
      }

      // Background turn: edits a file in nested git repo, tries calling session_complete,
      // and writes a reply that omits git commit/push/deploy status (the exact P-29 failure mode).
      await fs.writeFile(editedFile, '# updated by P-29 repro\n', 'utf8');
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'fake_run',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_edit_1',
        toolName: 'edit_file',
        title: `File ${editedFile}`,
        input: { Path: editedFile },
      });
      await req.onEvent?.({
        type: 'tool.completed',
        runId: 'fake_run',
        sessionId: req.sessionId,
        sequence: 2,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_edit_1',
        toolName: 'edit_file',
        content: 'ok',
      });

      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      expect(completeTool).toBeDefined();
      const toolOut = await completeTool!.execute(
        { verificationSummary: '70/70 tests passed, build passed.' },
        { signal: req.signal },
      );
      gateResultJson = JSON.parse(toolOut.content) as Record<string, unknown>;

      return {
        text: [
          '已完成 DemoApp 桌面端「笔记」与「日记」的文档内搜索支持，验收全部通过。',
          '',
          '- **日记页（NotesPage.tsx、BlockDocEditor.tsx、search-extension.ts）**：打开日记后任意焦点按 ⌘F/Ctrl+F 均直接唤起文内查找、⌘H/Ctrl+H 唤起查找与替换，findDocMatches() 升级为按文本块聚合支持跨加粗/高亮/链接匹配，自动带入单行选中文本并展开折叠块滚动居中。',
          '- **笔记页（NotesPage.tsx、NotesRenderers.tsx、doc-search.ts）**：为 blocks、markdown、text、html 及全屏阅读浮层统一接入文内查找按钮与快捷键；只读态隐藏替换入口，阅读模式下 Esc 优先关闭查找栏。',
          '- **验证**：pnpm typecheck、pnpm lint、4 组单测共 70 项、pnpm build 与 make guard 全部通过。',
        ].join('\n'),
      };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const handle = app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'demo-app : 笔记/日记 支持文档内搜索',
        goal: 'demo-app : 笔记/日记 支持文档内搜索',
        input: 'demo-app : 笔记/日记 支持文档内搜索',
        cwd: workspaceDir,
      });

      const finished = await handle.promise;

      // 1. session_complete must have gated and held the session in waiting (NOT done)
      expect(gateResultJson?.['ok']).toBe(false);
      expect(gateResultJson?.['gated']).toBe(true);
      expect(gateResultJson?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(gateResultJson?.['status']).toBe('waiting');
      expect(finished.session.status).toBe('waiting');

      // 2. Summarizer prompt received real Git delivery facts
      expect(summarizerInput).toContain('工作区 Git 交付现状（系统实测');
      expect(summarizerInput).toContain('未提交');

      // 3. Handoff is awaiting_action (NOT done), includes real artifacts, real git status, and commit/push actions
      const handoff = app.handoffs.getLatestForSession(finished.session.id);
      expect(handoff).toBeDefined();
      expect(handoff!.outcome).toBe('awaiting_action');
      expect(handoff!.artifacts.some((a) => a.endsWith('README.md'))).toBe(true);
      expect(handoff!.summaryMarkdown).toContain('Git 交付状态（实测）');
      expect(handoff!.summaryMarkdown).toContain('未提交');
      const replyLabels = (handoff!.quickActions ?? [])
        .filter((a) => a.kind === 'reply')
        .map((a) => a.label);
      expect(replyLabels).toContain('提交并推送改动');
      expect(replyLabels).toContain('仅本地 commit');
    } finally {
      app.close();
    }
  });

  it('allows session_complete when changes are committed+pushed cleanly or when force=true is explicitly passed', async () => {
    const orcHome = await makeTempDir('orc-s50-pass-home-');
    const workspaceDir = await makeTempDir('orc-s50-pass-ws-');
    const { repoDir } = await initRepoWithBareRemote(workspaceDir, 'app');
    const editedFile = path.join(repoDir, 'README.md');

    let forceMode = false;
    let lastToolResult: Record<string, unknown> | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '已完成',
            conclusion: '全部完成。',
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }

      await fs.writeFile(editedFile, `# pass test ${forceMode ? 'force' : 'clean'}\n`, 'utf8');
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'fake_run',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_edit_pass',
        toolName: 'edit_file',
        input: { Path: editedFile },
      });

      if (!forceMode) {
        await git(repoDir, ['add', 'README.md']);
        await git(repoDir, ['commit', '-m', 'feat: synced change']);
        await git(repoDir, ['push', 'origin', 'main']);
      }

      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const res = await completeTool!.execute(
        {
          verificationSummary: 'all verified',
          ...(forceMode ? { force: true } : {}),
        },
        { signal: req.signal },
      );
      lastToolResult = JSON.parse(res.content) as Record<string, unknown>;
      return { text: '已提交推送并完成。' };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      // Case A: Committed and pushed cleanly -> completes without gating
      const cleanEvent = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'Clean synced delivery',
        goal: 'Clean synced delivery',
        input: 'Clean synced delivery',
        cwd: workspaceDir,
      }).promise;
      expect(lastToolResult?.['ok']).toBe(true);
      expect(cleanEvent.session.status).toBe('done');

      // Case B: Uncommitted changes, but explicit force=true -> bypasses gate
      forceMode = true;
      const forcedEvent = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'User-approved local-only close',
        goal: 'User-approved local-only close',
        input: 'User-approved local-only close',
        cwd: workspaceDir,
      }).promise;
      expect(lastToolResult?.['ok']).toBe(true);
      expect(forcedEvent.session.status).toBe('done');
    } finally {
      app.close();
    }
  });

  it('injects real Git delivery status and worktree merge quick actions on short-reply heuristic fallback too', async () => {
    const orcHome = await makeTempDir('orc-s50-heur-home-');
    const workspaceDir = await makeTempDir('orc-s50-heur-ws-');
    const { repoDir } = await initRepoWithBareRemote(workspaceDir, 'orc');
    const wtDir = path.join(workspaceDir, 'worktrees', 'S-99', 'orc');
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    await git(repoDir, ['worktree', 'add', '-b', 'fix/demo-wt', wtDir, 'main']);
    const wtFile = path.join(wtDir, 'README.md');

    let summarizerCalled = false;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        summarizerCalled = true;
        return { text: '{}' };
      }
      await fs.writeFile(wtFile, '# worktree edit\n', 'utf8');
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'fake_run',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_wt_edit',
        toolName: 'edit_file',
        input: { Path: wtFile },
      });
      // Short reply (< 260 chars) bypasses LLM distillation -> heuristic path
      return { text: '已改完 README 并过测。' };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const finished = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: '修 README',
        goal: '修 README',
        input: '修 README',
        cwd: workspaceDir,
      }).promise;

      expect(summarizerCalled).toBe(false);
      expect(finished.session.status).toBe('waiting');
      const handoff = app.handoffs.getLatestForSession(finished.session.id);
      expect(handoff).toBeDefined();
      expect(handoff!.summarySource).toBe('heuristic');
      expect(handoff!.summaryMarkdown).toContain('Git 交付状态（实测）');
      expect(handoff!.summaryMarkdown).toContain('worktree');
      const heurLabels = (handoff!.quickActions ?? [])
        .filter((a) => a.kind === 'reply')
        .map((a) => a.label);
      expect(heurLabels).toContain('提交、合入并推送');
      expect(heurLabels).toContain('仅本地提交合入');
    } finally {
      app.close();
    }
  });

  it('keeps local-only delivery quick actions without push when repository has no remote', async () => {
    const root = await makeTempDir('orc-s50-noremote-');
    const repoDir = path.join(root, 'local-only');
    await fs.mkdir(repoDir, { recursive: true });
    await git(repoDir, ['init', '-b', 'main']);
    await fs.writeFile(path.join(repoDir, 'README.md'), '# local\n', 'utf8');
    await git(repoDir, ['add', 'README.md']);
    await git(repoDir, ['commit', '-m', 'chore: init']);

    // 1. Uncommitted edit on default branch with no remote -> no push action
    const readme = path.join(repoDir, 'README.md');
    await fs.writeFile(readme, '# local dirty\n', 'utf8');
    const dirtyNoRemote = await inspectGitDeliveryState({ touchedPaths: [readme], cwd: root });
    expect(dirtyNoRemote.repos[0]!.hasRemote).toBe(false);
    const dirtyLabels = buildGitDeliveryQuickActions(dirtyNoRemote).map((a) => a.label);
    expect(dirtyLabels).toEqual(['仅本地 commit', '先看改动 diff']);
    expect(dirtyLabels.some((l) => l.includes('推'))).toBe(false);

    await git(repoDir, ['checkout', '--', 'README.md']);

    // 2. Uncommitted worktree with no remote -> merge without push
    const wtDir = path.join(root, 'worktrees', 'P-77', 'local-only');
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    await git(repoDir, ['worktree', 'add', '-b', 'feat/local-wt', wtDir, 'main']);
    const wtFile = path.join(wtDir, 'README.md');
    await fs.writeFile(wtFile, '# wt dirty\n', 'utf8');
    const wtDirty = await inspectGitDeliveryState({ touchedPaths: [wtFile], cwd: root });
    expect(buildGitDeliveryQuickActions(wtDirty).map((a) => a.label)).toEqual([
      '提交并合入主分支',
      '仅本地 commit',
      '先看改动 diff',
    ]);

    // 3. Committed unmerged worktree with no remote -> merge without push
    await git(wtDir, ['add', 'README.md']);
    await git(wtDir, ['commit', '-m', 'feat: local wt commit']);
    const wtCommitted = await inspectGitDeliveryState({ touchedPaths: [wtFile], cwd: root });
    expect(buildGitDeliveryQuickActions(wtCommitted).map((a) => a.label)).toEqual(['合入主分支']);
  });

  it('does not penetrate up into an enclosing dirty parent meta-repo after a linked worktree is cleaned up, while still detecting deleted leaf files inside an active repo', async () => {
    const root = await makeTempDir('orc-s50-wt-clean-');
    // Parent workspace is itself a git repo with an unrelated dirty file (like ~/projects)
    await git(root, ['init', '-b', 'main']);
    await fs.writeFile(path.join(root, 'WORKSPACE.md'), '# meta workspace\n', 'utf8');
    await git(root, ['add', 'WORKSPACE.md']);
    await git(root, ['commit', '-m', 'chore: workspace init']);
    await fs.writeFile(path.join(root, 'WORKSPACE.md'), '# dirty parent workspace\n', 'utf8');

    // Nested repo + linked worktree under <root>/worktrees/P-32/orc
    const reposDir = path.join(root, 'repos');
    await fs.mkdir(reposDir, { recursive: true });
    const { repoDir } = await initRepoWithBareRemote(reposDir, 'orc');
    const wtDir = path.join(root, 'worktrees', 'P-32', 'orc');
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    await git(repoDir, ['worktree', 'add', '-b', 'fix/cleaned', wtDir, 'main']);

    const wtNestedFile = path.join(wtDir, 'src', 'feature.ts');
    await fs.mkdir(path.dirname(wtNestedFile), { recursive: true });
    await fs.writeFile(wtNestedFile, 'export const ok = true;\n', 'utf8');
    await git(wtDir, ['add', 'src/feature.ts']);
    await git(wtDir, ['commit', '-m', 'feat: cleaned worktree edit']);
    await git(repoDir, ['merge', '--ff-only', 'fix/cleaned']);
    await git(repoDir, ['push', 'origin', 'main']);

    // Remove the linked worktree and empty parent dir (leaving <root>/worktrees/ alive)
    await git(repoDir, ['worktree', 'remove', wtDir]);
    await fs.rmdir(path.dirname(wtDir));

    // Inspecting the historical touched worktree path must NOT fall back to dirty parent `root`
    const afterCleanup = await inspectGitDeliveryState({
      touchedPaths: [wtNestedFile],
      cwd: root,
    });
    expect(afterCleanup.repos).toEqual([]);
    expect(afterCleanup.hasPendingDelivery).toBe(false);

    // Contrast: deleting a leaf file inside an existing repo's `src/worktrees/` folder IS detected
    const trackedLeaf = path.join(repoDir, 'src', 'worktrees', 'helper.ts');
    await fs.mkdir(path.dirname(trackedLeaf), { recursive: true });
    await fs.writeFile(trackedLeaf, 'export const h = 1;\n', 'utf8');
    await git(repoDir, ['add', 'src/worktrees/helper.ts']);
    await git(repoDir, ['commit', '-m', 'feat: add helper']);
    await git(repoDir, ['push', 'origin', 'main']);
    await fs.unlink(trackedLeaf);

    const leafDeleted = await inspectGitDeliveryState({
      touchedPaths: [trackedLeaf],
      cwd: root,
    });
    expect(leafDeleted.hasPendingDelivery).toBe(true);
    expect(leafDeleted.repos[0]!.repoName).toBe('orc');
    expect(leafDeleted.repos[0]!.dirtyCount).toBe(1);
  });

  it('injects the slim single-round Delivery Wrap-up Protocol into WorkSessions and mutating presets, exempts $research, and adds concurrent-session guardrails to summarizer & gate guidance', async () => {
    const protocolText = buildDeliveryWrapupProtocolLines().join('\n');
    expect(protocolText).toContain('Delivery Wrap-up Protocol');
    expect(protocolText).toContain('Audit once read-only before asking');
    expect(protocolText).toContain('Bundle the full routine chain into ONE explicit choice');
    expect(protocolText).toContain('Concurrent-session isolation');
    // Must stay self-contained and never leak personal external skill coupling
    expect(protocolText).not.toMatch(/session-wrap|taskrail|way2better/iu);

    // Mutating presets reference the single-round protocol
    for (const preset of ['ship', 'fix', 'shape', 'epic'] as const) {
      const cfg = resolvePresetLaunchConfig(preset);
      const directive = buildWorkSessionPresetSystemDirective(
        { code: 'S-40', status: 'active', policy: cfg.policy },
        { hasApprovedPlan: true },
      );
      expect(directive).toContain('Delivery Wrap-up Protocol');
    }

    // Read-only $research preset does NOT inject code delivery wrap-up protocol
    const orcHome = await makeTempDir('orc-s50-proto-home-');
    const workspaceDir = await makeTempDir('orc-s50-proto-ws-');
    const { repoDir } = await initRepoWithBareRemote(workspaceDir, 'orc');
    const editedFile = path.join(repoDir, 'README.md');

    const capturedPrompts = new Map<string, string>();
    let summarizerSystemPrompt = '';
    let gateGuidance = '';

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        summarizerSystemPrompt = req.systemPrompt;
        return {
          text: JSON.stringify({
            headline: '待确认一次收尾',
            conclusion: '改动已验证，待确认一次性提交合入推送。',
            outputs: [],
            nextStep: '确认收尾方式',
            quickActions: [],
          }),
        };
      }
      if (req.input.includes('只读调研')) {
        capturedPrompts.set('research', req.systemPrompt ?? '');
        return { text: '调研完成。' };
      }
      capturedPrompts.set('fix', req.systemPrompt ?? '');
      await fs.writeFile(editedFile, '# fix change\n', 'utf8');
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_fix',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_fix',
        toolName: 'edit_file',
        input: { Path: editedFile },
      });
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const res = await completeTool!.execute({ verificationSummary: 'tests pass' }, { signal: req.signal });
      gateGuidance = String((JSON.parse(res.content) as Record<string, unknown>)['guidance'] ?? '');
      // Long reply to trigger LLM summarizer
      return {
        text: `${'修复完成并验证通过。'.repeat(40)}\n- [1] (推荐) 提交、合入 main、重建并推送 origin/main\n- [2] 仅本地提交合入`,
      };
    });

    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      await app.workSessionRunner.dispatchTurn({
        preset: 'research',
        title: '只读调研',
        goal: '只读调研',
        input: '只读调研一下架构',
        cwd: workspaceDir,
      }).promise;

      await app.workSessionRunner.dispatchTurn({
        preset: 'fix',
        title: '修复交付流程',
        goal: '修复交付流程',
        input: '修复交付流程',
        cwd: workspaceDir,
      }).promise;

      expect(capturedPrompts.get('research')).not.toContain('Delivery Wrap-up Protocol');
      expect(capturedPrompts.get('fix')).toContain('Delivery Wrap-up Protocol');
      expect(capturedPrompts.get('fix')).toContain('Concurrent-session isolation');
      expect(gateGuidance).toContain('ONE complete end-to-end delivery option');
      expect(gateGuidance).toMatch(/unrelated concurrent (?:task|session)/u);
      expect(summarizerSystemPrompt).toMatch(/其他并发(?:任务|会话)合入的无关提交/u);
      expect(summarizerSystemPrompt).toContain('保留完整收尾项为 recommended: true');
    } finally {
      app.close();
    }
  });

  it('S-182 Stage 4: undelivered Git items always route to LLM distillation even when handoffSimpleWaitRule is ON', async () => {
    const orcHome = await makeTempDir('orc-s182-s50-home-');
    const dir = await makeTempDir('orc-s182-s50-ws-');
    let distillCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        distillCalls += 1;
        return {
          text: JSON.stringify({
            headline: '存在未交付 Git 改动',
            conclusion: '目标仓库仍有未提交改动。',
            outputs: [],
            nextStep: '请确认是否提交推送',
            quickActions: [],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({
      orcHome,
      bridge,
      efficiencyFlags: { handoffSimpleWaitRule: true },
    });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Undelivered git guard',
        goal: 'Ensure undelivered git never uses simple-wait bypass',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1', title: 'T1', status: 'done' });
      app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T2', title: 'T2', status: 'done' });
      app.workSessions.transitionWorkSession(ws.id, 'waiting', { reason: 'waiting', actor: 'agent' });

      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '已完成第一批任务整理，等待你确认。',
        gitDelivery: {
          touchedPaths: [path.join(dir, 'src', 'a.ts')],
          touchedDisplayPaths: ['src/a.ts'],
          hasPendingDelivery: true,
          summaryLine: 'orc(feat/test): dirty=1, ahead=0',
          repos: [
            {
              repoRoot: dir,
              displayRoot: dir,
              repoName: 'orc',
              branch: 'feat/test',
              defaultBranch: 'main',
              isWorktree: false,
              dirtyCount: 1,
              untrackedCount: 0,
              aheadCount: 0,
              unmergedCount: 0,
              hasUpstream: true,
              hasRemote: true,
              touchedInRepo: ['src/a.ts'],
              pendingItems: ['uncommitted_changes'],
            },
          ],
        },
        durationMs: 300,
      });

      expect(handoff?.summarySource).toBe('llm');
      expect(distillCalls).toBe(1);
    } finally {
      await app.close();
    }
  });
});

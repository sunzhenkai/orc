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
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/task-handoff-service.js';
import { buildTaskPresetSystemDirective, resolvePresetLaunchConfig } from '../src/domain/task-presets.js';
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
  it('instructs $ship preset not to close via orch_complete_task while uncommitted/unmerged/undeployed changes remain', () => {
    const ship = resolvePresetLaunchConfig('ship');
    const directive = buildTaskPresetSystemDirective({
      code: 'P-29',
      status: 'running',
      policy: ship.policy,
    });
    expect(directive).toBeDefined();
    expect(directive).toContain('Delivery completion boundary');
    expect(directive).toContain('uncommitted, unmerged, unpushed');
    expect(directive).toContain('do NOT call `orch_complete_task`');
    expect(directive).toContain('verifying');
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
              '*** Update File: repos/app/src/NotesPage.tsx',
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
      '/tmp/workspace-root/repos/app/src/NotesPage.tsx',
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
    expect(buildGitDeliveryQuickActions(wtSnap).map((a) => a.label)).toContain('合入主分支');
  });

  it('gates premature orch_complete_task in $ship when touched Git repo is dirty and injects real Git status + quick actions into handoff', async () => {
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

      // Main background turn: edits a file in nested git repo, tries calling orch_complete_task,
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

      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'orch_complete_task');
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

      const handle = app.backgroundTasks.dispatchTaskTurn({
        preset: 'ship',
        title: 'demo-app : 笔记/日记 支持文档内搜索',
        problem: 'demo-app : 笔记/日记 支持文档内搜索',
        input: 'demo-app : 笔记/日记 支持文档内搜索',
        cwd: workspaceDir,
      });

      const finished = await handle.promise;

      // 1. orch_complete_task must have gated and held the task in verifying (NOT completed)
      expect(gateResultJson?.['ok']).toBe(false);
      expect(gateResultJson?.['gated']).toBe(true);
      expect(gateResultJson?.['reason']).toBe('delivery_gate_pending_git_changes');
      expect(gateResultJson?.['status']).toBe('verifying');
      expect(finished.status).toBe('verifying');

      // 2. Summarizer prompt received real Git delivery facts
      expect(summarizerInput).toContain('工作区 Git 交付现状（系统实测');
      expect(summarizerInput).toContain('未提交');

      // 3. Handoff is awaiting_action (NOT completed), includes real artifacts, real git status, and commit/push actions
      const handoff = app.handoffs.getLatestForTask(finished.id);
      expect(handoff).toBeDefined();
      expect(handoff!.outcome).toBe('awaiting_action');
      expect(handoff!.artifacts.some((a) => a.endsWith('README.md'))).toBe(true);
      expect(handoff!.summaryMarkdown).toContain('Git 交付状态（实测）');
      expect(handoff!.summaryMarkdown).toContain('未提交');
      const replyLabels = handoff!.quickActions
        .filter((a) => a.kind === 'reply')
        .map((a) => a.label);
      expect(replyLabels).toContain('提交并推送改动');
      expect(replyLabels).toContain('仅本地 commit');
    } finally {
      app.close();
    }
  });

  it('allows orch_complete_task when changes are committed+pushed cleanly or when force=true is explicitly passed', async () => {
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

      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'orch_complete_task');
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
      const cleanTask = await app.backgroundTasks.dispatchTaskTurn({
        preset: 'ship',
        title: 'Clean synced delivery',
        problem: 'Clean synced delivery',
        input: 'Clean synced delivery',
        cwd: workspaceDir,
      }).promise;
      expect(lastToolResult?.['ok']).toBe(true);
      expect(cleanTask.status).toBe('completed');

      // Case B: Uncommitted changes, but explicit force=true -> bypasses gate
      forceMode = true;
      const forcedTask = await app.backgroundTasks.dispatchTaskTurn({
        preset: 'ship',
        title: 'User-approved local-only close',
        problem: 'User-approved local-only close',
        input: 'User-approved local-only close',
        cwd: workspaceDir,
      }).promise;
      expect(lastToolResult?.['ok']).toBe(true);
      expect(forcedTask.status).toBe('completed');
    } finally {
      app.close();
    }
  });

  it('injects real Git delivery status and worktree merge quick actions on short-reply heuristic fallback too', async () => {
    const orcHome = await makeTempDir('orc-s50-heur-home-');
    const workspaceDir = await makeTempDir('orc-s50-heur-ws-');
    const { repoDir } = await initRepoWithBareRemote(workspaceDir, 'orc');
    const wtDir = path.join(workspaceDir, 'worktrees', 'P-99', 'orc');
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

      const finished = await app.backgroundTasks.dispatchTaskTurn({
        preset: 'ship',
        title: '修 README',
        problem: '修 README',
        input: '修 README',
        cwd: workspaceDir,
      }).promise;

      expect(summarizerCalled).toBe(false);
      expect(finished.status).toBe('verifying');
      const handoff = app.handoffs.getLatestForTask(finished.id);
      expect(handoff).toBeDefined();
      expect(handoff!.summarySource).toBe('heuristic');
      expect(handoff!.summaryMarkdown).toContain('Git 交付状态（实测）');
      expect(handoff!.summaryMarkdown).toContain('worktree');
      expect(handoff!.quickActions.map((a) => a.label)).toContain('提交并合入主分支');
    } finally {
      app.close();
    }
  });
});

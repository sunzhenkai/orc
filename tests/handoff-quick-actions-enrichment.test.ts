import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectGitDeliveryState } from '../src/adapters/git/git-delivery-inspector.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import {
  ORC_DECISION_MARKER,
  type SessionHandoffView,
  type SessionQuickAction,
} from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd });
  return stdout.trim();
}

async function initRepoWithRemote(
  parentDir: string,
  name: string,
): Promise<{ readonly repoDir: string; readonly bareDir: string }> {
  const bareDir = path.join(parentDir, `${name}.git`);
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(bareDir, { recursive: true });
  await git(bareDir, ['init', '--bare', '-b', 'main']);
  await fs.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await fs.writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  await git(repoDir, ['add', 'README.md']);
  await git(repoDir, ['commit', '-m', 'chore: init']);
  await git(repoDir, ['remote', 'add', 'origin', bareDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);
  return { repoDir, bareDir };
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
  app.agents.useProvider('mock-openai');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Handoff quickActions enrichment & Git delivery scoping', () => {
  it('replaces heuristic Git fallback quickActions with LLM business quickActions on async (>50ms) enrichment without polluting business choices', async () => {
    const root = await makeTempDir('orc-handoff-async-qa-');
    const orcHome = path.join(root, 'orc-home');
    const { repoDir } = await initRepoWithRemote(root, 'moss-backend');
    const editedFile = path.join(repoDir, 'README.md');

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        // Slower than immediateHandoffGraceMs (20ms) -> forces async enrichment path
        await new Promise((resolve) => setTimeout(resolve, 80));
        return {
          text: JSON.stringify({
            headline: 'moss 权限码变更改用增量接口，待你二选一',
            conclusion: 'MR !60 已完成；Release v2 被 409 拦截，需决定增量接口或控制台手动补齐。',
            deliverables: [
              {
                label: 'moss-backend MR !60',
                url: 'https://gitlab.example.com/moss-backend/-/merge_requests/60',
                kind: 'mr',
              },
            ],
            dispositions: [
              {
                target: '[1] 脚本调用 authz-admin 增量接口',
                tag: '推荐',
                action: 'POST /authz/v1/admin/permissions + PATCH roles/moss_admin/permissions',
                reason: '与被 409 拦截目标等价',
              },
              {
                target: '[2] 你在 AuthZ 控制台手动操作',
                tag: '待二选一',
                action: '在 AuthZ Console 手工添加并绑定',
                reason: '自行掌控生产变更',
              },
            ],
            outputs: [],
            nextStep: '请在 [1] 与 [2] 间二选一。',
            quickActions: [
              {
                label: '同意按方案1执行增量接口',
                prompt: '确认按 [1] 执行：调用 authz-admin 增量接口补齐权限并回读验证',
                recommended: true,
              },
              {
                label: '方案2我自己控制台操作',
                prompt: '按 [2] 处理：我自己在 AuthZ 控制台手动添加权限，你暂不调用脚本',
              },
            ],
          }),
        };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '' };
      }
      await fs.writeFile(editedFile, '# moss-backend dirty\n', 'utf8');
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_s31',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_edit',
        toolName: 'edit_file',
        input: { Path: editedFile },
      });
      return {
        text: [
          '### Key Facts',
          '- moss-backend !60 已完成，5/5 单测通过；Release v2 被 409 拦截。'.repeat(6),
          '### Choices',
          '- `[1] (推荐)` 调用 authz-admin 增量接口补齐 staff.permission.manage 并绑定 moss_admin',
          '- `[2]` 由你在 AuthZ 控制台手动操作',
        ].join('\n'),
      };
    });

    const app = createOrcApp({
      orcHome,
      bridge,
      immediateHandoffGraceMs: 20,
      handoffDistillTimeoutMs: 5000,
    });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const finished = await app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: 'moss 登录权限',
        goal: 'moss 登录权限',
        input: '推进 moss AuthZ 权限补齐',
        cwd: repoDir,
      }).promise;

      await app.handoffs.waitForPendingEnrichments(finished.session.id);

      const latest = app.handoffs.getLatestForSession(finished.session.id)!;
      expect(latest.summarySource).toBe('llm');

      const replyLabels = resolveEffectiveQuickActions(latest)
        .filter((a) => a.kind === 'reply')
        .map((a) => a.label);
      expect(replyLabels).toEqual(['同意按方案1执行增量接口', '方案2我自己控制台操作']);
      expect(replyLabels).not.toContain('提交、合入并推送');
      expect(replyLabels).not.toContain('提交并推送改动');
    } finally {
      app.close();
    }
  });

  it('persists LLM quickActions on async (>50ms) enrichment for non-ship waiting sessions when grounded in selectable dispositions', async () => {
    const root = await makeTempDir('orc-handoff-async-shape-');
    const orcHome = path.join(root, 'orc-home');

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return {
          text: JSON.stringify({
            headline: '已停在认证边界，请确认操作路径',
            conclusion: '缺少个人凭据，需二选一继续。',
            dispositions: [
              {
                target: '[1] 控制台手动补齐',
                tag: '推荐',
                action: '在 AuthZ 控制台手动添加权限并绑定 moss_admin',
              },
              {
                target: '[2] 签发个人凭据后脚本调用',
                tag: '待二选一',
                action: '签发 azt 凭据写入 senv，再由脚本调用增量接口',
              },
            ],
            outputs: [],
            nextStep: '请确认是否手动在控制台配置。',
            quickActions: [
              {
                label: '我已在控制台配完，继续打tag',
                prompt: '我已在 AuthZ 控制台完成配置，请继续打 v1.0.52-pre.3',
                recommended: true,
              },
              {
                label: '我签发azt凭据后由你跑脚本',
                prompt: '我会把 azt 个人凭据写入 senv 后告诉你键名，届时由你跑增量接口',
              },
            ],
          }),
        };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '' };
      }
      return {
        text: `### Key Facts\n${'已停在认证边界，需要用户确认下一步操作方式。'.repeat(16)}`,
      };
    });

    const app = createOrcApp({
      orcHome,
      bridge,
      immediateHandoffGraceMs: 20,
      handoffDistillTimeoutMs: 5000,
    });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const finished = await app.workSessionRunner.dispatchTurn({
        preset: 'shape',
        title: 'moss 认证边界',
        goal: 'moss 认证边界',
        input: '检查 authz 增量接口权限',
        cwd: root,
      }).promise;

      await app.handoffs.waitForPendingEnrichments(finished.session.id);

      const latest = app.handoffs.getLatestForSession(finished.session.id)!;
      expect(latest.summarySource).toBe('llm');
      const replyLabels = resolveEffectiveQuickActions(latest)
        .filter((a) => a.kind === 'reply')
        .map((a) => a.label);
      expect(replyLabels).toEqual(['我已在控制台配完，继续打tag', '我签发azt凭据后由你跑脚本']);
    } finally {
      app.close();
    }
  });

  it('preserves explicit orc-quick-actions structured block replies across async LLM enrichment', async () => {
    const root = await makeTempDir('orc-handoff-struct-block-');
    const orcHome = path.join(root, 'orc-home');

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return {
          text: JSON.stringify({
            headline: '异步提炼标题',
            conclusion: '异步提炼结论。',
            dispositions: [],
            outputs: [],
            nextStep: '请选择。',
            quickActions: [
              {
                label: 'LLM 改写后的按钮',
                prompt: 'LLM 改写后的指令',
                recommended: true,
              },
            ],
          }),
        };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '' };
      }
      return {
        text: [
          '### Conclusion & Decision',
          '确定性选项测试。'.repeat(25),
          '<!-- orc-quick-actions: [{"label":"确定性方案A","prompt":"按确定性方案A执行","recommended":true},{"label":"确定性方案B","prompt":"按确定性方案B执行"}] -->',
        ].join('\n'),
      };
    });

    const app = createOrcApp({
      orcHome,
      bridge,
      immediateHandoffGraceMs: 20,
      handoffDistillTimeoutMs: 5000,
    });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const finished = await app.workSessionRunner.dispatchTurn({
        preset: 'shape',
        title: '确定性协议测试',
        goal: '确定性协议测试',
        input: '给出确定性选项',
        cwd: root,
      }).promise;

      await app.handoffs.waitForPendingEnrichments(finished.session.id);

      const latest = app.handoffs.getLatestForSession(finished.session.id)!;
      expect(latest.summarySource).toBe('llm');
      const replyLabels = resolveEffectiveQuickActions(latest)
        .filter((a) => a.kind === 'reply')
        .map((a) => a.label);
      expect(replyLabels).toEqual(['确定性方案A', '确定性方案B']);
    } finally {
      app.close();
    }
  });

  it('self-heals in resolveEffectiveQuickActions when persisted quickActions only have git_delivery fallback while structuredSummary has selectable dispositions', () => {
    const staleGitReplies: SessionQuickAction[] = [
      {
        id: '1',
        label: '提交、合入并推送',
        kind: 'reply',
        prompt: '提交并推送',
        recommended: true,
        source: 'git_delivery',
      },
      {
        id: 'done',
        label: '验收完成',
        kind: 'complete',
      },
    ];
    const row: SessionHandoffView = {
      id: 'hof_split_brain',
      domainId: 'dom_1',
      workSessionId: 'ws_1',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: 'moss 权限码变更改用增量接口',
      summaryMarkdown: '**结论**：待二选一',
      structuredSummary: {
        conclusion: '待二选一',
        dispositions: [
          {
            target: '[1] 脚本调用 authz-admin 增量接口',
            tag: '推荐',
            action: 'POST /authz/v1/admin/permissions',
          },
          {
            target: '[2] 你在 AuthZ 控制台手动操作',
            tag: '待二选一',
            action: '控制台手工添加',
          },
        ],
      },
      artifacts: [],
      quickActions: staleGitReplies,
      summarySource: 'llm',
      deliveryState: 'pending',
      durationMs: 100,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      sessionCode: 'S-31',
      sessionTitle: 'moss',
    };

    const replyLabels = resolveEffectiveQuickActions(row)
      .filter((a) => a.kind === 'reply')
      .map((a) => a.label);
    expect(replyLabels).toEqual(['脚本调用 authz-admin 增量接口', '你在 AuthZ 控制台手动操作']);
  });

  it('disambiguates linked worktree repoName using parent repo name and scopes non-done collectGitDelivery to turn-mutated repos only', async () => {
    const root = await makeTempDir('orc-wt-reponame-');
    const orcHome = path.join(root, 'orc-home');
    const { repoDir: backendRepo } = await initRepoWithRemote(root, 'moss-backend');
    const { repoDir: frontendRepo } = await initRepoWithRemote(root, 'moss-frontend');

    const backendWt = path.join(backendRepo, '.worktrees', 'moss-auth-nav');
    const frontendWt = path.join(frontendRepo, '.worktrees', 'moss-auth-nav');
    await fs.mkdir(path.dirname(backendWt), { recursive: true });
    await fs.mkdir(path.dirname(frontendWt), { recursive: true });
    await git(backendRepo, ['worktree', 'add', '-b', 'feat/auth-nav', backendWt, 'main']);
    await git(frontendRepo, ['worktree', 'add', '-b', 'feat/auth-nav', frontendWt, 'main']);

    const backendFile = path.join(backendWt, 'README.md');
    const frontendFile = path.join(frontendWt, 'README.md');
    await fs.writeFile(backendFile, '# backend wt dirty\n', 'utf8');
    await fs.writeFile(frontendFile, '# frontend wt dirty\n', 'utf8');

    // 1. Disambiguated repoName for identically named worktree folders across two repos
    const snap = await inspectGitDeliveryState({
      cwd: root,
      touchedPaths: [backendFile, frontendFile],
    });
    const repoNames = snap.repos.map((r) => r.repoName);
    expect(repoNames).toContain('moss-backend (moss-auth-nav)');
    expect(repoNames).toContain('moss-frontend (moss-auth-nav)');
    expect(new Set(repoNames).size).toBe(2);

    // 2. Non-done turn mutating only frontendFile must NOT drag in historical backendFile task artifacts
    let capturedSummarizerInput = '';
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        capturedSummarizerInput = req.input;
        return {
          text: JSON.stringify({
            headline: '前端改动待确认',
            conclusion: '已改前端文件。',
            outputs: [],
            nextStep: '请确认。',
            quickActions: [],
          }),
        };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '' };
      }
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_wt_scope',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_fe_edit',
        toolName: 'edit_file',
        input: { Path: frontendFile },
      });
      return {
        text: [
          '### Key Facts',
          `- 已更新前端配置并待确认下一步。${'详细说明。'.repeat(40)}`,
          '### Choices',
          '- `[1] (推荐)` 继续联调前端导航菜单',
          '- `[2]` 暂缓联调，先看 diff',
        ].join('\n'),
      };
    });

    const app = createOrcApp({
      orcHome,
      bridge,
      immediateHandoffGraceMs: 500,
    });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ws = app.workSessions.createWorkSession({
        title: '多仓历史隔离',
        goal: '验证非 done 轮次不回扫历史仓',
        cwd: root,
        preset: 'fix',
        useWorktree: false,
      });
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'OLD-BE',
        title: '历史后端任务',
        status: 'done',
        artifacts: [backendFile],
      });

      const finished = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: '仅更新前端配置',
      }).promise;

      await app.handoffs.waitForPendingEnrichments(finished.session.id);

      expect(capturedSummarizerInput).toContain('moss-frontend (moss-auth-nav)');
      expect(capturedSummarizerInput).not.toContain('moss-backend (moss-auth-nav)');
    } finally {
      app.close();
    }
  });
});

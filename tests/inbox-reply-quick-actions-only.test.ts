import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  extractReplyQuickActionsFromDispositions,
} from '../src/app/session-handoff-service.js';
import { TaskInboxOverlayComponent } from '../src/cli/tui/components/task-inbox-overlay.js';
import { renderInboxReplyLines } from '../src/cli/tui/inbox-summary-formatter.js';
import { t } from '../src/i18n/index.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\]8;;[^\x07]*\x07/gu, '');
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Inbox Reply-first view & quick-actions-only distillation', () => {
  const S41_RAW_REPLY = [
    '### Key Facts',
    '- 双写事实源分裂（已核实源码）：POST/DELETE `/authz/v1/admin/permissions` 与 PATCH `/authz/v1/admin/roles/{code}/permissions` 直接写投影表，不更新 `release_snapshots`。',
    '- 静默覆写与物理删数据风险：每次 Console 编辑角色或发布 Release，Activate 会用快照覆盖投影表并调用 `PruneMissing` 物理删除缺失权限。',
    '',
    '### Conclusion & Decision',
    '- 推荐 方案 A（统一收口到 Release/Snapshot）：克隆 active snapshot → 修改对应权限/角色 → 内部调用 `ReleaseService.Upload + Activate`，投影表退回物化视图，API 契约 100% 兼容。',
    '',
    '### Questions / Risks',
    '- 方案 A 下每次变更会递增一条 Release 版本。',
    '- 线上已漂移的 moss 投影表仍需对齐一次（按 `6b8dd9b` 发布 moss v2）。',
    '',
    '### Choices',
    '- [1] (推荐) 按 方案 A 在独立 worktree 改造 authz-service 后端，根治双事实源分裂',
    '- [2] 按 方案 B 保留双写，仅在 changeRoleRelease / Activate 处加漂移拦截或自动合并',
    '- [3] 暂不改后端，先仅通过声明包发布 moss v2 恢复业务',
  ].join('\n');

  it('distills only headline + quickActions without rewriting raw reply and renders Reply-first inbox without Summary tab', async () => {
    const dir = await makeTempDir('orc-reply-only-');
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: 'authz 双写分裂，推荐方案 A 收口到 Release/Snapshot',
            quickActions: [
              {
                label: '方案 A：收口到 Release',
                prompt: '按方案 A 在独立 worktree 改造 authz-service 后端并补单测',
                description: '克隆快照走 Upload+Activate，根治双事实源',
                recommended: true,
              },
              {
                label: '方案 B：保留双写折中',
                prompt: '按方案 B 保留双写，在 Activate 处加漂移拦截或合并',
                description: '改动小但双事实源仍存',
              },
              {
                label: '先发 moss v2 止血',
                prompt: '暂不改后端，先通过声明包发布 moss v2 恢复业务',
                description: '先止住线上报错再排期根治',
              },
            ],
            deliverables: [],
            nextStep: '',
          }),
        };
      }
      return { text: S41_RAW_REPLY };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.addProvider({
        id: 'mock',
        name: 'Mock',
        kind: 'openai-compatible',
        baseUrl: 'https://mock.local/v1',
        defaultModel: 'mock-model',
        models: ['mock-model'],
        apiKey: 'unit-test-key',
      });

      const handle = app.workSessionRunner.dispatchTurn({
        title: '修复 authz admin 保存 moss 权限报错',
        goal: '排查保存权限报错并给出方案',
        input: '排查保存权限报错并给出方案',
        style: 'sage',
      });
      await handle.promise;

      const handoff = app.handoffs.getLatestForSession(handle.session.id)!;
      expect(handoff.summarySource).toBe('llm');
      expect(handoff.headline).toContain('方案 A');
      // Raw reply is preserved verbatim — key facts and plan definitions are never stripped
      expect(handoff.summaryMarkdown).toContain('### Key Facts');
      expect(handoff.summaryMarkdown).toContain('PruneMissing');
      expect(handoff.summaryMarkdown).toContain('ReleaseService.Upload + Activate');
      expect(handoff.summaryMarkdown).not.toContain('**结论**：');
      expect(handoff.summaryMarkdown).not.toContain('**处置方案**：');

      const replyActions = (handoff.quickActions ?? []).filter((a) => a.kind === 'reply');
      expect(replyActions.map((a) => a.label)).toEqual([
        '方案 A：收口到 Release',
        '方案 B：保留双写折中',
        '先发 moss v2 止血',
      ]);
      expect(replyActions[0]?.recommended).toBe(true);

      // TaskInboxOverlay opens directly in Reply view without a Summary tab or duplicate Dispositions block
      const overlay = new TaskInboxOverlayComponent(
        {
          domainSlug: 'work',
          handoffs: [handoff],
          busy: false,
          fullReplyByWorkSessionId: new Map([[handoff.workSessionId, S41_RAW_REPLY]]),
          contextMarkdownByWorkSessionId: new Map([
            [handoff.workSessionId, '### 任务上下文\n- S-41 authz'],
          ]),
        },
        () => {},
        () => {},
      );
      overlay.setMaxHeightProvider(() => 36);
      expect(overlay.getViewMode()).toBe('full');

      const rendered = stripAnsi(overlay.render(128).join('\n'));
      expect(rendered).toContain(`[${t('tui.inbox.tabFull')}]`);
      expect(rendered).toContain(t('tui.inbox.tabContext'));
      expect(rendered).not.toContain(`[${t('tui.inbox.tabSummary')}]`);
      expect(rendered).toContain('双写事实源分裂');
      expect(rendered).toContain('PruneMissing');
      // S41_RAW_REPLY already includes an explicit Choices (- [1]/- [2]/- [3]) list, so Reply view omits the duplicate Quick Actions section
      expect(rendered).not.toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
      expect(rendered).toContain('方案 A：收口到');
      expect(rendered).not.toContain(`▌ ${t('tui.inboxFmt.secDispositions')}`);
      expect(rendered).not.toContain(`▌ ${t('tui.inboxFmt.secNextStep')}`);

      // Ctrl+O toggles cleanly between Reply ('full') and Task Context ('context')
      overlay.handleInput('\x0f');
      expect(overlay.getViewMode()).toBe('context');
      overlay.handleInput('\x0f');
      expect(overlay.getViewMode()).toBe('full');
    } finally {
      await app.close();
    }
  });

  it('preserves Chinese option qualifiers (方案 A / 方案 B) during label disambiguation', () => {
    const actions = extractReplyQuickActionsFromDispositions([
      {
        target: 'authz-service 后端改造方案',
        tag: '推荐',
        action: '按方案 A 在独立 worktree 改造 permissionadmin 根治双事实源',
        reason: '彻底收口',
      },
      {
        target: 'authz-service 后端改造方案',
        tag: '可选',
        action: '按方案 B 保留双写并在 Activate 处加漂移拦截',
        reason: '改动较小',
      },
    ]);
    expect(actions).toHaveLength(2);
    expect(actions[0]!.label.startsWith('方案 A')).toBe(true);
    expect(actions[1]!.label.startsWith('方案 B')).toBe(true);
  });

  it('renderInboxReplyLines strips machine orc-quick-actions blocks and keeps deliverables clickable', () => {
    const lines = renderInboxReplyLines({
      replyMarkdown: [
        '已完成开发，MR 如下：',
        'https://git.example.com/group/app/-/merge_requests/42',
        '',
        '```orc-quick-actions',
        '[{"label":"合并 MR","prompt":"合并 MR !42","recommended":true}]',
        '```',
      ].join('\n'),
      quickActions: [
        {
          id: '1',
          label: '合并 MR',
          kind: 'reply',
          prompt: '合并 MR !42',
          description: '合入 main 并部署',
          recommended: true,
        },
      ],
      width: 120,
    });
    const plain = stripAnsi(lines.join('\n'));
    expect(plain).toContain(`▌ ${t('tui.inboxFmt.secDeliverables')}`);
    expect(plain).toContain('https://git.example.com/group/app/-/merge_requests/42');
    expect(plain).toContain('已完成开发');
    expect(plain).not.toContain('orc-quick-actions');
    expect(plain).toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
    expect(plain).toContain('$1 ★ 合并 MR — 合入 main 并部署');
  });
});

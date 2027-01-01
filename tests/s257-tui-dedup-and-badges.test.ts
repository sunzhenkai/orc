import { describe, expect, it } from 'vitest';
import { buildQuickActionsForHandoff } from '../src/app/session-handoff-service.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import {
  hasExplicitChoicesInReplyBody,
  renderInboxReplyLines,
} from '../src/cli/tui/inbox-summary-formatter.js';
import type { SessionHandoffView, SessionQuickAction } from '../src/domain/types.js';
import { t } from '../src/i18n/index.js';

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\]8;;[^\x07]*\x07/gu, '');
}

const DIRECT_DELIVERY_ACTIONS: SessionQuickAction[] = [
  {
    id: '1',
    label: '推送到远端',
    kind: 'local_delivery',
    description: '本地直执：密钥扫描 + git push demo（禁止 --force）并结束会话',
    recommended: true,
    turnGrants: ['git_push'],
    contextual: true,
    source: 'git_delivery',
    directDelivery: {
      repoPaths: ['/tmp/demo'],
      push: true,
      secretScan: true,
      completeSession: true,
      autoWrap: false,
    },
  },
  {
    id: '2',
    label: '推送并统一收尾',
    kind: 'local_delivery',
    description: '本地直执：密钥扫描 + git push demo，完成后自动触发统一收尾',
    turnGrants: ['git_push'],
    autoWrap: true,
    contextual: true,
    source: 'git_delivery',
    directDelivery: {
      repoPaths: ['/tmp/demo'],
      push: true,
      secretScan: true,
      completeSession: true,
      autoWrap: true,
    },
  },
  {
    id: '3',
    label: '暂不推送，保留本地',
    kind: 'complete',
    description: '直接验收完成并结束等待，本地提交保留不推送（不唤醒 LLM）',
    contextual: true,
    source: 'git_delivery',
  },
];

function makeHandoff(contextualReplies: readonly SessionQuickAction[]): SessionHandoffView {
  return {
    id: 'hof_s257_tui',
    domainId: 'dom_1',
    workSessionId: 'ws_s257',
    sessionCode: 'S-257',
    sessionTitle: 'Quick Actions 整改',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '本地提交完成，等待推送确认',
    summaryMarkdown: '已完成本地提交并通过单测。',
    artifacts: [],
    quickActions: buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies,
    }),
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 1200,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe('S-257 TUI: Reply Quick Actions deduplication, execution/permission badges, and direct-exec dispatch', () => {
  it('omits duplicate Quick Actions section in reply view when rawBody already contains explicit choices, and keeps it otherwise', () => {
    const bodyWithBracketChoices = [
      '本地提交已完成，请确认：',
      '',
      '### Choices',
      '- [1] 推送到远端',
      '- [2] 推送并统一收尾',
      '- [3] 暂不推送，保留本地',
    ].join('\n');
    expect(hasExplicitChoicesInReplyBody(bodyWithBracketChoices)).toBe(true);

    const dedupedLines = renderInboxReplyLines({
      replyMarkdown: bodyWithBracketChoices,
      quickActions: DIRECT_DELIVERY_ACTIONS,
      width: 120,
    });
    const dedupedPlain = stripAnsi(dedupedLines.join('\n'));
    expect(dedupedPlain).toContain('- [1] 推送到远端');
    expect(dedupedPlain).not.toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);

    const bodyWithZhOptionsHeader = [
      '已完成修复。',
      '',
      '选项：',
      '1. 推送到远端',
      '2. 暂不推送，保留本地',
    ].join('\n');
    expect(hasExplicitChoicesInReplyBody(bodyWithZhOptionsHeader)).toBe(true);

    // Plain reply with ordinary numbered steps (no choice header, no [1]/[2]) STILL renders Quick Actions with badges
    const plainBodyWithSteps = [
      '已完成改动：',
      '1. 修改了 src/app/local-delivery-executor.ts',
      '2. 运行 vitest 全部通过',
    ].join('\n');
    expect(hasExplicitChoicesInReplyBody(plainBodyWithSteps)).toBe(false);

    const withQuickLines = renderInboxReplyLines({
      replyMarkdown: plainBodyWithSteps,
      quickActions: DIRECT_DELIVERY_ACTIONS,
      width: 120,
    });
    const withQuickPlain = stripAnsi(withQuickLines.join('\n'));
    expect(withQuickPlain).toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
    expect(withQuickPlain).toContain('$1 ★ 推送到远端');
    expect(withQuickPlain).toContain(`[${t('tui.inbox.badgeDirectExec')}]`);
    expect(withQuickPlain).toContain(`[${t('tui.inbox.badgeGrantGitPush')}]`);
    expect(withQuickPlain).toContain(`[${t('tui.inbox.badgeAutoWrap')}]`);
    expect(withQuickPlain).toContain('$3   暂不推送，保留本地');
  });

  it('places local_delivery and contextual complete in suggestion row with ⚡/🤖 chips and renders execution/capability badges in preview', () => {
    const handoff = makeHandoff(DIRECT_DELIVERY_ACTIONS);
    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'work',
        handoffs: [handoff],
        busy: false,
        fullReplyByWorkSessionId: new Map([
          [handoff.workSessionId, '本地提交已完成，测试全部通过。'],
        ]),
      },
      (action) => emitted.push(action),
      () => {},
    );
    overlay.setMaxHeightProvider(() => 36);

    // Initial render shows ⚡ chips in suggestion row and system actions in system row
    const initialPlain = stripAnsi(overlay.render(128).join('\n'));
    expect(initialPlain).toContain('⚡ 1:推送到远端');
    expect(initialPlain).toContain('⚡ 2:推送并统一收尾');
    expect(initialPlain).toContain('⚡ 3:暂不推送，保留本地');

    // Shift+Tab focuses Action Bar on $1 (local_delivery with git_push)
    overlay.handleInput('\x1b[Z');
    const preview1 = stripAnsi(overlay.render(128).join('\n'));
    expect(preview1).toContain(`[${t('tui.inbox.badgeDirectExec')}]`);
    expect(preview1).toContain(`[${t('tui.inbox.badgeGrantGitPush')}]`);

    // Move right to $2 (local_delivery with git_push + autoWrap)
    overlay.handleInput('\x1b[C');
    const preview2 = stripAnsi(overlay.render(128).join('\n'));
    expect(preview2).toContain(`[${t('tui.inbox.badgeDirectExec')}]`);
    expect(preview2).toContain(`[${t('tui.inbox.badgeGrantGitPush')}]`);
    expect(preview2).toContain(`[${t('tui.inbox.badgeAutoWrap')}]`);

    // Move right to $3 (contextual complete)
    overlay.handleInput('\x1b[C');
    const preview3 = stripAnsi(overlay.render(128).join('\n'));
    expect(preview3).toContain(`[${t('tui.inbox.badgeDirectExec')}]`);
    expect(preview3).toContain('暂不推送，保留本地');

    // Space on direct-exec suggestion does NOT add to multi-select
    overlay.handleInput(' ');
    expect(overlay.getSelectedReplyIds()).toEqual([]);

    // Reply action shows 🤖 chip and 🤖续跑 preview badge
    const replyHandoff = makeHandoff([
      {
        id: '1',
        label: '按方案 A 改造',
        kind: 'reply',
        prompt: '按方案 A 改造后端并推送',
        recommended: true,
        turnGrants: ['git_push'],
      },
    ]);
    const replyOverlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'work',
        handoffs: [replyHandoff],
        busy: false,
      },
      () => {},
      () => {},
    );
    replyOverlay.setMaxHeightProvider(() => 36);
    replyOverlay.handleInput('\x1b[Z');
    const replyPlain = stripAnsi(replyOverlay.render(128).join('\n'));
    expect(replyPlain).toContain('1:按方案 A 改造');
    expect(replyPlain).toContain(`[${t('tui.inbox.badgeAgentReply')}]`);
    expect(replyPlain).toContain(`[${t('tui.inbox.badgeGrantGitPush')}]`);
  });

  it('dispatches local_delivery and contextual complete cleanly via $1/$2/$3 composer commands and Shift+Tab + Enter-confirm', () => {
    const handoff = makeHandoff(DIRECT_DELIVERY_ACTIONS);
    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'work',
        handoffs: [handoff],
        busy: false,
      },
      (action) => emitted.push(action),
      () => {},
    );
    overlay.setMaxHeightProvider(() => 36);

    // 1. Composer `$1` + Enter -> Enter emits local_delivery ($1)
    overlay.handleInput('$1');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'local_delivery',
      handoffId: handoff.id,
      sessionCode: handoff.sessionCode,
      action: { id: '1', kind: 'local_delivery' },
    });

    // 2. Composer `$2` + Enter -> Enter emits local_delivery ($2 with autoWrap)
    overlay.handleInput('$2');
    overlay.handleInput('\r');
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({
      type: 'local_delivery',
      action: { id: '2', kind: 'local_delivery', autoWrap: true },
    });

    // 3. Composer `$3` + Enter -> Enter emits complete_session
    overlay.handleInput('$3');
    overlay.handleInput('\r');
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(3);
    expect(emitted[2]).toMatchObject({
      type: 'complete_session',
      handoffId: handoff.id,
      sessionCode: handoff.sessionCode,
    });

    // 4. Shift+Tab -> press '1' -> Enter -> Enter emits local_delivery ($1)
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('1');
    overlay.handleInput('\r');
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(4);
    expect(emitted[3]).toMatchObject({
      type: 'local_delivery',
      action: { id: '1', kind: 'local_delivery' },
    });
  });
});

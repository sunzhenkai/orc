import { visibleWidth } from '@mariozechner/pi-tui';
import { describe, expect, it } from 'vitest';
import { buildQuickActionsForHandoff } from '../src/app/session-handoff-service.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { withLocale } from '../src/domain/i18n.js';
import type { SessionHandoffView, SessionQuickAction } from '../src/domain/types.js';
import { tFor } from '../src/i18n/index.js';

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

function makeHandoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2026-12-30T09:00:00.000Z';
  return {
    id: 'hof_s189_1',
    domainId: 'dom_1',
    workSessionId: 'wses_s189_1',
    sessionCode: 'S-189',
    sessionTitle: 'Inbox selection safety & custom input',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '待选择下一步处置',
    summaryMarkdown: '**结论**：本轮检查完成，请选择后续处置方式。',
    artifacts: [],
    quickActions: [],
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 2400,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeOverlay(handoffs: readonly SessionHandoffView[]): {
  readonly overlay: TaskInboxOverlayComponent;
  readonly emitted: TaskInboxAction[];
} {
  const emitted: TaskInboxAction[] = [];
  const overlay = new TaskInboxOverlayComponent(
    {
      domainSlug: 'personal',
      handoffs,
      busy: false,
    },
    (action) => emitted.push(action),
    () => {},
  );
  overlay.focused = true;
  return { overlay, emitted };
}

describe('S189: Inbox selection safety & custom-input multi-select', () => {
  it('executes default recommended multi-select and single-select system actions on Shift+Tab/Tab -> Enter when user does not type', () => {
    const multiRecHandoff = makeHandoff({
      id: 'hof_multi_rec',
      workSessionId: 'wses_1',
      sessionCode: 'S-1',
      quickActions: [
        { id: '1', label: '修复接口', kind: 'reply', prompt: '执行修复接口', recommended: true },
        { id: '2', label: '清理日志', kind: 'reply', prompt: '执行清理日志' },
        { id: '3', label: '补齐单测', kind: 'reply', prompt: '执行补齐单测', recommended: true },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const sysRecHandoff = makeHandoff({
      id: 'hof_sys_rec',
      workSessionId: 'wses_2',
      sessionCode: 'S-2',
      activePlanVersion: 1,
      activePlanStatus: 'draft',
      sessionPolicy: {
        style: 'sage',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        phaseGate: 'plan_approval',
        hasPendingDraftPlan: true,
        hasApprovedPlan: false,
      }),
    });

    const { overlay, emitted } = makeOverlay([multiRecHandoff, sysRecHandoff]);
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '3']);
    expect(overlay.isCustomInputSelected()).toBe(false);

    // Shift+Tab -> Enter arms confirm for default recommended multi-select, second Enter executes
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'reply_session',
      sessionCode: 'S-1',
      actionId: '1+3',
    });
    expect(overlay.getSelectedReplyIds()).toEqual([]);

    // Switch to sysRecHandoff -> default recommended system action `approve` is focused directly in System Actions (no ☑ checkbox state)
    overlay.handleInput('\x1b[1;5B'); // Ctrl+Down
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_sys_rec');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.getFocusedQuickAction()?.kind).toBe('approve_plan');
    expect(stripAnsi(overlay.render(120).join('\n'))).toContain('p:批准方案并执行');

    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('approve_plan');
    expect(emitted).toHaveLength(1);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual({
      type: 'approve_plan',
      handoffId: 'hof_sys_rec',
      sessionCode: 'S-2',
    });
  });

  it('submits highlighted inferred suggestion on Enter without pre-selection (via two-stage confirm)', () => {
    // 1. Handoff with NO recommended reply -> inferred reply starts unselected -> Enter targets highlighted suggestion
    const noRecHandoff = makeHandoff({
      id: 'hof_no_rec',
      quickActions: [
        { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一' },
        { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
      ],
    });
    const noRec = makeOverlay([noRecHandoff]);
    expect(noRec.overlay.getSelectedReplyIds()).toEqual([]);
    expect(noRec.overlay.isCustomInputSelected()).toBe(false);

    noRec.overlay.handleInput('\x1b[Z'); // Shift+Tab -> actions (index 0: reply 1)
    noRec.overlay.handleInput('\r');
    expect(noRec.emitted).toHaveLength(0);
    expect(noRec.overlay.getPendingSubmitConfirm()?.label).toBe('方案一');
    noRec.overlay.handleInput('\x1b'); // cancel confirm

    // Moving cursor to reply 2 -> Enter targets reply 2 (confirmed on second Enter)
    noRec.overlay.handleInput('\x1b[C'); // Right -> index 1 (reply 2)
    noRec.overlay.handleInput('\r');
    expect(noRec.emitted).toHaveLength(0);
    expect(noRec.overlay.getPendingSubmitConfirm()?.label).toBe('方案二');
    noRec.overlay.handleInput('\r');
    expect(noRec.emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: 'hof_no_rec',
        sessionCode: 'S-189',
        prompt: '执行方案二',
        actionId: '2',
        actionLabel: '方案二',
        actionPrompt: '执行方案二',
      },
    ]);

    // Moving cursor into separate System Actions (`d:验收完成`) -> two-stage confirm executes complete_session
    noRec.emitted.length = 0;
    noRec.overlay.handleInput('d');
    expect(noRec.overlay.getFocusedQuickAction()?.kind).toBe('complete');
    noRec.overlay.handleInput('\r');
    expect(noRec.overlay.getPendingSubmitConfirm()?.actionType).toBe('complete_session');
    expect(noRec.emitted).toHaveLength(0);
    noRec.overlay.handleInput('\r');
    expect(noRec.emitted).toEqual([
      { type: 'complete_session', handoffId: 'hof_no_rec', sessionCode: 'S-189' },
    ]);

    // 2. Unchecking a pre-selected recommended reply via its own hotkey ('1') -> Enter targets highlighted slot 1
    const recReplyHandoff = makeHandoff({
      id: 'hof_rec_reply',
      quickActions: [
        { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一', recommended: true },
        { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const recReply = makeOverlay([recReplyHandoff]);
    expect(recReply.overlay.getSelectedReplyIds()).toEqual(['1']);
    recReply.overlay.handleInput('\x1b[Z');
    recReply.overlay.handleInput('1'); // pressing '1' when '1' is already checked UNCHECKS '1'
    expect(recReply.overlay.getSelectedReplyIds()).toEqual([]);
    recReply.overlay.handleInput('\r');
    expect(recReply.emitted).toHaveLength(0);
    expect(recReply.overlay.getPendingSubmitConfirm()?.label).toBe('方案一');
    recReply.overlay.handleInput('\x1b'); // cancel confirm without closing

    // Pressing system hotkey 'd' clears inferred multi-select and focuses System Action 'done'; Esc when nothing checked closes
    recReply.overlay.handleInput('1');
    expect(recReply.overlay.getSelectedReplyIds()).toEqual(['1']);
    recReply.overlay.handleInput('d');
    expect(recReply.overlay.getFocusedQuickAction()?.kind).toBe('complete');
    expect(recReply.overlay.getSelectedReplyIds()).toEqual([]);
    recReply.overlay.handleInput('\x1b');
    expect(recReply.emitted).toEqual([{ type: 'close' }]);
  });

  it('supports multi-select + c:自定义输入 (via hotkey c or Space on custom slot), preserves selections while typing, and submits together for both reply and post_completion', () => {
    // 1. Contextual replies (`1` + `2`) + `c:自定义输入` via hotkey `c` -> composer -> Enter
    const replyHandoff = makeHandoff({
      id: 'hof_custom_reply',
      quickActions: [
        { id: '1', label: '先修单测', kind: 'reply', prompt: '先修复单测', recommended: true },
        { id: '2', label: '同步更新文档', kind: 'reply', prompt: '同步更新文档' },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const { overlay, emitted } = makeOverlay([replyHandoff]);
    overlay.handleInput('\x1b[Z'); // actions
    overlay.handleInput('2'); // check '2' alongside default '1'
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);

    // Press `c` -> sets customInputSelected, keeps selectedReplyIds, focuses composer
    overlay.handleInput('c');
    expect(overlay.isCustomInputSelected()).toBe(true);
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getComposerEditor().focused).toBe(true);

    // Typing text in composer MUST NOT clear selectedReplyIds while customInputSelected === true
    for (const ch of '顺便检查边界条件') {
      overlay.handleInput(ch);
    }
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);
    expect(overlay.isCustomInputSelected()).toBe(true);

    // Enter in composer arms confirm, second Enter submits BOTH selected options + custom text together
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'reply_session',
      handoffId: 'hof_custom_reply',
      actionId: '1+2',
    });
    const prompt = (emitted[0] as Extract<TaskInboxAction, { type: 'reply_session' }>).prompt;
    expect(prompt).toContain('先修复单测');
    expect(prompt).toContain('同步更新文档');
    expect(prompt).toContain('补充要求：顺便检查边界条件');
    expect(overlay.isCustomInputSelected()).toBe(false);
    expect(overlay.getSelectedReplyIds()).toEqual([]);

    // 2. Selecting custom input via cursor navigation + Space on custom-input slot at end of inferred suggestions row
    emitted.length = 0;
    overlay.handleInput('\t'); // actions
    overlay.handleInput('1'); // check '1' (index 0)
    overlay.handleInput('\x1b[C'); // index 1 ('2')
    overlay.handleInput('\x1b[C'); // index 2 (custom input slot at end of suggestions row)
    expect(overlay.getSelectedActionIndex()).toBe(2);
    overlay.handleInput(' '); // toggle custom input ON -> focuses composer
    expect(overlay.isCustomInputSelected()).toBe(true);
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);

    overlay.handleInput('仅跑核心用例');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'reply_session',
      actionId: '1',
      prompt: '先修复单测\n补充要求：仅跑核心用例',
    });

    // 3. Post-completion (`w` unified wrap on done handoff) + `c:自定义输入` -> submits userNote together
    const doneHandoff = makeHandoff({
      id: 'hof_custom_done',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'done',
        outcome: 'done',
      }),
    });
    const doneHarness = makeOverlay([doneHandoff]);
    doneHarness.overlay.handleInput('\x1b[Z');
    doneHarness.overlay.handleInput('w');
    expect(doneHarness.overlay.getSelectedReplyIds()).toEqual(['wrap']);
    doneHarness.overlay.handleInput('c');
    expect(doneHarness.overlay.isCustomInputSelected()).toBe(true);
    expect(doneHarness.overlay.getFocusArea()).toBe('composer');
    doneHarness.overlay.handleInput('重点沉淀并发锁坑点');
    expect(doneHarness.overlay.getSelectedReplyIds()).toEqual(['wrap']);
    doneHarness.overlay.handleInput('\r');
    expect(doneHarness.overlay.getPendingSubmitConfirm()?.actionType).toBe('post_completion');
    expect(doneHarness.emitted).toHaveLength(0);
    doneHarness.overlay.handleInput('\r');
    expect(doneHarness.emitted).toEqual([
      {
        type: 'post_completion',
        handoffId: 'hof_custom_done',
        sessionCode: 'S-189',
        action: 'unified',
        userNote: '重点沉淀并发锁坑点',
      },
    ]);
    expect(doneHarness.overlay.isCustomInputSelected()).toBe(false);

    // 4. Multi-select post-completion (`s` + `b`) + `c:自定义输入` -> submits both actions + userNote
    const splitPostActions: SessionQuickAction[] = [
      { id: 'memory', label: '沉淀记忆', kind: 'memory' },
      { id: 'better', label: '复利改进', kind: 'better' },
      { id: 'ack', label: '标已读', kind: 'dismiss' },
    ];
    const splitPostHandoff = makeHandoff({
      id: 'hof_custom_sb',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      quickActions: splitPostActions,
    });
    const sbHarness = makeOverlay([splitPostHandoff]);
    sbHarness.overlay.handleInput('\x1b[Z');
    sbHarness.overlay.handleInput('s');
    sbHarness.overlay.handleInput('b');
    expect(sbHarness.overlay.getSelectedReplyIds()).toEqual(['memory', 'better']);
    sbHarness.overlay.handleInput('c');
    expect(sbHarness.overlay.getFocusArea()).toBe('composer');
    sbHarness.overlay.handleInput('聚焦接口回归');
    sbHarness.overlay.handleInput('\r');
    expect(sbHarness.overlay.getPendingSubmitConfirm()?.actionType).toBe('post_completion');
    expect(sbHarness.emitted).toHaveLength(0);
    sbHarness.overlay.handleInput('\r');
    expect(sbHarness.emitted).toEqual([
      {
        type: 'post_completion',
        handoffId: 'hof_custom_sb',
        sessionCode: 'S-189',
        action: 'memory',
        actions: ['memory', 'better'],
        userNote: '聚焦接口回归',
      },
    ]);
  });

  it('handles Enter in actions while customInputSelected is true (non-empty submits together; empty focuses composer with prompt; Esc cancels custom-input mode back to actions)', () => {
    const handoff = makeHandoff({
      id: 'hof_actions_custom_enter',
      quickActions: [
        { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一', recommended: true },
        { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const { overlay, emitted } = makeOverlay([handoff]);

    // Enter actions -> press 'c' -> focus moves to composer with empty editor
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('c');
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.isCustomInputSelected()).toBe(true);
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);

    // Shift+Tab back to actions with EMPTY composer -> Enter does NOT submit, focuses composer & shows info feedback
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.isCustomInputSelected()).toBe(true);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(0);
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getFeedback()?.level).toBe('info');
    expect(overlay.isCustomInputSelected()).toBe(true);

    // Type custom note, Shift+Tab back to actions, then press Enter -> Enter submits both together!
    overlay.handleInput('附带性能基准');
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'reply_session',
      actionId: '1',
      prompt: '执行方案一\n补充要求：附带性能基准',
    });
    expect(overlay.isCustomInputSelected()).toBe(false);
    expect(overlay.getSelectedReplyIds()).toEqual([]);

    // Custom input ALONE (no reply selected) + Shift+Tab back to actions + Enter -> Enter submits pure text
    emitted.length = 0;
    overlay.handleInput('c');
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    overlay.handleInput('单独自定义指令');
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: 'hof_actions_custom_enter',
        sessionCode: 'S-189',
        prompt: '单独自定义指令',
      },
    ]);
    expect(overlay.isCustomInputSelected()).toBe(false);

    // Esc in composer while customInputSelected === true cancels custom-input mode & returns to actions without closing
    emitted.length = 0;
    overlay.handleInput('1');
    overlay.handleInput('c');
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.isCustomInputSelected()).toBe(true);
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);

    overlay.handleInput('\x1b'); // Esc in composer while customInputSelected === true
    expect(emitted).toHaveLength(0);
    expect(overlay.isCustomInputSelected()).toBe(false);
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);

    // Pressing `c` ON then Shift+Tab then `c` OFF stays in actions
    overlay.handleInput('c');
    expect(overlay.getFocusArea()).toBe('composer');
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    overlay.handleInput('c');
    expect(overlay.isCustomInputSelected()).toBe(false);
    expect(overlay.getFocusArea()).toBe('actions');

    // Esc in composer when customInputSelected === false still closes overlay
    overlay.handleInput('i');
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.isCustomInputSelected()).toBe(false);
    overlay.handleInput('\x1b');
    expect(emitted).toEqual([{ type: 'close' }]);
  });

  it('clears default/quick selections immediately when typing in composer without customInputSelected and submits ONLY the typed text', () => {
    // 1. Stay in composer on open (recommended reply '1' pre-selected) -> typing clears selection immediately
    const replyHandoff = makeHandoff({
      id: 'hof_clear_on_type_reply',
      quickActions: [
        { id: '1', label: '连带推送', kind: 'reply', prompt: '连带推送', recommended: true },
        { id: '2', label: '先看 diff', kind: 'reply', prompt: '先看 diff' },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const rHarness = makeOverlay([replyHandoff]);
    expect(rHarness.overlay.getFocusArea()).toBe('composer');
    expect(rHarness.overlay.getSelectedReplyIds()).toEqual(['1']);
    expect(stripAnsi(rHarness.overlay.render(120).join('\n'))).toContain('[☑ 1:');

    // Type first character -> immediately clears selectedReplyIds & visual ☑ disappears
    rHarness.overlay.handleInput('改');
    expect(rHarness.overlay.getSelectedReplyIds()).toEqual([]);
    expect(stripAnsi(rHarness.overlay.render(120).join('\n'))).not.toContain('[☑ 1:');

    rHarness.overlay.handleInput('为仅本地提交');
    rHarness.overlay.handleInput('\r');
    expect(rHarness.overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(rHarness.emitted).toHaveLength(0);
    rHarness.overlay.handleInput('\r');
    expect(rHarness.emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: 'hof_clear_on_type_reply',
        sessionCode: 'S-189',
        prompt: '改为仅本地提交',
      },
    ]);
    // Must NOT include any quick action metadata or prompt
    expect(rHarness.emitted[0]).not.toHaveProperty('actionId');

    // 2. Exit actions via `i` after selecting `1` + `2` -> typing in composer clears both & submits pure text
    rHarness.emitted.length = 0;
    rHarness.overlay.handleInput('\t');
    rHarness.overlay.handleInput('1');
    rHarness.overlay.handleInput('2');
    expect(rHarness.overlay.getSelectedReplyIds()).toEqual(['1', '2']);
    rHarness.overlay.handleInput('i');
    expect(rHarness.overlay.getFocusArea()).toBe('composer');
    // Before typing, selection is preserved in case user returns to actions; typing clears it
    expect(rHarness.overlay.getSelectedReplyIds()).toEqual(['1', '2']);
    rHarness.overlay.handleInput('重新排查日志');
    expect(rHarness.overlay.getSelectedReplyIds()).toEqual([]);
    rHarness.overlay.handleInput('\r');
    expect(rHarness.overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(rHarness.emitted).toHaveLength(0);
    rHarness.overlay.handleInput('\r');
    expect(rHarness.emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: 'hof_clear_on_type_reply',
        sessionCode: 'S-189',
        prompt: '重新排查日志',
      },
    ]);

    // 3. Recommended single-select system action (`approve`) is also cleared immediately when typing in composer
    const sysHandoff = makeHandoff({
      id: 'hof_clear_on_type_sys',
      activePlanVersion: 1,
      activePlanStatus: 'draft',
      sessionPolicy: {
        style: 'sage',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        phaseGate: 'plan_approval',
        hasPendingDraftPlan: true,
        hasApprovedPlan: false,
      }),
    });
    const sHarness = makeOverlay([sysHandoff]);
    expect(sHarness.overlay.getFocusedQuickAction()?.kind).toBe('approve_plan');
    expect(stripAnsi(sHarness.overlay.render(120).join('\n'))).toContain('p:批准方案并执行');

    sHarness.overlay.handleInput('先补充回滚步骤');
    sHarness.overlay.handleInput('\r');
    expect(sHarness.overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(sHarness.emitted).toHaveLength(0);
    sHarness.overlay.handleInput('\r');
    expect(sHarness.emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: 'hof_clear_on_type_sys',
        sessionCode: 'S-189',
        prompt: '先补充回滚步骤',
      },
    ]);
  });

  it('prunes stale customInputSelected on updateData refresh and renders zh-CN / en-US cleanly within bounds', () => {
    const withReplies = makeHandoff({
      id: 'hof_prune',
      quickActions: [
        { id: '1', label: '执行迁移', kind: 'reply', prompt: '执行迁移', recommended: true },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
      ],
    });
    const withoutMulti = makeHandoff({
      id: 'hof_prune', // same handoff id -> triggers pruneSelections instead of full reset
      quickActions: [{ id: 'open', label: '进会话', kind: 'inspect' }],
    });

    const { overlay } = makeOverlay([withReplies]);
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('c'); // customInputSelected = true
    expect(overlay.isCustomInputSelected()).toBe(true);

    // Refresh removes multi-select actions -> prunes customInputSelected and selectedReplyIds
    overlay.updateData({ domainSlug: 'personal', handoffs: [withoutMulti], busy: false });
    expect(overlay.isCustomInputSelected()).toBe(false);
    expect(overlay.getSelectedReplyIds()).toEqual([]);

    // Refresh removes previously focused system action (`done`) -> clamps focus cleanly to remaining action (`open`)
    const withDone = makeHandoff({
      id: 'hof_prune',
      quickActions: [
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
      ],
    });
    overlay.updateData({ domainSlug: 'personal', handoffs: [withDone], busy: false });
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('d');
    expect(overlay.getFocusedQuickAction()?.kind).toBe('complete');
    overlay.updateData({ domainSlug: 'personal', handoffs: [withoutMulti], busy: false });
    expect(overlay.getFocusedQuickAction()?.kind).toBe('inspect');

    // Render check across zh-CN & en-US and narrow/wide viewports
    for (const locale of ['zh-CN', 'en-US'] as const) {
      withLocale(locale, () => {
        const harness = makeOverlay([withReplies]);
        const label = tFor(locale, 'tui.inbox.customInputLabel');
        const initialPlain = stripAnsi(harness.overlay.render(120).join('\n'));
        expect(initialPlain).toContain(`c:${label}`);

        harness.overlay.handleInput('\x1b[Z');
        harness.overlay.handleInput('c');
        for (const [width, height] of [
          [66, 22],
          [120, 32],
        ] as const) {
          harness.overlay.setMaxHeightProvider(() => height);
          const lines = harness.overlay.render(width);
          expect(lines.length).toBeLessThanOrEqual(height);
          for (const line of lines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          }
        }
        const activePlain = stripAnsi(harness.overlay.render(120).join('\n'));
        expect(activePlain).toContain(`☑ c:${label}`);
        expect(activePlain).toContain(
          tFor(locale, 'tui.inbox.quickBarCustomInputCombo', { count: 1 }).trim(),
        );

        // No custom-input chip when no multi-selectable action exists
        const noMultiHarness = makeOverlay([withoutMulti]);
        expect(stripAnsi(noMultiHarness.overlay.render(120).join('\n'))).not.toContain(`c:${label}`);
      });
    }
  });

  it('does not resurrect default recommended selections when restoring a non-empty draft across handoff switches (selectIndex & updateData)', () => {
    const hofReplyRec = makeHandoff({
      id: 'hof_draft_1',
      workSessionId: 'wses_draft_1',
      sessionCode: 'S-1',
      quickActions: [
        { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一' },
        { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二', recommended: true },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const hofSysRec = makeHandoff({
      id: 'hof_draft_2',
      workSessionId: 'wses_draft_2',
      sessionCode: 'S-2',
      activePlanVersion: 1,
      activePlanStatus: 'draft',
      sessionPolicy: {
        style: 'sage',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        phaseGate: 'plan_approval',
        hasPendingDraftPlan: true,
        hasApprovedPlan: false,
      }),
    });
    const hofEmpty = makeHandoff({
      id: 'hof_draft_3',
      workSessionId: 'wses_draft_3',
      sessionCode: 'S-3',
      quickActions: [
        { id: '1', label: '继续排查', kind: 'reply', prompt: '继续排查', recommended: true },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });

    const { overlay, emitted } = makeOverlay([hofReplyRec, hofSysRec, hofEmpty]);
    // 1. Type plain-text draft on S-1 -> clears default recommended ['2']
    expect(overlay.getSelectedReplyIds()).toEqual(['2']);
    overlay.handleInput('S-1 未提交草稿');
    expect(overlay.getSelectedReplyIds()).toEqual([]);

    // 2. Switch to S-2 (no draft yet) -> focuses S-2 default recommended system action ('approve')
    overlay.handleInput('\x1b[1;5B'); // Ctrl+Down -> S-2
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_draft_2');
    expect(overlay.getFocusedQuickAction()?.kind).toBe('approve_plan');

    // Type plain-text draft on S-2
    overlay.handleInput('S-2 修订意见');

    // 3. Switch back to S-1 via selectIndex (Ctrl+Up): restores S-1 draft, does NOT resurrect ['2'], positions cursor at recommended index 1
    overlay.handleInput('\x1b[1;5A'); // Ctrl+Up -> S-1
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_draft_1');
    expect(overlay.getComposerEditor().getText()).toBe('S-1 未提交草稿');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.isCustomInputSelected()).toBe(false);
    expect(overlay.getSelectedActionIndex()).toBe(1);

    // Jumping to actions and pressing Enter targets the highlighted recommended reply slot (no resurrected multi-select)
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(0);
    expect(overlay.getPendingSubmitConfirm()?.label).toBe('方案二');
    overlay.handleInput('\x1b'); // cancel confirm, preserve draft

    // 4. Switch to S-3 (empty draft) -> applies default recommended ['1'] as expected
    overlay.handleInput('\x1b3'); // Alt+3 -> S-3
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_draft_3');
    expect(overlay.getComposerEditor().getText()).toBe('');
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);

    // 5. updateData removes S-3 and lands on S-2 (which has a saved draft) -> restores S-2 draft cleanly
    overlay.updateData({
      domainSlug: 'personal',
      handoffs: [hofReplyRec, hofSysRec],
      busy: false,
    });
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_draft_2');
    expect(overlay.getComposerEditor().getText()).toBe('S-2 修订意见');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.isCustomInputSelected()).toBe(false);
    expect(overlay.getSelectedActionIndex()).toBe(0);
  });

  it('expands large paste placeholders on actions Enter and preserves customInputSelected across read-only view-switch commands', () => {
    const handoff = makeHandoff({
      id: 'hof_paste_and_view',
      workSessionId: 'wses_paste_view',
      quickActions: [
        { id: '1', label: '先修单测', kind: 'reply', prompt: '先修单测', recommended: true },
        { id: '2', label: '更新文档', kind: 'reply', prompt: '更新文档' },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [handoff],
        busy: false,
        fullReplyByWorkSessionId: new Map([
          ['wses_paste_view', '完整回复内容\n' + '详细日志行\n'.repeat(12)],
        ]),
        contextMarkdownByWorkSessionId: new Map([['wses_paste_view', '### 任务上下文\n- S-189']]),
      },
      (action) => emitted.push(action),
      () => {},
    );
    overlay.focused = true;

    // 1. Enter custom-input mode with reply '1' checked, run read-only view-switch commands -> customInputSelected & selectedReplyIds preserved!
    overlay.handleInput('\x1b[Z'); // actions
    overlay.handleInput('c'); // customInputSelected = true, focus composer
    expect(overlay.isCustomInputSelected()).toBe(true);
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);

    for (const [cmd, expectedMode] of [
      ['$full', 'full'],
      ['$ctx', 'context'],
      ['$summary', 'summary'],
      ['$view full', 'full'],
      ['$context', 'context'],
      ['$brief', 'summary'],
      ['$完整回复', 'full'],
      ['$简报', 'summary'],
      ['$任务上下文', 'context'],
    ] as const) {
      for (const ch of cmd) overlay.handleInput(ch);
      overlay.handleInput('\r');
      expect(overlay.getViewMode(), cmd).toBe(expectedMode);
      expect(overlay.isCustomInputSelected(), cmd).toBe(true);
      expect(overlay.getSelectedReplyIds(), cmd).toEqual(['1']);
      expect(emitted).toHaveLength(0);
    }

    // 2. Large multi-line bracketed paste creates a paste placeholder in Editor; Shift+Tab to actions -> Enter expands full pasted text!
    const largePaste = Array.from({ length: 14 }, (_, i) => `pasted-line-${i + 1}`).join('\n');
    overlay.handleInput(`\x1b[200~${largePaste}\x1b[201~`);
    expect(overlay.getComposerEditor().getText()).toContain('[paste #');
    overlay.handleInput('\x1b[Z'); // Shift+Tab -> actions
    expect(overlay.getFocusArea()).toBe('actions');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'reply_session',
      actionId: '1',
    });
    const prompt = (emitted[0] as Extract<TaskInboxAction, { type: 'reply_session' }>).prompt;
    expect(prompt).toContain('pasted-line-1');
    expect(prompt).toContain('pasted-line-14');
    expect(prompt).not.toContain('[paste #');
    expect(overlay.isCustomInputSelected()).toBe(false);

    // 3. Non-view `$context list` still dispatches run_command and clears customInputSelected
    emitted.length = 0;
    overlay.handleInput('1');
    overlay.handleInput('c');
    expect(overlay.isCustomInputSelected()).toBe(true);
    for (const ch of '$context list') overlay.handleInput(ch);
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('run_command');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'run_command',
        handoffId: 'hof_paste_and_view',
        sessionCode: 'S-189',
        rawInput: '$context list',
      },
    ]);
    expect(overlay.isCustomInputSelected()).toBe(false);
  });
});

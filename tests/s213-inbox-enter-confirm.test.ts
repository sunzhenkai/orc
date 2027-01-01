import { describe, expect, it } from 'vitest';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { palette } from '../src/cli/tui/theme.js';
import type { SessionHandoffView } from '../src/domain/types.js';
import { tFor } from '../src/i18n/index.js';

const CONFIRM_ANSI_PREFIX = `\x1b[1m${palette.confirmBgCode}\x1b[38;2;255;255;255m`;

function withColorEnabled(fn: () => void): void {
  const prevNoColor = process.env['NO_COLOR'];
  const prevTerm = process.env['TERM'];
  delete process.env['NO_COLOR'];
  if (process.env['TERM'] === 'dumb') {
    process.env['TERM'] = 'xterm-256color';
  }
  try {
    fn();
  } finally {
    if (prevNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = prevNoColor;
    if (prevTerm === undefined) delete process.env['TERM'];
    else process.env['TERM'] = prevTerm;
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');
}

function makeHandoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? 'hof_s213_1',
    domainId: 'dom_default',
    workSessionId: overrides.workSessionId ?? 'wses_s213_1',
    sessionCode: overrides.sessionCode ?? 'S-213',
    sessionTitle: overrides.sessionTitle ?? '处置框优化验证',
    workSessionStatus: overrides.workSessionStatus ?? 'waiting',
    currentSessionStatus: overrides.currentSessionStatus ?? 'waiting',
    outcome: overrides.outcome ?? 'awaiting_action',
    headline: '待选择下一步方案',
    summaryMarkdown: '**结论**：已定位问题，等待用户确认。',
    artifacts: [],
    quickActions: overrides.quickActions ?? [
      { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一' },
      { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
      { id: 'done', label: '验收完成', kind: 'complete' },
      { id: 'open', label: '进会话', kind: 'inspect' },
      { id: 'archive', label: '归档', kind: 'archive' },
    ],
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 1200,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeOverlay(handoffs: readonly SessionHandoffView[]) {
  const emitted: TaskInboxAction[] = [];
  const overlay = new TaskInboxOverlayComponent(
    { domainSlug: 'personal', handoffs, busy: false },
    (action) => emitted.push(action),
    () => {},
  );
  overlay.focused = true;
  return { overlay, emitted };
}

describe('S-213: Inbox highlighted-item Enter & two-stage submit confirmation', () => {
  it('submits the highlighted suggestion without prior selection via Enter -> Enter, and previews it directly', () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);

    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.isCustomInputSelected()).toBe(false);

    // Move to actions focus -> highlighted index 0 ('方案一')
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(0);

    // Preview shows the highlighted reply instead of old select-then-enter message
    const preview1 = stripAnsi(overlay.render(120).join('\n'));
    expect(preview1).toContain('执行方案一');
    expect(preview1).not.toContain('选中后再按 Enter');
    expect(preview1).not.toContain('select, then Enter');

    // Stage 1: Enter arms confirm without emitting
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(0);
    expect(overlay.getPendingSubmitConfirm()).toMatchObject({
      handoffId: handoff.id,
      sessionCode: handoff.sessionCode,
      label: '方案一',
      actionType: 'reply_session',
    });
    const confirmRender = stripAnsi(overlay.render(120).join('\n'));
    expect(confirmRender).toContain(
      tFor('en', 'tui.inbox.submitConfirm', { label: '方案一', detail: ' · 执行方案一' }),
    );
    expect(confirmRender).toContain(
      tFor('en', 'tui.inbox.footerSubmitConfirm', { code: handoff.sessionCode }),
    );

    // Cancel and move right to '方案二', then confirm with Enter -> Enter
    overlay.handleInput('\x1b');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);

    overlay.handleInput('\x1b[C');
    expect(overlay.getSelectedActionIndex()).toBe(1);
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.label).toBe('方案二');
    expect(emitted).toHaveLength(0);

    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: handoff.id,
        sessionCode: handoff.sessionCode,
        prompt: '执行方案二',
        actionId: '2',
        actionLabel: '方案二',
        actionPrompt: '执行方案二',
      },
    ]);
  });

  it('submits multi-selected suggestions via two-stage confirm and preserves selections on Esc cancel', () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);

    overlay.handleInput('\x1b[Z');
    overlay.handleInput('1');
    overlay.handleInput('2');
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);

    // Stage 1 arms confirm while keeping selection intact
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(0);
    expect(overlay.getPendingSubmitConfirm()?.label).toContain('方案一');
    expect(overlay.getPendingSubmitConfirm()?.label).toContain('方案二');
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);

    // Esc cancels without losing selection
    overlay.handleInput('\x1b');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);
    expect(emitted).toHaveLength(0);

    // Enter -> Enter commits merged reply and clears selection
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'reply_session',
      actionId: '1+2',
    });
    expect(overlay.getSelectedReplyIds()).toEqual([]);
  });

  it('preserves composer draft on Esc or non-confirm key cancel during two-stage confirmation', () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);

    overlay.handleInput('请补齐边界单测');
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(0);
    expect(overlay.getPendingSubmitConfirm()).toMatchObject({
      actionType: 'reply_session',
      label: '请补齐边界单测',
    });
    // Draft is preserved while waiting for confirmation
    expect(overlay.getComposerEditor().getText()).toBe('请补齐边界单测');

    // Esc cancels cleanly and preserves draft
    overlay.handleInput('\x1b');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(overlay.getComposerEditor().getText()).toBe('请补齐边界单测');
    expect(overlay.getFeedback()?.level).toBe('info');
    expect(emitted).toHaveLength(0);

    // Pressing any non-confirm printable key ('x') cancels without mutating draft or emitting
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    overlay.handleInput('x');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(overlay.getComposerEditor().getText()).toBe('请补齐边界单测');
    expect(emitted).toHaveLength(0);

    // Second Enter confirms and clears draft
    overlay.handleInput('\r');
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: handoff.id,
        sessionCode: handoff.sessionCode,
        prompt: '请补齐边界单测',
      },
    ]);
    expect(overlay.getComposerEditor().getText()).toBe('');
  });

  it('cancels pendingSubmitConfirm when switching handoffs, closing, or receiving updateData replacement', () => {
    const h1 = makeHandoff({ id: 'hof_1', workSessionId: 'ws_1', sessionCode: 'S-1' });
    const h2 = makeHandoff({ id: 'hof_2', workSessionId: 'ws_2', sessionCode: 'S-2' });
    const { overlay, emitted } = makeOverlay([h1, h2]);

    // 1. Switch handoff via Ctrl+Down
    overlay.handleInput('草稿1');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.sessionCode).toBe('S-1');
    overlay.handleInput('\x1b[1;5B'); // Ctrl+Down -> S-2
    expect(overlay.getSelectedHandoff()?.sessionCode).toBe('S-2');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);

    // 2. Close via Ctrl+N
    overlay.handleInput('草稿2');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.sessionCode).toBe('S-2');
    overlay.handleInput('\x0e'); // Ctrl+N
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toEqual([{ type: 'close' }]);

    // 3. updateData removes active handoff -> clears confirm safely
    emitted.length = 0;
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.sessionCode).toBe('S-2');
    overlay.updateData({ domainSlug: 'personal', handoffs: [h1], busy: false });
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);
  });

  it('blocks key-repeat Enter from blowing through both confirmation stages', () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);

    // Repeat Enter in actions focus does not even arm stage 1
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('\x1b[13;1:2u'); // Kitty key-repeat Enter
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);

    // Normal Enter arms stage 1; repeated Enter MUST NOT confirm stage 2
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    overlay.handleInput('\x1b[13;1:2u');
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    expect(emitted).toHaveLength(0);

    // Fresh Enter completes stage 2
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(1);

    // Repeat Enter in composer focus is also ignored
    emitted.length = 0;
    overlay.setFocusArea('composer');
    overlay.handleInput('hello');
    overlay.handleInput('\x1b[13;1:2u');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    overlay.handleInput('\x1b[13;1:2u');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(1);
  });

  it('keeps custom_input entering composer, archive/inspect immediate, and view switches unconfirmed', () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);
    overlay.updateData({
      domainSlug: 'personal',
      handoffs: [handoff],
      busy: false,
      fullReplyByWorkSessionId: new Map([[handoff.workSessionId, '完整回复\n'.repeat(5)]]),
    });

    // 1. Read-only view switch commands run immediately without confirmation
    for (const ch of '$full') overlay.handleInput(ch);
    overlay.handleInput('\r');
    expect(overlay.getViewMode()).toBe('full');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);

    // 2. custom_input slot Enter opens composer (no confirmation banner)
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('\x1b[C'); // index 1
    overlay.handleInput('\x1b[C'); // index 2 (custom_input)
    overlay.handleInput('\r');
    expect(overlay.isCustomInputSelected()).toBe(true);
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);

    // 3. inspect ('v') and archive ('a') emit immediately without double-confirming
    overlay.handleInput('\x1b'); // cancel custom input back to actions
    overlay.handleInput('v');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toEqual([
      { type: 'inspect_session', handoffId: handoff.id, sessionCode: handoff.sessionCode },
    ]);

    emitted.length = 0;
    overlay.handleInput('a');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toEqual([
      { type: 'archive_session', handoffId: handoff.id, sessionCode: handoff.sessionCode },
    ]);

    // 4. setPendingArchiveConfirm clears any armed pendingSubmitConfirm
    emitted.length = 0;
    overlay.handleInput('d');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('complete_session');
    overlay.setPendingArchiveConfirm({
      sessionCode: handoff.sessionCode,
      sessionTitle: handoff.sessionTitle,
      isRunning: false,
    });
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
  });

  it('submits highlighted post_completion suggestion (no selection) via two-stage confirm', () => {
    const doneHandoff = makeHandoff({
      id: 'hof_done_s213',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      quickActions: [
        { id: 'wrap', label: '一键收尾', kind: 'wrap' },
        { id: 'archive', label: '归档', kind: 'archive' },
      ],
    });
    const { overlay, emitted } = makeOverlay([doneHandoff]);
    overlay.handleInput('\x1b[Z');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.getFocusedQuickAction()?.kind).toBe('wrap');

    overlay.handleInput('\r');
    expect(emitted).toHaveLength(0);
    expect(overlay.getPendingSubmitConfirm()).toMatchObject({
      actionType: 'post_completion',
      label: '一键收尾',
    });

    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'post_completion',
        handoffId: 'hof_done_s213',
        sessionCode: 'S-213',
        action: 'unified',
      },
    ]);
  });

  it('preserves \\n and LF-prefixed newline input without arming or confirming submission (P1-2)', () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);

    overlay.handleInput('line1');
    overlay.handleInput('\n');
    overlay.handleInput('\nline2');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);
    expect(overlay.getComposerEditor().getText()).toContain('\n');

    // Stage 1 via real Enter, then '\n' and '\nfoo' MUST NOT confirm stage 2 (they cancel safely)
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    overlay.handleInput('\n');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);

    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    overlay.handleInput('\nfoo');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);
  });

  it('skips pendingSubmitConfirm for $session archive commands while confirming other $session commands (P2-3)', () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);

    for (const cmd of ['$session archive', '$session archive S-213 原因']) {
      emitted.length = 0;
      overlay.getComposerEditor().setText(cmd);
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
      expect(emitted).toEqual([
        {
          type: 'run_command',
          handoffId: handoff.id,
          sessionCode: handoff.sessionCode,
          rawInput: cmd,
        },
      ]);
    }

    // Non-archive commands (including similarly prefixed `$session archives`) still confirm
    for (const cmd of ['$session rename 新标题', '$session archives']) {
      emitted.length = 0;
      overlay.getComposerEditor().setText(cmd);
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      expect(emitted).toHaveLength(0);
      overlay.handleInput('\r');
      expect(emitted).toHaveLength(1);
    }
  });

  it('clears pendingSubmitAction on same-id updateData state changes or pruned selections, preserves it on unrelated refresh (P2-4)', () => {
    const base = makeHandoff({
      id: 'hof_same',
      workSessionId: 'ws_same',
      quickActions: [
        { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一', recommended: true },
        { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    const { overlay, emitted } = makeOverlay([base]);

    // Arm confirm on recommended reply '1'
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.label).toBe('方案一');

    // Unrelated headline update keeps pendingSubmitConfirm intact
    overlay.updateData({
      domainSlug: 'personal',
      busy: false,
      handoffs: [{ ...base, headline: '更新后的标题' }],
    });
    expect(overlay.getPendingSubmitConfirm()?.label).toBe('方案一');

    // 1. outcome change clears pendingSubmitConfirm
    overlay.updateData({
      domainSlug: 'personal',
      busy: false,
      handoffs: [{ ...base, outcome: 'done' }],
    });
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();

    // 2. currentSessionStatus change clears pendingSubmitConfirm
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    overlay.updateData({
      domainSlug: 'personal',
      busy: false,
      handoffs: [{ ...base, outcome: 'done', currentSessionStatus: 'done' }],
    });
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();

    // 3. quickActions change clears pendingSubmitConfirm
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    overlay.updateData({
      domainSlug: 'personal',
      busy: false,
      handoffs: [
        {
          ...base,
          outcome: 'done',
          currentSessionStatus: 'done',
          quickActions: [{ id: 'done', label: '验收完成', kind: 'complete' }],
        },
      ],
    });
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(emitted).toHaveLength(0);
  });

  it('cancels pendingSubmitAction with onChange on Alt+<current> and blocks handleOverlayClick while confirming (P2-4)', () => {
    const h1 = makeHandoff({ id: 'hof_alt_1', workSessionId: 'ws_alt_1', sessionCode: 'S-1' });
    const h2 = makeHandoff({ id: 'hof_alt_2', workSessionId: 'ws_alt_2', sessionCode: 'S-2' });
    let changeCount = 0;
    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        busy: false,
        handoffs: [h1, h2],
        fullReplyByWorkSessionId: new Map([['ws_alt_1', '完整回复\n'.repeat(5)]]),
      },
      (action) => emitted.push(action),
      () => {
        changeCount += 1;
      },
    );
    overlay.focused = true;
    overlay.render(120);

    // Arm confirm on S-1 (index 0)
    overlay.handleInput('草稿内容');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.sessionCode).toBe('S-1');

    // handleOverlayClick is blocked while pendingSubmitAction is active
    for (let row = 0; row < 20; row += 1) {
      for (let col = 0; col < 100; col += 5) {
        expect(overlay.handleOverlayClick(col, row)).toBe(false);
      }
    }
    expect(overlay.getViewMode()).toBe('full');
    expect(overlay.getPendingSubmitConfirm()?.sessionCode).toBe('S-1');

    // Alt+1 (current index 0) cancels confirm and fires onChange()
    const beforeChanges = changeCount;
    overlay.handleInput('\x1b1');
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
    expect(overlay.getSelectedHandoff()?.sessionCode).toBe('S-1');
    expect(overlay.getComposerEditor().getText()).toBe('草稿内容');
    expect(overlay.getFeedback()?.level).toBe('info');
    expect(changeCount).toBeGreaterThan(beforeChanges);
    expect(emitted).toHaveLength(0);
  });

  it('ignores key-repeat Enter when autocomplete popup is open (P3-5)', async () => {
    const handoff = makeHandoff();
    const { overlay, emitted } = makeOverlay([handoff]);
    let acApplyCalls = 0;
    overlay.setAutocompleteProvider({
      getSuggestions: async () => ({
        items: [{ value: '$done', label: '$done' }],
        prefix: '$',
      }),
      applyCompletion: (lines, _cursorLine, _cursorCol, item) => {
        acApplyCalls += 1;
        return { lines: [item.value], cursorLine: 0, cursorCol: item.value.length };
      },
    });

    overlay.handleInput('$');
    await new Promise((r) => setTimeout(r, 20));
    expect(overlay.getComposerEditor().isShowingAutocomplete()).toBe(true);

    // Key-repeat Enter must be ignored while autocomplete is open
    overlay.handleInput('\x1b[13;1:2u');
    expect(acApplyCalls).toBe(0);
    expect(overlay.getComposerEditor().isShowingAutocomplete()).toBe(true);
    expect(overlay.getPendingSubmitConfirm()).toBeUndefined();

    // Fresh Enter applies completion normally
    overlay.handleInput('\r');
    expect(acApplyCalls).toBe(1);
    expect(emitted).toHaveLength(0);
  });

  it('highlights confirm banner, selected quick action, and footer with orange/red-bg white-bold ANSI when armed, and clears on Esc', () => {
    withColorEnabled(() => {
      const handoff = makeHandoff();
      const { overlay } = makeOverlay([handoff]);

      // Before arming: no confirm highlight anywhere
      const beforeLines = overlay.render(120);
      expect(beforeLines.join('\n')).not.toContain(CONFIRM_ANSI_PREFIX);

      // Move to actions focus -> highlight '方案一' and press Enter to arm
      overlay.handleInput('\x1b[Z');
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()).toMatchObject({
        label: '方案一',
        detail: '执行方案一',
        armedActionIds: ['1'],
      });

      const armedLines = overlay.render(120);
      const bannerLine = armedLines.find((l) => stripAnsi(l).includes('Confirm submit: 方案一'));
      const actionBarLine = armedLines.find((l) => stripAnsi(l).includes('1:方案一'));
      const footerLine = armedLines[armedLines.length - 1] ?? '';

      expect(bannerLine).toBeDefined();
      expect(bannerLine).toContain(CONFIRM_ANSI_PREFIX);
      expect(actionBarLine).toBeDefined();
      expect(actionBarLine).toContain(`${CONFIRM_ANSI_PREFIX} ▸ 1:方案一 `);
      // Unselected sibling chip is NOT armed-highlighted
      expect(actionBarLine).not.toContain(`${CONFIRM_ANSI_PREFIX} ▸ 2:方案二 `);
      expect(footerLine).toContain(CONFIRM_ANSI_PREFIX);

      // Esc cancels and clears all confirm highlights
      overlay.handleInput('\x1b');
      expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
      const clearedLines = overlay.render(120);
      expect(clearedLines.join('\n')).not.toContain(CONFIRM_ANSI_PREFIX);
    });
  });

  it('highlights multi-selected replies, custom input chip, and composer input text together when armed', () => {
    withColorEnabled(() => {
      const handoff = makeHandoff();
      const { overlay } = makeOverlay([handoff]);

      // Select reply 1 + reply 2 + custom input ('c') and type custom note
      overlay.handleInput('\x1b[Z');
      overlay.handleInput('1');
      overlay.handleInput('2');
      overlay.handleInput('c');
      expect(overlay.isCustomInputSelected()).toBe(true);
      expect(overlay.getFocusArea()).toBe('composer');

      overlay.handleInput('请顺便补齐边界单测');
      overlay.handleInput('\r');

      expect(overlay.getPendingSubmitConfirm()).toMatchObject({
        label: '方案一 + 方案二',
        detail: '请顺便补齐边界单测',
        armedActionIds: ['1', '2'],
        armedCustomInput: true,
        armedComposerInput: true,
        inputText: '请顺便补齐边界单测',
      });

      const armedLines = overlay.render(120);
      const bannerLine = armedLines.find(
        (l) => stripAnsi(l).includes('方案一 + 方案二') && stripAnsi(l).includes('请顺便补齐边界单测'),
      );
      const actionBarLine = armedLines.find((l) => stripAnsi(l).includes('1:方案一'));
      const composerInputLine = armedLines.find((l) => stripAnsi(l).includes('› 请顺便补齐边界单测'));

      expect(bannerLine).toBeDefined();
      expect(bannerLine).toContain(CONFIRM_ANSI_PREFIX);
      expect(actionBarLine).toBeDefined();
      expect(actionBarLine).toContain(`${CONFIRM_ANSI_PREFIX} ☑ 1:方案一 `);
      expect(actionBarLine).toContain(`${CONFIRM_ANSI_PREFIX} ☑ 2:方案二 `);
      expect(actionBarLine).toContain(`${CONFIRM_ANSI_PREFIX} ☑ c:`);
      expect(composerInputLine).toBeDefined();
      expect(composerInputLine).toContain(CONFIRM_ANSI_PREFIX);

      // Esc cancels cleanly, clears highlight, and preserves both selections and composer draft
      overlay.handleInput('\x1b');
      expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
      expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);
      expect(overlay.isCustomInputSelected()).toBe(true);
      expect(overlay.getComposerEditor().getText()).toBe('请顺便补齐边界单测');
      expect(overlay.render(120).join('\n')).not.toContain(CONFIRM_ANSI_PREFIX);
    });
  });

  it('highlights composer-only input and system action chips independently when armed', () => {
    withColorEnabled(() => {
      const handoff = makeHandoff();
      const { overlay } = makeOverlay([handoff]);

      // 1. Composer-only input
      overlay.handleInput('仅自定义输入内容');
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()).toMatchObject({
        label: '仅自定义输入内容',
        armedComposerInput: true,
        inputText: '仅自定义输入内容',
      });

      const composerArmedLines = overlay.render(120);
      const bannerLine = composerArmedLines.find((l) => stripAnsi(l).includes('Confirm submit: 仅自定义输入内容'));
      const composerInputLine = composerArmedLines.find((l) => stripAnsi(l).includes('› 仅自定义输入内容'));
      expect(bannerLine).toBeDefined();
      expect(bannerLine).toContain(CONFIRM_ANSI_PREFIX);
      expect(composerInputLine).toBeDefined();
      expect(composerInputLine).toContain(CONFIRM_ANSI_PREFIX);

      // Cancel composer-only arm
      overlay.handleInput('\x1b');
      expect(overlay.render(120).join('\n')).not.toContain(CONFIRM_ANSI_PREFIX);

      // 2. System action ('d': 验收完成)
      overlay.handleInput('\x1b[Z');
      overlay.handleInput('d');
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()).toMatchObject({
        actionType: 'complete_session',
        label: '验收完成',
        armedActionIds: ['done'],
      });
      expect(overlay.getPendingSubmitConfirm()?.armedComposerInput).toBeUndefined();

      const sysArmedLines = overlay.render(120);
      const sysBarLine = sysArmedLines.find((l) => stripAnsi(l).includes('d:验收完成'));
      expect(sysBarLine).toBeDefined();
      expect(sysBarLine).toContain(`${CONFIRM_ANSI_PREFIX} ✓ d:验收完成 `);
    });
  });
});

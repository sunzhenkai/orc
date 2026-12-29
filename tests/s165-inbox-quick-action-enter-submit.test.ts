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
  const now = '2026-12-29T12:00:00.000Z';
  return {
    id: 'hof_s165_1',
    domainId: 'dom_1',
    workSessionId: 'wses_s165_1',
    sessionCode: 'S-165',
    sessionTitle: 'Inbox quick action Enter confirmation',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: 'Awaiting quick disposition',
    summaryMarkdown: '**结论**：本轮已完成检查，等待你选择下一步处置。',
    artifacts: [],
    quickActions: [],
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 3200,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeOverlay(handoff: SessionHandoffView): {
  readonly overlay: TaskInboxOverlayComponent;
  readonly emitted: TaskInboxAction[];
  getChangeCount: () => number;
} {
  const emitted: TaskInboxAction[] = [];
  let changes = 0;
  const overlay = new TaskInboxOverlayComponent(
    {
      domainSlug: 'personal',
      handoffs: [handoff],
      busy: false,
      fullReplyByWorkSessionId: new Map([
        [handoff.workSessionId, 'Full reply content\n' + 'detail line\n'.repeat(20)],
      ]),
      contextMarkdownByWorkSessionId: new Map([
        [handoff.workSessionId, '### Task Context\n- S-165'],
      ]),
    },
    (action) => emitted.push(action),
    () => {
      changes += 1;
    },
  );
  overlay.focused = true;
  return { overlay, emitted, getChangeCount: () => changes };
}

describe('S165: Inbox Quick Action Bar requires Enter to submit (select-only shortcuts)', () => {
  it('selects replies 1-5 (and treats absent digits 6-9 as no-ops) plus waiting system keys (d/v/m/x, lower & upper) without submitting until Enter', () => {
    const fiveReplies: SessionQuickAction[] = Array.from({ length: 5 }, (_, i) => ({
      id: String(i + 1),
      label: `选项 ${i + 1}`,
      kind: 'reply' as const,
      prompt: `执行选项 ${i + 1}`,
      ...(i === 0 ? { recommended: true } : {}),
    }));
    const handoff = makeHandoff({
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        contextualReplies: fiveReplies,
      }),
    });

    const { overlay, emitted } = makeOverlay(handoff);
    overlay.handleInput('\x1b[Z'); // Shift+Tab -> Quick Action Bar
    expect(overlay.getFocusArea()).toBe('actions');

    // Every available digit 1..5 only selects; Enter submits the corresponding reply_session
    for (let n = 1; n <= 5; n += 1) {
      const key = String(n);
      emitted.length = 0;
      overlay.handleInput(key);
      expect(emitted).toHaveLength(0);
      expect(overlay.getSelectedQuickActions()[overlay.getSelectedActionIndex()]?.id).toBe(key);

      overlay.handleInput('\r');
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        type: 'reply_session',
        handoffId: handoff.id,
        sessionCode: handoff.sessionCode,
        actionId: key,
        prompt: `执行选项 ${n}`,
      });
    }

    // Digits 6..9 (absent from effective quick actions) never submit and leave selection unchanged
    emitted.length = 0;
    const idxBeforeExtraDigits = overlay.getSelectedActionIndex();
    for (const key of ['6', '7', '8', '9']) {
      overlay.handleInput(key);
    }
    expect(emitted).toHaveLength(0);
    expect(overlay.getSelectedActionIndex()).toBe(idxBeforeExtraDigits);

    // Waiting system keys (d/D, v/V, m/M, x/X) select only until Enter
    const systemCases: ReadonlyArray<{
      readonly keys: readonly [string, string];
      readonly expectedKind: SessionQuickAction['kind'];
      readonly expectedType: TaskInboxAction['type'];
    }> = [
      { keys: ['d', 'D'], expectedKind: 'complete', expectedType: 'complete_session' },
      { keys: ['v', 'V'], expectedKind: 'inspect', expectedType: 'inspect_session' },
      { keys: ['m', 'M'], expectedKind: 'dismiss', expectedType: 'dismiss_one' },
      { keys: ['x', 'X'], expectedKind: 'cancel', expectedType: 'cancel_session' },
    ];

    for (const tc of systemCases) {
      for (const key of tc.keys) {
        emitted.length = 0;
        overlay.handleInput('1'); // move away first
        overlay.setFeedback({ level: 'info', message: 'stale banner' });
        overlay.handleInput(key);
        expect(emitted).toHaveLength(0);
        expect(overlay.getFeedback()).toBeUndefined();
        expect(overlay.getSelectedQuickActions()[overlay.getSelectedActionIndex()]?.kind).toBe(
          tc.expectedKind,
        );

        overlay.handleInput('\r');
        expect(emitted).toEqual([
          {
            type: tc.expectedType,
            handoffId: handoff.id,
            sessionCode: handoff.sessionCode,
          },
        ]);
      }
    }
  });

  it('selects p/P (approve_plan), r/R (resume), a/A (archive), and w/s/b + W/S/B (post_completion) without submitting until Enter', () => {
    // 1. Draft plan ready: p / P
    const planHandoff = makeHandoff({
      id: 'hof_s165_plan',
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
    const planHarness = makeOverlay(planHandoff);
    planHarness.overlay.handleInput('\x1b[Z');
    for (const key of ['p', 'P']) {
      planHarness.emitted.length = 0;
      planHarness.overlay.handleInput('v'); // move away from p
      planHarness.overlay.handleInput(key);
      expect(planHarness.emitted).toHaveLength(0);
      expect(
        planHarness.overlay.getSelectedQuickActions()[planHarness.overlay.getSelectedActionIndex()]
          ?.kind,
      ).toBe('approve_plan');
      planHarness.overlay.handleInput('\r');
      expect(planHarness.emitted).toEqual([
        { type: 'approve_plan', handoffId: planHandoff.id, sessionCode: planHandoff.sessionCode },
      ]);
    }

    // 2. Failed handoff: r/R (resume) and a/A (archive)
    const failedHandoff = makeHandoff({
      id: 'hof_s165_failed',
      workSessionStatus: 'failed',
      currentSessionStatus: 'failed',
      outcome: 'failed',
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'failed',
        outcome: 'failed',
      }),
    });
    const failedHarness = makeOverlay(failedHandoff);
    failedHarness.overlay.handleInput('\x1b[Z');
    for (const [key, kind, type] of [
      ['r', 'resume', 'resume_session'],
      ['R', 'resume', 'resume_session'],
      ['a', 'archive', 'archive_session'],
      ['A', 'archive', 'archive_session'],
    ] as const) {
      failedHarness.emitted.length = 0;
      failedHarness.overlay.handleInput('v');
      failedHarness.overlay.handleInput(key);
      expect(failedHarness.emitted).toHaveLength(0);
      expect(
        failedHarness.overlay.getSelectedQuickActions()[
          failedHarness.overlay.getSelectedActionIndex()
        ]?.kind,
      ).toBe(kind);
      failedHarness.overlay.handleInput('\r');
      expect(failedHarness.emitted).toEqual([
        { type, handoffId: failedHandoff.id, sessionCode: failedHandoff.sessionCode },
      ]);
    }

    // 3. Done handoff: w/W, s/S, b/B (post_completion)
    const doneHandoff = makeHandoff({
      id: 'hof_s165_done',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'done',
        outcome: 'done',
      }),
    });
    const doneHarness = makeOverlay(doneHandoff);
    doneHarness.overlay.handleInput('\x1b[Z');
    for (const [key, action] of [
      ['w', 'wrap'],
      ['W', 'wrap'],
      ['s', 'memory'],
      ['S', 'memory'],
      ['b', 'better'],
      ['B', 'better'],
    ] as const) {
      doneHarness.emitted.length = 0;
      doneHarness.overlay.handleInput('m');
      doneHarness.overlay.handleInput(key);
      expect(doneHarness.emitted).toHaveLength(0);
      expect(
        doneHarness.overlay.getSelectedQuickActions()[doneHarness.overlay.getSelectedActionIndex()]
          ?.kind,
      ).toBe(action);
      doneHarness.overlay.handleInput('\r');
      expect(doneHarness.emitted).toEqual([
        {
          type: 'post_completion',
          handoffId: doneHandoff.id,
          sessionCode: doneHandoff.sessionCode,
          action,
        },
      ]);
    }
  });

  it('ignores legacy c/C in Quick Action Bar while keeping composer $digest + Enter intact', () => {
    const handoff = makeHandoff({
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
      }),
    });
    const { overlay, emitted, getChangeCount } = makeOverlay(handoff);
    overlay.handleInput('\x1b[Z');
    const idxBefore = overlay.getSelectedActionIndex();
    const changesBefore = getChangeCount();

    overlay.handleInput('c');
    overlay.handleInput('C');
    expect(emitted).toHaveLength(0);
    expect(overlay.getSelectedActionIndex()).toBe(idxBefore);
    expect(getChangeCount()).toBe(changesBefore);

    // Composer `$digest` + Enter still emits `digest_one`
    overlay.handleInput('i');
    expect(overlay.getFocusArea()).toBe('composer');
    for (const ch of '$digest') overlay.handleInput(ch);
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      { type: 'digest_one', handoffId: handoff.id, sessionCode: handoff.sessionCode },
    ]);
  });

  it('handles rapid re-selection before Enter and treats unavailable keys as no-ops while preserving navigation/scroll/view controls', () => {
    const handoff = makeHandoff({
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        contextualReplies: [
          { id: '1', label: '方案 A', kind: 'reply', prompt: '选方案 A', recommended: true },
          { id: '2', label: '方案 B', kind: 'reply', prompt: '选方案 B' },
        ],
      }),
    });
    const { overlay, emitted, getChangeCount } = makeOverlay(handoff);
    overlay.handleInput('\x1b[Z');
    overlay.setFeedback({ level: 'info', message: 'old info' });

    // Rapid re-selection sequence never submits until Enter
    for (const key of ['2', 'd', 'v', 'x', '1', 'm']) {
      overlay.handleInput(key);
    }
    expect(emitted).toHaveLength(0);
    expect(overlay.getFeedback()).toBeUndefined();
    expect(overlay.getSelectedQuickActions()[overlay.getSelectedActionIndex()]?.kind).toBe(
      'dismiss',
    );

    // Unavailable keys on waiting handoff are complete no-ops
    const idxBeforeNoOp = overlay.getSelectedActionIndex();
    const changesBeforeNoOp = getChangeCount();
    for (const key of ['p', 'P', 'a', 'A', 'r', 'R', 'w', 'W', 's', 'S', 'b', 'B', '3', '9', 'c', 'z']) {
      overlay.handleInput(key);
    }
    expect(emitted).toHaveLength(0);
    expect(overlay.getSelectedActionIndex()).toBe(idxBeforeNoOp);
    expect(getChangeCount()).toBe(changesBeforeNoOp);

    // Preserved navigation, scroll, view toggle work cleanly without emitting actions
    overlay.handleInput('e');
    expect(overlay.getViewMode()).toBe('full');
    overlay.handleInput('j');
    expect(overlay.getDetailScrollOffset()).toBe(1);
    overlay.handleInput('k');
    expect(overlay.getDetailScrollOffset()).toBe(0);
    overlay.handleInput('h'); // left from dismiss -> inspect
    expect(overlay.getSelectedQuickActions()[overlay.getSelectedActionIndex()]?.kind).toBe(
      'inspect',
    );
    overlay.handleInput('l'); // right back to dismiss
    expect(overlay.getSelectedQuickActions()[overlay.getSelectedActionIndex()]?.kind).toBe(
      'dismiss',
    );
    expect(emitted).toHaveLength(0);

    // Final Enter submits only the last selected action (dismiss)
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      { type: 'dismiss_one', handoffId: handoff.id, sessionCode: handoff.sessionCode },
    ]);

    // Done handoff unavailable keys (d/r/x/p) are no-ops too
    const doneHandoff = makeHandoff({
      id: 'hof_s165_done_noop',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'done',
        outcome: 'done',
      }),
    });
    const doneHarness = makeOverlay(doneHandoff);
    doneHarness.overlay.handleInput('\x1b[Z');
    const doneIdxBefore = doneHarness.overlay.getSelectedActionIndex();
    const doneChangesBefore = doneHarness.getChangeCount();
    for (const key of ['d', 'D', 'r', 'R', 'x', 'X', 'p', 'P', '1', 'c']) {
      doneHarness.overlay.handleInput(key);
    }
    expect(doneHarness.emitted).toHaveLength(0);
    expect(doneHarness.overlay.getSelectedActionIndex()).toBe(doneIdxBefore);
    expect(doneHarness.getChangeCount()).toBe(doneChangesBefore);
  });

  it('toggles multi-select items on shortcut press when multi-select is active and clears multi-select when switching to a single system action before Enter', () => {
    // 1. Reply multi-select + switch to single system action (`d`)
    const waitingHandoff = makeHandoff({
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        contextualReplies: [
          { id: '1', label: '选项一', kind: 'reply', prompt: '执行选项一', recommended: true },
          { id: '2', label: '选项二', kind: 'reply', prompt: '执行选项二' },
          { id: '3', label: '选项三', kind: 'reply', prompt: '执行选项三' },
        ],
      }),
    });
    const waitingHarness = makeOverlay(waitingHandoff);
    waitingHarness.overlay.handleInput('\x1b[Z');

    // Space checks [1], then pressing '2' and '3' toggles without submitting
    waitingHarness.overlay.handleInput(' ');
    expect(waitingHarness.overlay.getSelectedReplyIds()).toEqual(['1']);
    waitingHarness.overlay.handleInput('2');
    expect(waitingHarness.overlay.getSelectedReplyIds()).toEqual(['1', '2']);
    expect(waitingHarness.overlay.getSelectedActionIndex()).toBe(1);
    waitingHarness.overlay.handleInput('2'); // untoggle 2
    expect(waitingHarness.overlay.getSelectedReplyIds()).toEqual(['1']);
    waitingHarness.overlay.handleInput('3');
    expect(waitingHarness.overlay.getSelectedReplyIds()).toEqual(['1', '3']);
    expect(waitingHarness.overlay.getSelectedActionIndex()).toBe(2);
    expect(waitingHarness.emitted).toHaveLength(0);

    // Pressing single system key 'd' clears multi-select, highlights 'complete', and waits for Enter
    waitingHarness.overlay.setFeedback({ level: 'info', message: 'hint' });
    waitingHarness.overlay.handleInput('d');
    expect(waitingHarness.overlay.getSelectedReplyIds()).toEqual([]);
    expect(waitingHarness.overlay.getFeedback()).toBeUndefined();
    expect(
      waitingHarness.overlay.getSelectedQuickActions()[
        waitingHarness.overlay.getSelectedActionIndex()
      ]?.kind,
    ).toBe('complete');
    expect(waitingHarness.emitted).toHaveLength(0);

    waitingHarness.overlay.handleInput('\r');
    expect(waitingHarness.emitted).toEqual([
      {
        type: 'complete_session',
        handoffId: waitingHandoff.id,
        sessionCode: waitingHandoff.sessionCode,
      },
    ]);

    // Re-enter reply multi-select and submit merged reply on Enter
    waitingHarness.emitted.length = 0;
    waitingHarness.overlay.handleInput('1');
    waitingHarness.overlay.handleInput(' ');
    waitingHarness.overlay.handleInput('3');
    expect(waitingHarness.overlay.getSelectedReplyIds()).toEqual(['1', '3']);
    expect(waitingHarness.emitted).toHaveLength(0);
    waitingHarness.overlay.handleInput('\r');
    expect(waitingHarness.emitted).toHaveLength(1);
    expect(waitingHarness.emitted[0]).toMatchObject({
      type: 'reply_session',
      actionId: '1+3',
    });

    // 2. Post-completion multi-select (w/s/b) + switch to single system action ('a') + cross-group guard
    const doneWithReplies = makeHandoff({
      id: 'hof_s165_done_multi',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'done',
        outcome: 'done',
        contextualReplies: [
          { id: '1', label: '清理分支', kind: 'reply', prompt: '清理分支', recommended: true },
          { id: '2', label: '拉取远端', kind: 'reply', prompt: '拉取远端' },
        ],
      }),
    });
    const doneHarness = makeOverlay(doneWithReplies);
    doneHarness.overlay.handleInput('\x1b[Z');

    // Cross-group guard: select reply '1' via Space, then press 'w' -> refuses mixing groups & does NOT submit
    doneHarness.overlay.handleInput(' ');
    expect(doneHarness.overlay.getSelectedReplyIds()).toEqual(['1']);
    doneHarness.overlay.handleInput('w');
    expect(doneHarness.overlay.getSelectedReplyIds()).toEqual(['1']);
    expect(doneHarness.overlay.getFeedback()?.level).toBe('info');
    expect(doneHarness.emitted).toHaveLength(0);

    // Clear with Esc, then select 's' + Space + 'b' -> toggles post-completion multi-select
    doneHarness.overlay.handleInput('\x1b');
    expect(doneHarness.overlay.getSelectedReplyIds()).toEqual([]);
    doneHarness.overlay.handleInput('s');
    doneHarness.overlay.handleInput(' ');
    doneHarness.overlay.handleInput('b');
    expect(doneHarness.overlay.getSelectedReplyIds()).toEqual(['memory', 'better']);
    expect(doneHarness.emitted).toHaveLength(0);

    // Switch to single system action 'a' -> clears multi-select & waits for Enter
    doneHarness.overlay.handleInput('a');
    expect(doneHarness.overlay.getSelectedReplyIds()).toEqual([]);
    expect(
      doneHarness.overlay.getSelectedQuickActions()[doneHarness.overlay.getSelectedActionIndex()]
        ?.kind,
    ).toBe('archive');
    expect(doneHarness.emitted).toHaveLength(0);
    doneHarness.overlay.handleInput('\r');
    expect(doneHarness.emitted).toEqual([
      {
        type: 'archive_session',
        handoffId: doneWithReplies.id,
        sessionCode: doneWithReplies.sessionCode,
      },
    ]);
  });

  it('renders narrow and wide bounds safely with updated EN and ZH select-then-Enter hints', () => {
    const singleHandoff = makeHandoff({
      id: 'hof_s165_single_hint',
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
      }),
    });
    const multiHandoff = makeHandoff({
      id: 'hof_s165_multi_hint',
      quickActions: buildQuickActionsForHandoff({
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        contextualReplies: [
          { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一', recommended: true },
          { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
        ],
      }),
    });

    for (const locale of ['en-US', 'zh-CN'] as const) {
      withLocale(locale, () => {
        // Verify i18n messages directly reflect select-then-Enter and preserve Tab/←→ + {keys}
        const singleQuickHint = tFor(locale, 'tui.inbox.quickBarHint', { keys: 'd/v/m/x' });
        const multiQuickHint = tFor(locale, 'tui.inbox.quickBarHintMulti', { keys: '1/2/d/v/m/x' });
        const singleFooter = tFor(locale, 'tui.inbox.footerActions', {
          code: 'S-165',
          keys: 'd/v/m/x',
        });
        const multiFooter = tFor(locale, 'tui.inbox.footerActionsMulti', {
          code: 'S-165',
          keys: '1/2/d/v/m/x',
        });

        for (const text of [singleQuickHint, multiQuickHint]) {
          expect(text).toContain('Tab/←→/');
          expect(text).toContain('↵');
        }
        for (const text of [singleFooter, multiFooter]) {
          expect(text).toContain('Tab/←→/');
          expect(text).toContain('Enter');
        }

        // Render both single-action and multi-action handoffs across narrow & wide viewports
        for (const [label, handoff, expectedKeys] of [
          ['single', singleHandoff, 'd/v/m/x'],
          ['multi', multiHandoff, '1/2/d/v/m/x'],
        ] as const) {
          const { overlay } = makeOverlay(handoff);
          overlay.handleInput('\x1b[Z');
          overlay.handleInput('x'); // highlight last chip to also verify narrow chip scroll-into-view

          for (const [width, maxHeight] of [
            [66, 22],
            [72, 24],
            [120, 32],
            [140, 36],
          ] as const) {
            overlay.setMaxHeightProvider(() => maxHeight);
            const lines = overlay.render(width);
            expect(lines.length, `${locale}/${label}/${width}x${maxHeight}`).toBeLessThanOrEqual(
              maxHeight,
            );
            for (const line of lines) {
              expect(
                visibleWidth(line),
                `${locale}/${label}/${width}: ${stripAnsi(line)}`,
              ).toBeLessThanOrEqual(width);
            }
            if (width >= 120) {
              const plain = lines.map(stripAnsi).join('\n');
              expect(plain).toContain(`Tab/←→/${expectedKeys}`);
              expect(plain).toContain('↵');
              expect(plain).toContain('Enter');
            }
          }
        }
      });
    }
  });
});

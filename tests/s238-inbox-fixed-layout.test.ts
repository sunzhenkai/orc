import { visibleWidth, type AutocompleteProvider } from '@mariozechner/pi-tui';
import { describe, expect, it, vi } from 'vitest';
import { buildQuickActionsForHandoff } from '../src/app/session-handoff-service.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import type { SessionHandoffView, SessionQuickAction } from '../src/domain/types.js';

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

const MULTI_REPLIES: SessionQuickAction[] = [
  { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一', recommended: true },
  { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
];

function makeHandoff(index: number, overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2027-01-01T06:00:00.000Z';
  const id = overrides.id ?? `hof_s238_${index}`;
  const workSessionId = overrides.workSessionId ?? `wses_s238_${index}`;
  const sessionCode = overrides.sessionCode ?? `S-238-${index}`;
  return {
    id,
    domainId: 'dom_1',
    workSessionId,
    sessionCode,
    sessionTitle: `Task Title ${index}`,
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: `Headline ${index}`,
    summaryMarkdown: `Short summary for item ${index}`,
    artifacts: [],
    quickActions: buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: MULTI_REPLIES,
    }),
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 1800,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeAutocompleteProvider(): AutocompleteProvider {
  return {
    getSuggestions: vi.fn(async (lines: string[], cursorLine: number, cursorCol: number) => {
      const before = (lines[cursorLine] ?? '').slice(0, cursorCol);
      if (before.endsWith('/')) {
        return {
          items: [
            { value: '/review', label: '/review' },
            { value: '/fix', label: '/fix' },
          ],
          prefix: '/',
        };
      }
      return null;
    }),
    applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
      const line = lines[cursorLine] ?? '';
      const next = `${line.slice(0, cursorCol - prefix.length)}${item.value}${line.slice(cursorCol)}`;
      const nextLines = [...lines];
      nextLines[cursorLine] = next;
      return {
        lines: nextLines,
        cursorLine,
        cursorCol: cursorCol - prefix.length + item.value.length,
      };
    },
  };
}

function createOverlay(options: {
  readonly handoffs: SessionHandoffView[];
  readonly maxHeight?: number;
  readonly repliesByWorkSessionId?: ReadonlyMap<string, string>;
  readonly contextByWorkSessionId?: ReadonlyMap<string, string>;
  readonly autocompleteProvider?: AutocompleteProvider;
}): {
  readonly overlay: TaskInboxOverlayComponent;
  readonly emitted: TaskInboxAction[];
} {
  const emitted: TaskInboxAction[] = [];
  const fullReplyByWorkSessionId = new Map<string, string>();
  const contextMarkdownByWorkSessionId = new Map<string, string>();
  for (const h of options.handoffs) {
    fullReplyByWorkSessionId.set(
      h.workSessionId,
      options.repliesByWorkSessionId?.get(h.workSessionId) ??
        `Detail body for ${h.sessionCode}\nSee https://example.com/pr/${h.sessionCode}\n`,
    );
    contextMarkdownByWorkSessionId.set(
      h.workSessionId,
      options.contextByWorkSessionId?.get(h.workSessionId) ?? `### Context for ${h.sessionCode}`,
    );
  }
  const overlay = new TaskInboxOverlayComponent(
    {
      domainSlug: 'personal',
      handoffs: options.handoffs,
      busy: false,
      fullReplyByWorkSessionId,
      contextMarkdownByWorkSessionId,
    },
    (action) => emitted.push(action),
    () => {},
    options.autocompleteProvider
      ? { autocompleteProvider: options.autocompleteProvider, skillNames: ['review', 'fix'] }
      : undefined,
  );
  if (options.maxHeight !== undefined) {
    overlay.setMaxHeightProvider(() => options.maxHeight!);
  }
  overlay.focused = true;
  return { overlay, emitted };
}

describe('S238: TaskInboxOverlayComponent layout order and fixed dimensions', () => {
  it('renders multi-task selector list below detail content and directly above quick actions + composer', () => {
    const handoffs = [makeHandoff(1), makeHandoff(2), makeHandoff(3)];
    const { overlay } = createOverlay({ handoffs, maxHeight: 32 });
    const rendered = overlay.render(100).map(stripAnsi);

    expect(rendered.length).toBe(32);

    const detailHeaderRow = rendered.findIndex(
      (line) => line.includes('S-238-1') && line.includes('Task Title 1') && !line.includes('▸1'),
    );
    const detailBodyRow = rendered.findIndex((line) => line.includes('Detail body for S-238-1'));
    const listRow1 = rendered.findIndex((line) => line.includes('▸1') && line.includes('S-238-1'));
    const listRow2 = rendered.findIndex((line) => line.includes('2') && line.includes('S-238-2'));
    const listRow3 = rendered.findIndex((line) => line.includes('3') && line.includes('S-238-3'));
    const quickActionRow = rendered.findLastIndex((line) => line.includes('方案一'));
    const composerTopRow = rendered.findIndex(
      (line, idx) => idx > 0 && line.includes('╭') && line.includes('S-238-1'),
    );

    expect(detailHeaderRow).toBeGreaterThan(0);
    expect(detailBodyRow).toBeGreaterThan(detailHeaderRow);
    expect(listRow1).toBeGreaterThan(detailBodyRow);
    expect(listRow2).toBe(listRow1 + 1);
    expect(listRow3).toBe(listRow2 + 1);
    expect(quickActionRow).toBeGreaterThan(listRow3);
    expect(composerTopRow).toBeGreaterThan(quickActionRow);

    // Divider lines separate detail -> multi-task list -> quick actions
    expect(rendered[listRow1 - 1]).toContain('────');
    expect(rendered[listRow3 + 1]).toContain('────');
  });

  it('keeps multi-task list windowed around selectedIdx when many tasks exist', () => {
    const handoffs = Array.from({ length: 8 }, (_, i) => makeHandoff(i + 1));
    const { overlay } = createOverlay({ handoffs, maxHeight: 32 });

    // Move selection down to item 7 (index 6) using Alt+7
    overlay.handleInput('\x1b7');
    const rendered = overlay.render(100).map(stripAnsi);
    expect(rendered.length).toBe(32);

    const selectedListRow = rendered.findIndex(
      (line) => line.includes('▸7') && line.includes('S-238-7'),
    );
    const detailBodyRow = rendered.findIndex((line) => line.includes('Detail body for S-238-7'));
    const composerTopRow = rendered.findIndex(
      (line, idx) => idx > 0 && line.includes('╭') && line.includes('S-238-7'),
    );

    expect(detailBodyRow).toBeGreaterThan(0);
    expect(selectedListRow).toBeGreaterThan(detailBodyRow);
    expect(composerTopRow).toBeGreaterThan(selectedListRow);
  });

  it('maintains strictly identical rendered height across empty, single, multi, short/long detail, focus areas, composer wrapping/autocomplete, and confirm/feedback states', async () => {
    const targetHeight = 32;
    const width = 96;

    // 1. count = 0 (empty) and empty + feedback
    const empty = createOverlay({ handoffs: [], maxHeight: targetHeight });
    expect(empty.overlay.render(width).length).toBe(targetHeight);
    empty.overlay.setFeedback({ level: 'info', message: 'All caught up' });
    expect(empty.overlay.render(width).length).toBe(targetHeight);

    // 2. count = 1 with short detail
    const hShort = makeHandoff(1);
    const shortSingle = createOverlay({
      handoffs: [hShort],
      maxHeight: targetHeight,
      repliesByWorkSessionId: new Map([[hShort.workSessionId, 'One line reply.']]),
    });
    expect(shortSingle.overlay.render(width).length).toBe(targetHeight);

    // 3. count = 1 with long detail (80 lines) + scrolled state
    const hLong = makeHandoff(2);
    const longReply = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}: detailed analysis output`).join('\n');
    const longSingle = createOverlay({
      handoffs: [hLong],
      maxHeight: targetHeight,
      repliesByWorkSessionId: new Map([[hLong.workSessionId, longReply]]),
    });
    expect(longSingle.overlay.render(width).length).toBe(targetHeight);
    longSingle.overlay.handleInput('\x1b[6~'); // PgDn
    expect(longSingle.overlay.render(width).length).toBe(targetHeight);

    // 4. count = 2 and count = 5
    const two = createOverlay({
      handoffs: [makeHandoff(1), makeHandoff(2)],
      maxHeight: targetHeight,
    });
    expect(two.overlay.render(width).length).toBe(targetHeight);

    const five = createOverlay({
      handoffs: Array.from({ length: 5 }, (_, i) => makeHandoff(i + 1)),
      maxHeight: targetHeight,
    });
    expect(five.overlay.render(width).length).toBe(targetHeight);

    // 5. focusArea = 'actions' vs 'composer'
    five.overlay.handleInput('\x1b[Z'); // Shift+Tab -> actions (adds action preview line)
    expect(five.overlay.getFocusArea()).toBe('actions');
    expect(five.overlay.render(width).length).toBe(targetHeight);
    five.overlay.handleInput('\x07'); // Ctrl+G -> composer
    expect(five.overlay.getFocusArea()).toBe('composer');
    expect(five.overlay.render(width).length).toBe(targetHeight);

    // 6. Multi-line composer input (wrapping + newlines)
    five.overlay.getComposerEditor().setText('Line one of reply\nLine two of reply\nLine three of reply\nLine four of reply');
    expect(five.overlay.render(width).length).toBe(targetHeight);
    five.overlay.getComposerEditor().setText('');

    // 7. Composer autocomplete open
    const withAc = createOverlay({
      handoffs: [makeHandoff(1), makeHandoff(2)],
      maxHeight: targetHeight,
      autocompleteProvider: makeAutocompleteProvider(),
    });
    withAc.overlay.handleInput('/');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(withAc.overlay.render(width).length).toBe(targetHeight);

    // 8. Feedback, archive confirm (normal & running), and Ctrl+L links panel
    five.overlay.setFeedback({ level: 'warn', message: 'Network warning banner' });
    expect(five.overlay.render(width).length).toBe(targetHeight);

    five.overlay.setPendingArchiveConfirm({
      sessionCode: 'S-238-1',
      sessionTitle: 'Task Title 1',
      isRunning: true,
      runningDetail: '2 active workers running',
    });
    expect(five.overlay.render(width).length).toBe(targetHeight);
    five.overlay.setPendingArchiveConfirm(undefined);

    five.overlay.handleInput('\x0c'); // Ctrl+L -> links panel
    expect(five.overlay.isLinksPanelOpen()).toBe(true);
    expect(five.overlay.render(width).length).toBe(targetHeight);

    // 9. Tight maxHeight (16) edge case with tall confirm banner + 5 handoffs
    const tight = createOverlay({
      handoffs: Array.from({ length: 5 }, (_, i) => makeHandoff(i + 1)),
      maxHeight: 16,
    });
    tight.overlay.setPendingArchiveConfirm({
      sessionCode: 'S-238-1',
      sessionTitle: 'Long running task with an extended title that wraps across lines',
      isRunning: true,
      runningDetail: 'multiple subtasks still executing',
    });
    expect(tight.overlay.render(72).length).toBe(16);
  });

  it('keeps tab, link, multi-task list, and composer click hit zones accurate after moving the list', () => {
    const handoffs = [makeHandoff(1), makeHandoff(2), makeHandoff(3)];
    const { overlay, emitted } = createOverlay({ handoffs, maxHeight: 32 });
    const rendered = overlay.render(100).map(stripAnsi);

    // 1. Click tab in top detail header to switch to 'context' view
    const headerRow = rendered.findIndex(
      (line) => line.includes('S-238-1') && line.includes('Task Title 1') && !line.includes('▸1'),
    );
    expect(headerRow).toBeGreaterThan(0);
    // Find the active [full] tab on the right side of the header line using display columns
    const headerLine = rendered[headerRow]!;
    const lastBracketOpen = headerLine.lastIndexOf('[');
    const lastBracketClose = headerLine.lastIndexOf(']');
    expect(lastBracketOpen).toBeGreaterThan(0);
    expect(lastBracketClose).toBeGreaterThan(lastBracketOpen);
    const firstTabCol = visibleWidth(headerLine.slice(0, lastBracketOpen)) + 1;
    const secondTabCol = visibleWidth(headerLine.slice(0, lastBracketClose + 1)) + 2;
    expect(overlay.handleOverlayClick(secondTabCol, headerRow)).toBe(true);
    const afterTabRender = overlay.render(100).map(stripAnsi);
    expect(afterTabRender.some((l) => l.includes('Context for S-238-1'))).toBe(true);

    // Switch back to full view so link is rendered
    expect(overlay.handleOverlayClick(firstTabCol, headerRow)).toBe(true);
    const fullRender = overlay.render(100).map(stripAnsi);

    // 2. Click URL link in detail body
    const linkRow = fullRender.findIndex((line) => line.includes('https://example.com/pr/S-238-1'));
    expect(linkRow).toBeGreaterThan(headerRow);
    expect(overlay.handleOverlayClick(10, linkRow)).toBe(true);
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: 'open_url',
        url: 'https://example.com/pr/S-238-1',
      }),
    );

    // 3. Click second item in the bottom multi-task list to switch selection
    const listRow2 = fullRender.findIndex(
      (line) => line.includes('2') && line.includes('S-238-2') && line.includes('Task Title 2'),
    );
    expect(listRow2).toBeGreaterThan(linkRow);
    expect(overlay.handleOverlayClick(10, listRow2)).toBe(true);
    const afterSelectRender = overlay.render(100).map(stripAnsi);
    expect(afterSelectRender.some((l) => l.includes('Detail body for S-238-2'))).toBe(true);

    // 4. Switch focus to actions, then click composer box to refocus composer
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    const actionsRender = overlay.render(100).map(stripAnsi);
    const composerTopRow = actionsRender.findIndex(
      (line, idx) => idx > 0 && line.includes('╭') && line.includes('S-238-2'),
    );
    expect(composerTopRow).toBeGreaterThan(listRow2);
    // Clicking the action preview row directly above composer does NOT focus composer
    expect(overlay.handleOverlayClick(10, composerTopRow - 1)).toBe(false);
    expect(overlay.getFocusArea()).toBe('actions');
    // Clicking inside the composer focuses composer
    expect(overlay.handleOverlayClick(10, composerTopRow + 1)).toBe(true);
    expect(overlay.getFocusArea()).toBe('composer');
  });

  it('preserves detail scrolling (PgDn/PgUp) when multi-task list is rendered below detail body', () => {
    const h1 = makeHandoff(1);
    const h2 = makeHandoff(2);
    const longReply = Array.from({ length: 60 }, (_, i) => `ScrollLine-${String(i + 1).padStart(2, '0')}`).join('\n');
    const { overlay } = createOverlay({
      handoffs: [h1, h2],
      maxHeight: 26,
      repliesByWorkSessionId: new Map([[h1.workSessionId, longReply]]),
    });

    const topView = overlay.render(96).map(stripAnsi);
    expect(topView.length).toBe(26);
    expect(topView.some((l) => l.includes('ScrollLine-01'))).toBe(true);
    expect(topView.some((l) => l.includes('ScrollLine-60'))).toBe(false);

    // Scroll down several pages
    for (let i = 0; i < 10; i += 1) {
      overlay.handleInput('\x1b[6~'); // PgDn
    }
    const bottomView = overlay.render(96).map(stripAnsi);
    expect(bottomView.length).toBe(26);
    expect(bottomView.some((l) => l.includes('ScrollLine-60'))).toBe(true);
    expect(bottomView.some((l) => l.includes('ScrollLine-01'))).toBe(false);

    // Multi-task list is still below detail body and above composer
    const lastDetailRow = bottomView.findIndex((l) => l.includes('ScrollLine-60'));
    const listRow1 = bottomView.findIndex((l) => l.includes('▸1') && l.includes('S-238-1'));
    const composerTopRow = bottomView.findIndex(
      (l, idx) => idx > 0 && l.includes('╭') && l.includes('S-238-1'),
    );
    expect(listRow1).toBeGreaterThan(lastDetailRow);
    expect(composerTopRow).toBeGreaterThan(listRow1);
  });

  it('separates top status banners (feedback, pendingSubmitAction, pendingArchiveConfirm) from detail header with a divider while keeping fixed height and hit zones accurate', () => {
    const handoffs = [makeHandoff(1), makeHandoff(2), makeHandoff(3)];
    const { overlay, emitted } = createOverlay({ handoffs, maxHeight: 32 });

    // 1. Feedback banner + count > 1
    overlay.setFeedback({ level: 'ok', message: 'S-238-0 已完成处置' });
    const feedbackRender = overlay.render(100).map(stripAnsi);
    expect(feedbackRender.length).toBe(32);
    const feedbackRow = feedbackRender.findIndex((line) => line.includes('▌ ✓ S-238-0 已完成处置'));
    const detailHeaderRow = feedbackRender.findIndex(
      (line) => line.includes('S-238-1') && line.includes('Task Title 1') && !line.includes('▸1'),
    );
    expect(feedbackRow).toBe(1);
    expect(detailHeaderRow).toBe(feedbackRow + 2);
    expect(feedbackRender[feedbackRow + 1]).toContain('────');

    // Hit zones remain accurate with the top banner + divider shifting rows down
    const headerLine = feedbackRender[detailHeaderRow]!;
    const lastBracketClose = headerLine.lastIndexOf(']');
    const secondTabCol = visibleWidth(headerLine.slice(0, lastBracketClose + 1)) + 2;
    expect(overlay.handleOverlayClick(secondTabCol, detailHeaderRow)).toBe(true);
    const contextRender = overlay.render(100).map(stripAnsi);
    expect(contextRender.some((l) => l.includes('Context for S-238-1'))).toBe(true);

    // Switch back to full view and keep feedback banner active to verify link & list hit zones
    const contextHeaderRow = contextRender.findIndex(
      (line) => line.includes('S-238-1') && line.includes('Task Title 1') && !line.includes('▸1'),
    );
    const contextHeaderLine = contextRender[contextHeaderRow]!;
    const contextBracketOpen = contextHeaderLine.lastIndexOf('[');
    const firstTabCol = visibleWidth(contextHeaderLine.slice(0, contextBracketOpen)) - 2;
    expect(overlay.handleOverlayClick(firstTabCol, contextHeaderRow)).toBe(true);
    overlay.setFeedback({ level: 'ok', message: 'S-238-0 已完成处置' });

    const afterBackRender = overlay.render(100).map(stripAnsi);
    expect(afterBackRender[2]).toContain('────');
    const linkRow = afterBackRender.findIndex((line) => line.includes('https://example.com/pr/S-238-1'));
    expect(linkRow).toBeGreaterThan(detailHeaderRow);
    expect(overlay.handleOverlayClick(10, linkRow)).toBe(true);
    expect(emitted).toContainEqual(
      expect.objectContaining({ type: 'open_url', url: 'https://example.com/pr/S-238-1' }),
    );

    const listRow2 = afterBackRender.findIndex(
      (line) => line.includes('2') && line.includes('S-238-2') && line.includes('Task Title 2'),
    );
    expect(listRow2).toBeGreaterThan(linkRow);
    expect(overlay.handleOverlayClick(10, listRow2)).toBe(true);
    expect(overlay.render(100).map(stripAnsi).some((l) => l.includes('Detail body for S-238-2'))).toBe(true);

    // 2. pendingSubmitAction banner + count > 1
    overlay.setFeedback(undefined);
    overlay.handleInput('\x1b[Z'); // focus actions
    overlay.handleInput('\r'); // arm confirm for pre-selected [1]
    expect(overlay.getPendingSubmitConfirm()).toBeDefined();
    const submitConfirmRender = overlay.render(100).map(stripAnsi);
    expect(submitConfirmRender.length).toBe(32);
    const submitHeaderRow = submitConfirmRender.findIndex(
      (line) => line.includes('S-238-2') && line.includes('Task Title 2') && !line.includes('▸2'),
    );
    expect(submitHeaderRow).toBeGreaterThan(2);
    expect(submitConfirmRender[submitHeaderRow - 1]).toContain('────');
    overlay.handleInput('\x1b'); // cancel pendingSubmitAction

    // 3. pendingArchiveConfirm banner + count > 1
    overlay.setPendingArchiveConfirm({
      sessionCode: 'S-238-2',
      sessionTitle: 'Task Title 2',
      isRunning: false,
    });
    const archiveConfirmRender = overlay.render(100).map(stripAnsi);
    expect(archiveConfirmRender.length).toBe(32);
    const archiveHeaderRow = archiveConfirmRender.findIndex(
      (line) => line.includes('◎') && line.includes('S-238-2') && line.includes('Task Title 2') && !line.includes('▸2'),
    );
    expect(archiveHeaderRow).toBeGreaterThan(2);
    expect(archiveConfirmRender[archiveHeaderRow - 1]).toContain('────');
  });

  it('does not squeeze detail viewport to 0 rows on short terminals when count > 1', () => {
    const handoffs = Array.from({ length: 5 }, (_, i) => makeHandoff(i + 1));
    const { overlay } = createOverlay({
      handoffs,
      maxHeight: 16,
      repliesByWorkSessionId: new Map([[handoffs[0]!.workSessionId, 'Short terminal detail line']]),
    });
    overlay.setPendingArchiveConfirm({
      sessionCode: 'S-238-1',
      sessionTitle: 'Long running task with an extended title that wraps across lines',
      isRunning: true,
      runningDetail: 'multiple subtasks still executing',
    });
    const rendered = overlay.render(72).map(stripAnsi);
    expect(rendered.length).toBe(16);
    expect(rendered.some((line) => line.includes('Short terminal detail line'))).toBe(true);
    // Multi-task selector list is omitted when availForList <= 0 so detail viewport stays visible
    expect(rendered.some((line) => line.includes('▸1') && line.includes('S-238-1'))).toBe(false);
  });
});

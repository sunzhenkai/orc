import { visibleWidth } from '@mariozechner/pi-tui';
import { describe, expect, it } from 'vitest';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import {
  BoardOverlayComponent,
  type BoardData,
  type BoardSessionRow,
} from '../src/cli/tui/components/board-overlay.js';
import { HandoffHistoryOverlayComponent } from '../src/cli/tui/components/handoff-history-overlay.js';
import { FuzzyPickerModal, type PickerItem } from '../src/cli/tui/components/pickers.js';
import { PlanViewerComponent } from '../src/cli/tui/components/plan-viewer.js';
import {
  DEFAULT_WORK_SESSION_POLICY,
  type SessionHandoffView,
  type SessionPlan,
  type SessionTaskTreeNode,
  type WorkSession,
} from '../src/domain/types.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE =
  /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (text: string): string => text.replace(ANSI_RE, '');

function makeSession(code: string, title: string, archived = false): WorkSession {
  const iso = '2026-06-01T12:00:00.000Z';
  return {
    id: `wses_${code}`,
    code,
    domainId: 'dom_default',
    title,
    goal: `Goal for ${code}`,
    status: archived ? 'done' : 'paused',
    policy: DEFAULT_WORK_SESSION_POLICY,
    createdAt: iso,
    updatedAt: iso,
    ...(archived ? { archivedAt: iso } : {}),
  };
}

function makeBoardRow(code: string, title: string, archived = false): BoardSessionRow {
  return {
    session: makeSession(code, title, archived),
    completedTasks: 0,
    totalTasks: 1,
    isActive: !archived && code === 'S-1',
  };
}

function makeTaskNode(
  id: string,
  title: string,
  depth = 0,
  children: SessionTaskTreeNode[] = [],
): SessionTaskTreeNode {
  const now = '2026-06-01T12:00:00.000Z';
  return {
    id,
    scopeType: 'work_session',
    scopeId: 'wses_S-1',
    title,
    status: 'pending',
    position: 0,
    origin: 'planned',
    taskKind: 'task',
    dependsOn: [],
    artifacts: [],
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    depth,
    children,
  };
}

function makeHandoff(id: string, summaryMarkdown: string): SessionHandoffView {
  return {
    id,
    domainId: 'dom_default',
    workSessionId: 'wses_S-1',
    sessionCode: 'S-1',
    sessionTitle: 'Fixed Size Overlay Session',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: `Headline ${id}`,
    summaryMarkdown,
    artifacts: [],
    followUpHint: '',
    summarySource: 'llm',
    deliveryState: 'pending',
    durationMs: 5_000,
    createdAt: '2026-06-01T12:00:00.000Z',
    updatedAt: '2026-06-01T12:00:00.000Z',
  };
}

describe('s238: Fixed large overlay dimensions & scroll invariance across sibling overlays', () => {
  it('BoardOverlayComponent maintains strictly fixed height across tabs, empty lists, folds, confirm banners, and scroll', () => {
    const maxHeight = 28; // bodyBudget = 22 -> total rendered height = 22 + 4 = 26
    const expectedHeight = maxHeight - 2;
    const width = 96;

    const emptyData: BoardData = {
      domainSlug: 'default',
      sessions: [],
      archivedSessions: [],
      taskScopes: [],
      workers: [],
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
    };

    const fullData: BoardData = {
      domainSlug: 'default',
      sessions: Array.from({ length: 30 }, (_, i) =>
        makeBoardRow(`S-${i + 1}`, `Active session item ${i + 1}`),
      ),
      archivedSessions: Array.from({ length: 18 }, (_, i) =>
        makeBoardRow(`A-${i + 1}`, `Archived session item ${i + 1}`, true),
      ),
      taskScopes: [
        {
          id: 'scope_1',
          sessionCode: 'S-1',
          label: 'S-1 Scope',
          snapshot: {
            roots: [
              makeTaskNode('t1', 'Parent Task 1', 0, [
                makeTaskNode('t1_1', 'Child Task 1.1', 1),
                makeTaskNode('t1_2', 'Child Task 1.2', 1),
              ]),
              ...Array.from({ length: 25 }, (_, i) => makeTaskNode(`t_${i + 2}`, `Task ${i + 2}`)),
            ],
            summary: {
              total: 28,
              pending: 28,
              inProgress: 0,
              waitingApproval: 0,
              done: 0,
              blocked: 0,
              failed: 0,
              cancelled: 0,
              skipped: 0,
            },
          },
        },
      ],
      workers: [],
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
    };

    const board = new BoardOverlayComponent('sessions', emptyData, () => {}, () => {});
    board.setMaxHeightProvider(() => maxHeight);

    // 1. Empty state across all 3 tabs
    for (const tabKey of ['1', '2', '3']) {
      board.handleInput(tabKey);
      const lines = board.render(width);
      expect(lines.length).toBe(expectedHeight);
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }

    // 2. Populated state + confirmArchive + deleteBlockedHint on sessions tab
    board.updateData(fullData);
    board.handleInput('1');
    const sessionsBefore = board.render(width);
    expect(sessionsBefore.length).toBe(expectedHeight);
    expect(stripAnsi(sessionsBefore.join('\n'))).toContain('S-1');

    // Scroll down via wheel / scrollBy
    expect(board.scrollBy(5)).toBe(true);
    const sessionsScrolled = board.render(width);
    expect(sessionsScrolled.length).toBe(expectedHeight);
    expect(stripAnsi(sessionsScrolled.join('\n'))).not.toEqual(stripAnsi(sessionsBefore.join('\n')));

    // Trigger delete blocked hint ('x') and archive confirmation ('a')
    board.handleInput('x');
    expect(board.render(width).length).toBe(expectedHeight);
    board.handleInput('a');
    expect(board.getConfirmArchiveCode()).toBe('S-1');
    expect(board.render(width).length).toBe(expectedHeight);
    board.handleInput('n'); // cancel archive confirm

    // 3. Tasks tab: expand/collapse tree group
    board.handleInput('2');
    const tasksExpanded = board.render(width);
    expect(tasksExpanded.length).toBe(expectedHeight);
    board.handleInput(' '); // collapse Parent Task 1
    const tasksCollapsed = board.render(width);
    expect(tasksCollapsed.length).toBe(expectedHeight);

    // 4. Archive tab: collapse date group & confirmDeleteArchived banner
    board.handleInput('3');
    expect(board.render(width).length).toBe(expectedHeight);
    board.handleInput('z'); // collapse all archive groups
    expect(board.render(width).length).toBe(expectedHeight);
    board.handleInput('z'); // expand all archive groups
    board.handleInput('j'); // move from group header to first archived session
    board.handleInput('d'); // open confirm delete banner
    expect(board.render(width).length).toBe(expectedHeight);
  });

  it('PlanViewerComponent uses full maxHeight without 20-row cap, pads short plans, and scrolls long plans', () => {
    const maxHeight = 34; // maxViewport = 30 (> old 20 cap)
    const width = 90;
    const ws = makeSession('S-10', 'Plan Viewer Test');

    const longSteps = Array.from({ length: 45 }, (_, i) => `- Step ${i + 1}: verify detail`).join('\n');
    const plan: SessionPlan = {
      id: 'plan_1',
      workSessionId: ws.id,
      version: 1,
      status: 'draft',
      markdown: `# Full Plan\n\n${longSteps}`,
      sections: {
        analysis: 'Short 1-line analysis.',
        steps: longSteps,
        risks: 'Low risk.',
        acceptance: 'All tests pass.',
      },
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
    };

    const viewer = new PlanViewerComponent(ws, plan, () => {}, () => {});
    viewer.setMaxHeightProvider(() => maxHeight);

    // Full tab (long content): exact maxHeight and shows more than 20 lines (no 20-row cap)
    const fullPage1 = viewer.render(width);
    expect(fullPage1.length).toBe(maxHeight);
    const fullPage1Text = stripAnsi(fullPage1.join('\n'));
    expect(fullPage1Text).toContain('Step 1:');
    expect(fullPage1Text).toContain('Step 25:');

    // Scroll down with pageDown
    viewer.handleInput('\x1b[6~'); // pageDown
    const fullPage2 = viewer.render(width);
    expect(fullPage2.length).toBe(maxHeight);
    expect(stripAnsi(fullPage2.join('\n'))).toContain('Step 45:');

    // Switch to short section tab ('1' = Analysis, '3' = Risks): still exact maxHeight
    viewer.handleInput('1');
    const shortAnalysis = viewer.render(width);
    expect(shortAnalysis.length).toBe(maxHeight);
    expect(stripAnsi(shortAnalysis.join('\n'))).toContain('Short 1-line analysis.');

    viewer.handleInput('3');
    expect(viewer.render(width).length).toBe(maxHeight);

    // Short plan: compact height (< maxHeight) and strictly zero jitter across all 5 tabs
    const shortPlan: SessionPlan = {
      id: 'plan_short',
      workSessionId: ws.id,
      version: 2,
      status: 'approved',
      markdown: '# Short Plan\n\n- Step 1\n- Step 2',
      sections: {
        analysis: 'Brief analysis.',
        steps: '- Step 1\n- Step 2',
        risks: 'None.',
        acceptance: 'Green.',
      },
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
    };
    const shortViewer = new PlanViewerComponent(ws, shortPlan, () => {}, () => {});
    shortViewer.setMaxHeightProvider(() => maxHeight);

    const compactHeight = shortViewer.render(width).length;
    expect(compactHeight).toBeLessThan(maxHeight);
    expect(compactHeight).toBeGreaterThanOrEqual(7);
    for (const tabKey of ['0', '1', '2', '3', '4']) {
      shortViewer.handleInput(tabKey);
      const tabLines = shortViewer.render(width);
      expect(tabLines.length).toBe(compactHeight);
    }
  });

  it('FuzzyPickerModal uses full maxHeight without 13-row cap, keeps fixed height across filtering and multiSelectNotice, and scrolls', () => {
    const maxHeight = 28; // listBudget = 24 (> old 13 cap)
    const width = 88;
    const items: PickerItem<string>[] = [
      { id: 'sys_action', group: 'sys', label: 'System Action', value: 'sys' },
      ...Array.from({ length: 35 }, (_, i) => ({
        id: `item_${i + 1}`,
        group: 'opt',
        label: `Option Item ${String(i + 1).padStart(2, '0')}`,
        value: `v_${i + 1}`,
      })),
    ];

    const picker = new FuzzyPickerModal(
      'Select Item',
      items,
      () => {},
      () => {},
      () => {},
      'subtitle',
      undefined,
      undefined,
      undefined,
      {
        canToggle: (item) => item.id !== 'sys_action',
        onSubmitMultiple: () => {},
      },
    );
    picker.setMaxHeightProvider(() => maxHeight);

    // 1. Initial full list: exact maxHeight, uses full listBudget (24 items), and shows progress counter only once (in rightFooter)
    const initial = picker.render(width);
    expect(initial.length).toBe(maxHeight);
    const initialPlain = initial.map(stripAnsi);
    const initialText = initialPlain.join('\n');
    expect(initialText).toContain('Option Item 18');
    expect(initialText).toContain('Option Item 23');
    expect(initialText.match(/\(1\/36\)/g)?.length).toBe(1);
    expect(initialPlain[initialPlain.length - 1]).toContain('(1/36)');

    // 2. Trigger multiSelectNotice on non-toggleable item (sys_action at index 0)
    picker.handleInput('\t');
    const withNotice = picker.render(width);
    expect(withNotice.length).toBe(maxHeight);
    expect(stripAnsi(withNotice.join('\n'))).toContain('▲');

    // 3. Scroll down through windowed list
    for (let i = 0; i < 25; i += 1) picker.handleInput('\x1b[B'); // Down
    const scrolled = picker.render(width);
    expect(scrolled.length).toBe(maxHeight);
    const scrolledPlain = scrolled.map(stripAnsi);
    const scrolledText = scrolledPlain.join('\n');
    expect(scrolledText).toContain('Option Item 35');
    expect(scrolledText.match(/\(26\/36\)/g)?.length).toBe(1);
    expect(scrolledPlain[scrolledPlain.length - 1]).toContain('(26/36)');

    // 4. Filter down to 1 match, then 0 matches
    for (const ch of 'Item 35') picker.handleInput(ch);
    expect(picker.render(width).length).toBe(maxHeight);
    for (const ch of 'zzzzz') picker.handleInput(ch);
    const emptyFilter = picker.render(width);
    expect(emptyFilter.length).toBe(maxHeight);

    // 5. Small static list (4 items including 1 separatorBefore = 5 item rows): compact (< maxHeight) & zero jitter
    const smallItems: PickerItem<string>[] = [
      { id: 'sys_action', group: 'sys', label: 'System Action', value: 'sys' },
      { id: 's_1', group: 'opt', label: 'Small One', value: '1' },
      { id: 's_2', group: 'opt', label: 'Small Two', value: '2' },
      { id: 's_3', group: 'opt', label: 'Small Three', separatorBefore: true, value: '3' },
    ];
    const smallPicker = new FuzzyPickerModal(
      'Small Picker',
      smallItems,
      () => {},
      () => {},
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      {
        canToggle: (item) => item.id !== 'sys_action',
        onSubmitMultiple: () => {},
      },
    );
    smallPicker.setMaxHeightProvider(() => maxHeight);

    const smallInitial = smallPicker.render(width);
    const expectedCompactHeight = 4 + 5; // borders(2) + search(1) + divider(1) + 4 items + 1 separator
    expect(smallInitial.length).toBe(expectedCompactHeight);
    expect(smallInitial.length).toBeLessThan(maxHeight);

    // Trigger multiSelectNotice on non-toggleable item -> zero height jitter
    smallPicker.handleInput('\t');
    const smallWithNotice = smallPicker.render(width);
    expect(smallWithNotice.length).toBe(expectedCompactHeight);
    expect(stripAnsi(smallWithNotice.join('\n'))).toContain('▲');

    // Filter down to 1 match and 0 matches -> zero height jitter
    for (const ch of 'Small Two') smallPicker.handleInput(ch);
    expect(smallPicker.render(width).length).toBe(expectedCompactHeight);
    for (const ch of 'zzzz') smallPicker.handleInput(ch);
    expect(smallPicker.render(width).length).toBe(expectedCompactHeight);

    // Edge case: 1-item multiSelect list stays jitter-free when notice toggles
    const singleMulti = new FuzzyPickerModal(
      'Single Multi',
      [{ id: 'only_sys', group: 'sys', label: 'Only Action', value: 'sys' }],
      () => {},
      () => {},
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      {
        canToggle: () => false,
        onSubmitMultiple: () => {},
      },
    );
    singleMulti.setMaxHeightProvider(() => maxHeight);
    const singleBefore = singleMulti.render(width).length;
    expect(singleBefore).toBeLessThan(maxHeight);
    singleMulti.handleInput('\t');
    expect(singleMulti.render(width).length).toBe(singleBefore);
  });

  it('HandoffHistoryOverlayComponent renders identical fixed height for empty, single, and multi states with detail scrolling', () => {
    const maxHeight = 30;
    const width = 94;

    const overlay = new HandoffHistoryOverlayComponent(
      {
        sessionCode: 'S-1',
        sessionTitle: 'History Height Check',
        sessionStatus: 'waiting',
        handoffs: [],
        totalCount: 0,
      },
      () => {},
      () => {},
    );
    overlay.setMaxHeightProvider(() => maxHeight);

    // 1. Empty state (count === 0)
    const emptyLines = overlay.render(width);
    expect(emptyLines.length).toBe(maxHeight);

    // 2. Single long handoff with scrolling
    const longMd = Array.from({ length: 40 }, (_, i) => `- Detail line ${i + 1}`).join('\n');
    overlay.updateData({
      sessionCode: 'S-1',
      sessionTitle: 'History Height Check',
      sessionStatus: 'waiting',
      handoffs: [makeHandoff('h1', longMd)],
      totalCount: 1,
    });
    const singlePage1 = overlay.render(width);
    expect(singlePage1.length).toBe(maxHeight);
    expect(overlay.getDetailScrollOffset()).toBe(0);

    overlay.handleInput('\x1b[6~'); // pageDown
    const singlePage2 = overlay.render(width);
    expect(singlePage2.length).toBe(maxHeight);
    expect(overlay.getDetailScrollOffset()).toBeGreaterThan(0);

    // 3. Multi-record state
    overlay.updateData({
      sessionCode: 'S-1',
      sessionTitle: 'History Height Check',
      sessionStatus: 'waiting',
      handoffs: [makeHandoff('h2', 'Short summary.'), makeHandoff('h1', longMd)],
      totalCount: 2,
    });
    expect(overlay.render(width).length).toBe(maxHeight);
  });

  it('ApprovalCardComponent renders compactly for empty/short/dangerous previews and scrolls within maxHeight for long previews', () => {
    const maxHeight = 26;
    const width = 84;

    // 1. Undefined input -> compact (borders 2 + header 1 + blank 1 + 3 options = 7)
    const emptyCard = new ApprovalCardComponent(
      { toolCallId: 'tc_0', toolName: 'read_file' },
      'read',
      () => {},
      { maxHeight },
    );
    const emptyLines = emptyCard.render(width);
    expect(emptyLines.length).toBe(7);
    expect(emptyLines.length).toBeLessThan(maxHeight);

    // 2. Short 1-line input -> compact (borders 2 + header 1 + blank 1 + 3 JSON lines + blank 1 + 3 options = 11)
    const shortCard = new ApprovalCardComponent(
      { toolCallId: 'tc_1', toolName: 'run_command', input: { CommandLine: 'ls -la' } },
      'execute',
      () => {},
      { maxHeight },
    );
    const shortLines = shortCard.render(width);
    expect(shortLines.length).toBe(11);
    expect(shortLines.length).toBeLessThan(maxHeight);
    expect(stripAnsi(shortLines.join('\n'))).toContain('ls -la');

    // 3. Long scrollable input -> capped at maxHeight with scroll range hint and working PageDown
    const longInput = Array.from({ length: 40 }, (_, i) => `payload_line_${i + 1}`).join('\n');
    const longCard = new ApprovalCardComponent(
      { toolCallId: 'tc_2', toolName: 'run_command', input: longInput },
      'execute',
      () => {},
      { maxHeight },
    );
    const page1 = longCard.render(width);
    expect(page1.length).toBe(maxHeight);
    expect(stripAnsi(page1.join('\n'))).toContain('payload_line_1');
    expect(stripAnsi(page1.join('\n'))).not.toContain('payload_line_40');

    longCard.handleInput('\x1b[6~'); // pageDown
    longCard.handleInput('\x1b[6~');
    const page2 = longCard.render(width);
    expect(page2.length).toBe(maxHeight);
    expect(stripAnsi(page2.join('\n'))).not.toEqual(stripAnsi(page1.join('\n')));

    // 4. Dangerous card with short input -> compact (borders 2 + header 1 + danger banner 1 + blank 1 + 3 JSON lines + blank 1 + 2 options = 11)
    const dangerCard = new ApprovalCardComponent(
      { toolCallId: 'tc_3', toolName: 'run_command', input: { CommandLine: 'rm -rf /tmp/demo' } },
      'danger:destructive_delete',
      () => {},
      { maxHeight },
    );
    const dangerLines = dangerCard.render(width);
    expect(dangerLines.length).toBe(11);
    expect(dangerLines.length).toBeLessThan(maxHeight);
  });
});

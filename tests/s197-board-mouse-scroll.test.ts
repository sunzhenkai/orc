import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StdinBuffer, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  BOARD_WHEEL_SCROLL_ROWS,
  BoardOverlayComponent,
  type BoardAction,
  type BoardData,
  type BoardSessionRow,
} from '../src/cli/tui/components/board-overlay.js';
import { computeSplitWidths } from '../src/cli/tui/components/split-workspace.js';
import { MOUSE_WHEEL_SCROLL_LINES } from '../src/cli/tui/mouse.js';
import type { SessionTaskTreeNode, WorkSession } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class SpyTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;

  constructor(columns = 126, rows = 26) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
  }

  stop(): void {
    this.onInput = undefined;
  }

  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}

  sendInput(data: string): void {
    this.onInput?.(data);
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

function makeSessionRow(index: number, options?: { archived?: boolean }): BoardSessionRow {
  const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0) - index * 3_600_000;
  const iso = new Date(baseMs).toISOString();
  const code = options?.archived ? `A-${index + 1}` : `S-${index + 1}`;
  const session: WorkSession = {
    id: `wses_${code}`,
    code,
    domainId: 'dom_default',
    title: options?.archived ? `Archived Session ${index + 1}` : `Active Session ${index + 1}`,
    goal: `Goal ${index + 1}`,
    status: options?.archived ? 'done' : 'paused',
    policy: {
      style: 'sage',
      preset: 'ship',
      permissionMode: 'ask',
      requirePlanApproval: false,
      maxConcurrency: 2,
    },
    createdAt: iso,
    updatedAt: iso,
    ...(options?.archived ? { archivedAt: iso } : {}),
  };
  return {
    session,
    completedTasks: 0,
    totalTasks: 1,
    isActive: !options?.archived && index === 0,
  };
}

function makeTaskNode(id: string, title: string, depth = 0, children: SessionTaskTreeNode[] = []): SessionTaskTreeNode {
  const now = new Date().toISOString();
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

function makeOverflowBoardData(counts?: {
  sessions?: number;
  tasks?: number;
  archived?: number;
  secondScopeTasks?: number;
}): BoardData {
  const sessionCount = counts?.sessions ?? 24;
  const taskCount = counts?.tasks ?? 24;
  const archivedCount = counts?.archived ?? 22;
  const secondScopeCount = counts?.secondScopeTasks ?? 6;

  const scope1Roots = Array.from({ length: taskCount }, (_, i) =>
    makeTaskNode(
      `t1_${i + 1}`,
      `Task Item ${i + 1}`,
      0,
      i === 0 ? [makeTaskNode('t1_1_child', 'Child Task 1.1', 1)] : [],
    ),
  );
  const scope2Roots = Array.from({ length: secondScopeCount }, (_, i) =>
    makeTaskNode(`t2_${i + 1}`, `Scope2 Task ${i + 1}`),
  );

  return {
    domainSlug: 'default',
    sessions: Array.from({ length: sessionCount }, (_, i) => makeSessionRow(i)),
    archivedSessions: Array.from({ length: archivedCount }, (_, i) =>
      makeSessionRow(i, { archived: true }),
    ),
    taskScopes: [
      {
        id: 'scope_1',
        sessionCode: 'S-1',
        label: 'S-1 Scope',
        snapshot: {
          roots: scope1Roots,
          summary: {
            total: taskCount + 1,
            pending: taskCount + 1,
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
      {
        id: 'scope_2',
        sessionCode: 'S-2',
        label: 'S-2 Scope',
        snapshot: {
          roots: scope2Roots,
          summary: {
            total: secondScopeCount,
            pending: secondScopeCount,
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
}

function flushRender(ctrl: OrcTuiController, width = 126): string {
  return stripAnsi(ctrl.tui.render(width).join('\n'));
}

describe('s197 Mission Board trackpad & mouse wheel scrolling', () => {
  it('scrolls Sessions, Tasks & Archive tabs smoothly via SGR/X10 wheel without mutating selection, clamps high-frequency bursts, and restores keyboard follow', () => {
    const actions: BoardAction[] = [];
    let changeCount = 0;
    const data = makeOverflowBoardData({ sessions: 24, tasks: 24, archived: 22 });
    const board = new BoardOverlayComponent(
      'sessions',
      data,
      (action) => actions.push(action),
      () => {
        changeCount += 1;
      },
    );
    const maxHeight = 16; // bodyBudget = 10 -> Sessions viewport = 10 rows
    board.setMaxHeightProvider(() => maxHeight);

    const initialLines = board.render(104);
    expect(initialLines.length).toBeLessThanOrEqual(maxHeight);
    for (const line of initialLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(104);
    }
    const initialPlain = stripAnsi(initialLines.join('\n'));
    expect(initialPlain).toContain('1-10/24 · $board');
    expect(initialPlain).toContain('Active Session 1');
    expect(initialPlain).not.toContain('Active Session 15');
    expect(board.getSelectedIndex()).toBe(0);
    expect(board.getScrollOffset()).toBe(0);

    // SGR wheel down + modified wheel down + X10 wheel down scroll viewport while preserving selectedIndex=0
    board.handleInput('\x1b[<65;40;10M');
    expect(board.getScrollOffset()).toBe(BOARD_WHEEL_SCROLL_ROWS);
    expect(board.getSelectedIndex()).toBe(0);

    board.handleInput('\x1b[<73;40;10M'); // Alt + wheel_down
    board.handleInput('\x1b[Ma!!'); // Legacy X10 wheel_down
    expect(board.getScrollOffset()).toBe(BOARD_WHEEL_SCROLL_ROWS * 3);
    expect(board.getSelectedIndex()).toBe(0);

    const scrolledPlain = stripAnsi(board.render(104).join('\n'));
    expect(scrolledPlain).toContain('4-13/24 · $board');
    expect(scrolledPlain).toContain('Active Session 4');
    expect(scrolledPlain).toContain('Active Session 13');
    expect(scrolledPlain).not.toContain('Active Session 1 ');

    // SGR wheel up + modified wheel up + X10 wheel up scroll back up
    board.handleInput('\x1b[<64;40;10M');
    board.handleInput('\x1b[<68;40;10M'); // Shift + wheel_up
    board.handleInput('\x1b[M`!!'); // Legacy X10 wheel_up
    expect(board.getScrollOffset()).toBe(0);

    // Scrolling up at top bound is a no-op and does not trigger extra renders
    const changesAtTop = changeCount;
    board.handleInput('\x1b[<64;40;10M');
    board.handleInput('\x1b[<64;40;10M');
    expect(board.getScrollOffset()).toBe(0);
    expect(changeCount).toBe(changesAtTop);

    // High-frequency inertial trackpad burst past bottom clamps cleanly at maxStart (24 - 10 = 14)
    for (let i = 0; i < 60; i += 1) {
      board.handleInput('\x1b[<65;40;10M');
    }
    expect(board.getScrollOffset()).toBe(14);
    const changesAtBottom = changeCount;
    board.handleInput('\x1b[<65;40;10M');
    expect(board.getScrollOffset()).toBe(14);
    expect(changeCount).toBe(changesAtBottom);
    const bottomPlain = stripAnsi(board.render(104).join('\n'));
    expect(bottomPlain).toContain('15-24/24 · $board');
    expect(bottomPlain).toContain('Active Session 24');

    // Very first wheel-up after inertial bottom burst scrolls immediately (no accumulated debt)
    board.handleInput('\x1b[<64;40;10M');
    expect(board.getScrollOffset()).toBe(14 - BOARD_WHEEL_SCROLL_ROWS);

    // Keyboard navigation resumes following selection cleanly
    board.handleInput('\x1b[B'); // Down -> selectedIndex 1
    expect(board.getSelectedIndex()).toBe(1);
    const afterKeyPlain = stripAnsi(board.render(104).join('\n'));
    expect(board.getScrollOffset()).toBe(0);
    expect(afterKeyPlain).toContain('Active Session 2');

    // Tab 2 (Tasks & Workers): independent scroll offset + scope switch resets tasks scroll
    board.handleInput('2');
    expect(board.getActiveTab()).toBe('tasks');
    board.render(104);
    board.handleInput('\x1b[<65;40;10M');
    board.handleInput('\x1b[<65;40;10M');
    board.handleInput('\x1b[<65;40;10M');
    expect(board.getScrollOffset('tasks')).toBe(3);
    const tasksScrolledPlain = stripAnsi(board.render(104).join('\n'));
    expect(tasksScrolledPlain).toContain('Task Item 3');
    expect(tasksScrolledPlain).not.toContain('Child Task 1.1');

    // Switching scope with ']' resets tasks scroll to 0
    board.handleInput(']');
    expect(board.getScrollOffset('tasks')).toBe(0);
    expect(board.getSelectedIndex('tasks')).toBe(0);
    // Switch back to scope 1 and scroll again so we can verify per-tab preservation
    board.handleInput('[');
    board.render(104);
    board.handleInput('\x1b[<65;40;10M');
    board.handleInput('\x1b[<65;40;10M');
    expect(board.getScrollOffset('tasks')).toBe(2);

    // Tab 3 (Archive): wheel scroll works independently and preserves Tasks tab scroll
    board.handleInput('3');
    expect(board.getActiveTab()).toBe('archive');
    board.render(104);
    board.handleInput('\x1b[<65;40;10M');
    board.handleInput('\x1b[<65;40;10M');
    board.handleInput('\x1b[<65;40;10M');
    board.handleInput('\x1b[<65;40;10M');
    expect(board.getScrollOffset('archive')).toBe(4);
    expect(board.getScrollOffset('tasks')).toBe(2);

    // Archive sort ('s') resets archive scroll to follow selection
    board.handleInput('s');
    expect(board.getScrollOffset('archive')).toBe(0);

    // Returning to Tasks tab preserves its previous scroll offset
    board.handleInput('2');
    expect(board.getScrollOffset('tasks')).toBe(2);
    expect(actions.every((a) => a.type === 'tab_changed')).toBe(true);
  });

  it('preserves scroll across live updateData ticks, clamps when data shrinks, and swallows non-vertical mouse events without dismissing confirmations', () => {
    const actions: BoardAction[] = [];
    let changeCount = 0;
    const data = makeOverflowBoardData({ sessions: 20, tasks: 4, archived: 15 });
    const board = new BoardOverlayComponent(
      'sessions',
      data,
      (action) => actions.push(action),
      () => {
        changeCount += 1;
      },
    );
    board.setMaxHeightProvider(() => 14); // bodyBudget = 8 -> maxStart = 12
    board.render(100);

    // Scroll down to offset 8
    for (let i = 0; i < 8; i += 1) {
      board.handleInput('\x1b[<65;30;10M');
    }
    expect(board.getScrollOffset()).toBe(8);

    // Live spinner tick updateData keeps scroll offset pinned at 8
    board.updateData({ ...data, spinnerTick: 5 });
    expect(board.getScrollOffset()).toBe(8);

    // Data shrinking clamps scroll offset smoothly to new maxStart (11 - 8 = 3)
    const shrunk = makeOverflowBoardData({ sessions: 11, tasks: 4, archived: 15 });
    board.updateData(shrunk);
    expect(board.getScrollOffset()).toBe(3);

    // Shrinking below viewport capacity clamps scroll offset to 0 and hides range suffix
    const small = makeOverflowBoardData({ sessions: 5, tasks: 4, archived: 2 });
    board.updateData(small);
    expect(board.getScrollOffset()).toBe(0);
    const smallPlain = stripAnsi(board.render(100).join('\n'));
    expect(smallPlain).not.toContain('/5 · $board');
    expect(smallPlain).toContain('$board');

    // Armed archive confirmation is NOT dismissed by horizontal wheel, clicks, releases, motion, or key-release
    board.handleInput('a');
    expect(board.getConfirmArchiveCode()).toBe('S-1');
    const changesWhileArmed = changeCount;
    board.handleInput('\x1b[<66;30;10M'); // wheel_left
    board.handleInput('\x1b[<67;30;10M'); // wheel_right
    board.handleInput('\x1b[<0;30;10M'); // left press
    board.handleInput('\x1b[<0;30;10m'); // left release
    board.handleInput('\x1b[<35;30;10M'); // motion
    board.handleInput('\x1b[M !!'); // legacy X10 click
    board.handleInput('\x1b[97;1:3u'); // Kitty key release
    expect(board.getConfirmArchiveCode()).toBe('S-1');
    expect(actions).toEqual([]);
    expect(changeCount).toBe(changesWhileArmed);

    // Empty board safely swallows wheel and click events
    const emptyActions: BoardAction[] = [];
    const emptyBoard = new BoardOverlayComponent(
      'sessions',
      {
        domainSlug: 'default',
        sessions: [],
        archivedSessions: [],
        taskScopes: [],
        workers: [],
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
      },
      (action) => emptyActions.push(action),
      () => {},
    );
    emptyBoard.render(90);
    emptyBoard.handleInput('\x1b[<65;20;8M');
    emptyBoard.handleInput('\x1b[<64;20;8M');
    emptyBoard.handleInput('\x1b[<0;20;8M');
    expect(emptyBoard.getScrollOffset()).toBe(0);
    expect(emptyActions).toEqual([]);
  });

  it('routes terminal trackpad/wheel events to Mission Board in OrcTuiController without leaking to main feed, sidebar, or composer', async () => {
    const dir = await makeTempDir('orc-s197-board-wheel-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        models: ['gpt-4o'],
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      // Seed overflowing active sessions + archived sessions so Board & Sidebar both overflow
      for (let i = 1; i <= 24; i += 1) {
        app.workSessions.createWorkSession({
          domainSlug: 'default',
          title: `Board Scroll Session ${i}`,
          goal: `Goal ${i}`,
          preset: 'ship',
        });
      }
      for (let i = 1; i <= 18; i += 1) {
        const ws = app.workSessions.createWorkSession({
          domainSlug: 'default',
          title: `Archived Board Item ${i}`,
          goal: `Archive Goal ${i}`,
          preset: 'ship',
        });
        app.workSessions.completeWorkSession(ws.id);
        app.workSessions.archiveWorkSession(ws.id);
      }

      const term = new SpyTerminal(126, 24);
      ctrl = new OrcTuiController(app, {
        domainSlug: 'default',
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // Overflow the main conversation feed so we can detect any wheel leak
      for (let i = 1; i <= 25; i += 1) {
        ctrl.feed.addNotice('info', `Main Entry #${i}`, `Body line ${i}`);
      }
      flushRender(ctrl);

      expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);
      const sidebarStartBefore = ctrl.taskSidebar.getWindowStart();

      // Open Mission Board via $board (Ctrl+B shortcut is removed)
      term.sendInput('\x02');
      expect(ctrl.getBoardOverlay()).toBeUndefined();
      await ctrl.handleSubmit('$board');
      const board = ctrl.getBoardOverlay();
      expect(board).toBeDefined();
      expect(board!.getActiveTab()).toBe('sessions');
      flushRender(ctrl);

      // Send high-frequency batched SGR wheel-down events (trackpad burst) through StdinBuffer -> SpyTerminal -> app.ts -> BoardOverlayComponent
      const stdinBuf = new StdinBuffer({ timeout: 10 });
      stdinBuf.on('data', (seq: string) => term.sendInput(seq));
      try {
        stdinBuf.process('\x1b[<65;50;12M\x1b[<65;50;12M\x1b[<65;50;12M\x1b[<65;50;12M');
        flushRender(ctrl);

        expect(board!.getScrollOffset()).toBe(BOARD_WHEEL_SCROLL_ROWS * 4);
        // Zero leak to main feed, right sidebar, or composer
        expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);
        expect(ctrl.taskSidebar.getWindowStart()).toBe(sidebarStartBefore);
        expect(ctrl.composer.editor.getText()).toBe('');

        // Wheel up scrolls Mission Board back without leaking to main feed (main feed only scrolls up from bottom!)
        stdinBuf.process('\x1b[<64;50;12M\x1b[<64;50;12M');
        flushRender(ctrl);
        expect(board!.getScrollOffset()).toBe(BOARD_WHEEL_SCROLL_ROWS * 2);
        expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);
        expect(ctrl.taskSidebar.getWindowStart()).toBe(sidebarStartBefore);

        // Horizontal trackpad events and clicks over the Board overlay do not switch tabs or leak
        term.sendInput('\x1b[<66;50;12M');
        term.sendInput('\x1b[<67;50;12M');
        term.sendInput('\x1b[<0;50;12M');
        term.sendInput('\x1b[<0;50;12m');
        expect(board!.getActiveTab()).toBe('sessions');
        expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);
        expect(ctrl.composer.editor.getText()).toBe('');

        // Switch to Archive tab (3) and verify wheel scrolling works end-to-end there too
        term.sendInput('3');
        flushRender(ctrl);
        expect(board!.getActiveTab()).toBe('archive');
        stdinBuf.process('\x1b[<65;50;12M\x1b[<65;50;12M\x1b[<65;50;12M');
        flushRender(ctrl);
        expect(board!.getScrollOffset('archive')).toBe(BOARD_WHEEL_SCROLL_ROWS * 3);
        expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);
      } finally {
        stdinBuf.destroy();
      }

      // Close Board via Esc -> wheel routing immediately returns to main feed and right sidebar
      term.sendInput('\x1b');
      expect(ctrl.getBoardOverlay()).toBeUndefined();
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Wheel up over left main pane scrolls main feed
      term.sendInput('\x1b[<64;15;10M');
      flushRender(ctrl);
      expect(ctrl.workspaceLayout.getScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES);

      // Wheel down over right sidebar scrolls sidebar
      const geom = computeSplitWidths(126, true);
      const sidebarCol = geom.mainWidth + geom.gapWidth + 4;
      term.sendInput(`\x1b[<65;${sidebarCol};10M`);
      flushRender(ctrl);
      expect(ctrl.taskSidebar.getWindowStart()).toBeGreaterThan(sidebarStartBefore);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

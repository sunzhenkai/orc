import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { computeSplitWidths } from '../src/cli/tui/components/split-workspace.js';
import {
  isLeftMousePress,
  MOUSE_DOUBLE_CLICK_MS,
  parseMouseInput,
} from '../src/cli/tui/mouse.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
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
  private onResize?: () => void;

  constructor(columns = 130, rows = 26) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

  sendInput(data: string): void {
    this.onInput?.(data);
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
}

function flushRender(ctrl: OrcTuiController): void {
  (ctrl.tui as unknown as { doRender: () => void }).doRender();
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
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
}

function sendSgrLeftClick(term: SpyTerminal, col: number, row: number): void {
  term.sendInput(`\x1b[<0;${col};${row}M`);
  term.sendInput(`\x1b[<0;${col};${row}m`);
}

describe('Slice 43: Task Sidebar double-click to enter task context', () => {
  it('detects unmodified left mouse presses across SGR 1006 and X10 sequences', () => {
    expect(isLeftMousePress(parseMouseInput('\x1b[<0;110;4M')!)).toBe(true);
    expect(isLeftMousePress(parseMouseInput('\x1b[<0;110;4m')!)).toBe(false); // release
    expect(isLeftMousePress(parseMouseInput('\x1b[<1;110;4M')!)).toBe(false); // middle
    expect(isLeftMousePress(parseMouseInput('\x1b[<2;110;4M')!)).toBe(false); // right
    expect(isLeftMousePress(parseMouseInput('\x1b[<4;110;4M')!)).toBe(false); // shift+left
    expect(isLeftMousePress(parseMouseInput('\x1b[<16;110;4M')!)).toBe(false); // ctrl+left
    expect(isLeftMousePress(parseMouseInput('\x1b[<32;110;4M')!)).toBe(false); // drag
    expect(isLeftMousePress(parseMouseInput('\x1b[<64;110;4M')!)).toBe(false); // wheel

    // X10 left press (' ' = 32 + 0) vs release ('#' = 32 + 3)
    expect(isLeftMousePress(parseMouseInput('\x1b[M !!')!)).toBe(true);
    expect(isLeftMousePress(parseMouseInput('\x1b[M#!!')!)).toBe(false);
  });

  it('enters task context on double-click while single-click only previews without stealing composer focus', async () => {
    const dir = await makeTempDir('orc-s43-dblclick-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const t1 = app.planner.createTask({ title: 'First task', problem: 'p1', tier: 'simple' });
      const t2 = app.planner.createTask({ title: 'Second task', problem: 'p2', tier: 'medium' });

      const term = new SpyTerminal(130, 26);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      const sidebarCol = geom.mainWidth + geom.gapWidth + 4;
      const ordered = ctrl.taskSidebar.getOrderedTasks();
      expect(ordered).toHaveLength(2);
      const firstRowTask = ordered[0]!.task;
      const secondRowTask = ordered[1]!.task;
      expect(new Set([firstRowTask.code, secondRowTask.code])).toEqual(new Set([t1.code, t2.code]));

      // Row 4 is first visible task, row 5 is second visible task
      expect(ctrl.taskSidebar.getTaskAtRow(4)?.row.task.code).toBe(firstRowTask.code);
      expect(ctrl.taskSidebar.getTaskAtRow(5)?.row.task.code).toBe(secondRowTask.code);

      // Single click on row 5 previews secondRowTask without entering task context or stealing composer focus
      sendSgrLeftClick(term, sidebarCol, 5);
      flushRender(ctrl);
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(ctrl.taskSidebar.focused).toBe(false);
      expect(ctrl.taskSidebar.getSelectedTask()?.task.code).toBe(secondRowTask.code);

      // Second click on row 5 (even with slight horizontal jitter) enters secondRowTask context
      sendSgrLeftClick(term, sidebarCol + 3, 5);
      flushRender(ctrl);
      expect(ctrl.getActiveTask()?.code).toBe(secondRowTask.code);
      expect(ctrl.getConversationMode()).toBe('orchestrator');
      expect(ctrl.taskSidebar.focused).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('');

      // Double-clicking row 4 switches cleanly to firstRowTask context
      sendSgrLeftClick(term, sidebarCol, 4);
      sendSgrLeftClick(term, sidebarCol, 4);
      flushRender(ctrl);
      expect(ctrl.getActiveTask()?.code).toBe(firstRowTask.code);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('ignores expired double-clicks, mismatched rows, non-task rows, overlays, and folded sidebars', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));

    const dir = await makeTempDir('orc-s43-guards-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const t1 = app.planner.createTask({ title: 'Task One', problem: 'p1', tier: 'simple' });
      const t2 = app.planner.createTask({ title: 'Task Two', problem: 'p2', tier: 'simple' });

      const term = new SpyTerminal(130, 26);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      const sidebarCol = geom.mainWidth + geom.gapWidth + 4;

      // Two clicks spaced longer than MOUSE_DOUBLE_CLICK_MS do NOT enter task context
      sendSgrLeftClick(term, sidebarCol, 4);
      vi.advanceTimersByTime(MOUSE_DOUBLE_CLICK_MS + 50);
      sendSgrLeftClick(term, sidebarCol, 4);
      expect(ctrl.getActiveTask()).toBeUndefined();

      // Wait past threshold before testing mismatched-row clicks
      vi.advanceTimersByTime(MOUSE_DOUBLE_CLICK_MS + 50);

      // Clicking two different task rows quickly does NOT enter task context
      sendSgrLeftClick(term, sidebarCol, 4);
      vi.advanceTimersByTime(100);
      sendSgrLeftClick(term, sidebarCol, 5);
      expect(ctrl.getActiveTask()).toBeUndefined();

      // Clicking header / border / main pane / empty padding does NOT enter task context
      sendSgrLeftClick(term, sidebarCol, 1);
      sendSgrLeftClick(term, sidebarCol, 1);
      sendSgrLeftClick(term, sidebarCol, 2);
      sendSgrLeftClick(term, sidebarCol, 2);
      sendSgrLeftClick(term, 10, 4);
      sendSgrLeftClick(term, 10, 4);
      sendSgrLeftClick(term, sidebarCol, 20);
      sendSgrLeftClick(term, sidebarCol, 20);
      expect(ctrl.getActiveTask()).toBeUndefined();

      // Clicking main pane in between cancels a pending double-click
      sendSgrLeftClick(term, sidebarCol, 4);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, 15, 4);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, sidebarCol, 4);
      expect(ctrl.getActiveTask()).toBeUndefined();

      // Hidden sidebar ignores clicks in the former sidebar column
      await ctrl.handleSubmit('$sidebar hide');
      flushRender(ctrl);
      sendSgrLeftClick(term, sidebarCol, 4);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, sidebarCol, 4);
      expect(ctrl.getActiveTask()).toBeUndefined();

      // Re-show sidebar, open an overlay (Board via Ctrl+B) -> clicks do not leak to sidebar
      await ctrl.handleSubmit('$sidebar show');
      flushRender(ctrl);
      term.sendInput('\x02'); // Ctrl+B opens Board overlay
      expect(ctrl.tui.hasOverlay()).toBe(true);
      sendSgrLeftClick(term, sidebarCol, 4);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, sidebarCol, 4);
      expect(ctrl.getActiveTask()).toBeUndefined();
      term.sendInput('\x1b'); // Esc closes overlay
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Finally verify rapid double-click within threshold works cleanly on t1/t2
      const row4Code = ctrl.taskSidebar.getTaskAtRow(4)?.row.task.code;
      expect([t1.code, t2.code]).toContain(row4Code);
      sendSgrLeftClick(term, sidebarCol, 4);
      vi.advanceTimersByTime(120);
      sendSgrLeftClick(term, sidebarCol, 4);
      expect(ctrl.getActiveTask()?.code).toBe(row4Code);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('keeps scrolled sidebar rows stable between clicks and unfocuses sidebar after double-click', async () => {
    const dir = await makeTempDir('orc-s43-scroll-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      for (let i = 1; i <= 26; i += 1) {
        app.planner.createTask({ title: `Item ${i}`, problem: `p${i}`, tier: 'simple' });
      }

      const term = new SpyTerminal(130, 22);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      const sidebarCol = geom.mainWidth + geom.gapWidth + 4;

      // Wheel down a few rows inside the sidebar
      term.sendInput(`\x1b[<65;${sidebarCol};10M`);
      term.sendInput(`\x1b[<65;${sidebarCol};10M`);
      term.sendInput(`\x1b[<65;${sidebarCol};10M`);
      flushRender(ctrl);

      const startBeforeClick = ctrl.taskSidebar.getWindowStart();
      expect(startBeforeClick).toBeGreaterThan(0);

      // Target a lower visible row (row 14) so naive re-centering on click 1 would have jumped the list
      const targetBefore = ctrl.taskSidebar.getTaskAtRow(14);
      expect(targetBefore).toBeDefined();

      // Click 1 + full render MUST NOT shift the row under the cursor
      sendSgrLeftClick(term, sidebarCol, 14);
      flushRender(ctrl);
      expect(ctrl.taskSidebar.getWindowStart()).toBe(startBeforeClick);
      expect(ctrl.taskSidebar.getTaskAtRow(14)?.row.task.id).toBe(targetBefore!.row.task.id);

      // Click 2 on the same row enters that exact task
      sendSgrLeftClick(term, sidebarCol, 14);
      flushRender(ctrl);
      expect(ctrl.getActiveTask()?.code).toBe(targetBefore!.row.task.code);

      // Also verify double-click while sidebar is focused (Ctrl+R) enters task & returns focus to composer
      term.sendInput('\x12'); // Ctrl+R focuses Task Sidebar
      flushRender(ctrl);
      expect(ctrl.taskSidebar.focused).toBe(true);
      const focusedTarget = ctrl.taskSidebar.getTaskAtRow(4);
      expect(focusedTarget).toBeDefined();

      sendSgrLeftClick(term, sidebarCol, 4);
      flushRender(ctrl);
      sendSgrLeftClick(term, sidebarCol, 4);
      flushRender(ctrl);
      expect(ctrl.getActiveTask()?.code).toBe(focusedTarget!.row.task.code);
      expect(ctrl.taskSidebar.focused).toBe(false);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

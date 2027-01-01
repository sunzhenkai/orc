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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

/**
 * Returns the 1-indexed terminal screen row where `sessionCode` is visually rendered
 * inside the right Sessions Sidebar.
 */
function findSidebarSessionRow(ctrl: OrcTuiController, columns: number, sessionCode: string): number {
  const geom = computeSplitWidths(columns, true);
  const frame = ctrl.tui.render(columns);
  const idx = frame.findIndex((line) => {
    const plain = stripAnsi(line);
    const rightSlice = plain.slice(geom.mainWidth);
    return rightSlice.includes(sessionCode);
  });
  return idx >= 0 ? idx + 1 : -1;
}

/**
 * Returns the session code visually rendered on the given 1-indexed terminal screen row
 * inside the right Sessions Sidebar.
 */
function getSidebarSessionCodeAtRow(
  ctrl: OrcTuiController,
  columns: number,
  row1: number,
): string | undefined {
  const geom = computeSplitWidths(columns, true);
  const line = ctrl.tui.render(columns)[row1 - 1];
  if (!line) return undefined;
  const rightSlice = stripAnsi(line).slice(geom.mainWidth);
  const match = /\b(S-\d+)\b/u.exec(rightSlice);
  return match?.[1];
}

function sendSgrLeftClick(term: SpyTerminal, col: number, row: number): void {
  term.sendInput(`\x1b[<0;${col};${row}M`);
  term.sendInput(`\x1b[<0;${col};${row}m`);
}

describe('Slice 43: Sessions Sidebar double-click to enter WorkSession context', () => {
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

  it('enters work session context on double-click while single-click only previews without stealing composer focus', async () => {
    const dir = await makeTempDir('orc-s43-dblclick-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const s1 = app.workSessions.createWorkSession({ title: 'First session', goal: 'p1', preset: 'ship' });
      const s2 = app.workSessions.createWorkSession({ title: 'Second session', goal: 'p2', preset: 'shape' });

      const term = new SpyTerminal(130, 26);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      const sidebarCol = geom.mainWidth + geom.gapWidth + 4;
      const ordered = ctrl.taskSidebar.getOrderedSessions();
      expect(ordered).toHaveLength(2);
      const firstRowSession = ordered[0]!.session;
      const secondRowSession = ordered[1]!.session;
      expect(new Set([firstRowSession.code, secondRowSession.code])).toEqual(new Set([s1.code, s2.code]));

      const rowFirst = findSidebarSessionRow(ctrl, 130, firstRowSession.code);
      const rowSecond = findSidebarSessionRow(ctrl, 130, secondRowSession.code);
      expect(rowFirst).toBeGreaterThan(4);
      expect(rowSecond).toBe(rowFirst + 1);

      // Single click on second session row previews secondRowSession without entering session context or stealing composer focus
      sendSgrLeftClick(term, sidebarCol, rowSecond);
      flushRender(ctrl);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.taskSidebar.focused).toBe(false);
      expect(ctrl.taskSidebar.getSelectedSession()?.session.code).toBe(secondRowSession.code);

      // Second click on second session row (even with slight horizontal jitter) enters secondRowSession context
      sendSgrLeftClick(term, sidebarCol + 3, rowSecond);
      flushRender(ctrl);
      expect(ctrl.getActiveWorkSession()?.code).toBe(secondRowSession.code);
      expect(ctrl.taskSidebar.focused).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('');

      // Double-clicking first session row switches cleanly to firstRowSession context
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      flushRender(ctrl);
      expect(ctrl.getActiveWorkSession()?.code).toBe(firstRowSession.code);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('ignores expired double-clicks, mismatched rows, non-session rows, overlays, and folded sidebars', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));

    const dir = await makeTempDir('orc-s43-guards-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const s1 = app.workSessions.createWorkSession({ title: 'Session One', goal: 'p1', preset: 'ship' });
      const s2 = app.workSessions.createWorkSession({ title: 'Session Two', goal: 'p2', preset: 'ship' });

      const term = new SpyTerminal(130, 26);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      const sidebarCol = geom.mainWidth + geom.gapWidth + 4;
      const ordered = ctrl.taskSidebar.getOrderedSessions();
      const firstRowCode = ordered[0]!.session.code;
      const secondRowCode = ordered[1]!.session.code;
      const rowFirst = findSidebarSessionRow(ctrl, 130, firstRowCode);
      const rowSecond = findSidebarSessionRow(ctrl, 130, secondRowCode);
      expect(rowFirst).toBeGreaterThan(4);
      expect(rowSecond).toBe(rowFirst + 1);

      // Two clicks spaced longer than MOUSE_DOUBLE_CLICK_MS do NOT enter session context
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      vi.advanceTimersByTime(MOUSE_DOUBLE_CLICK_MS + 50);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Wait past threshold before testing mismatched-row clicks
      vi.advanceTimersByTime(MOUSE_DOUBLE_CLICK_MS + 50);

      // Clicking two different session rows quickly does NOT enter session context
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      vi.advanceTimersByTime(100);
      sendSgrLeftClick(term, sidebarCol, rowSecond);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Clicking header / border / divider / main pane / empty padding does NOT enter session context
      sendSgrLeftClick(term, sidebarCol, 1);
      sendSgrLeftClick(term, sidebarCol, 1);
      sendSgrLeftClick(term, sidebarCol, 2);
      sendSgrLeftClick(term, sidebarCol, 2);
      sendSgrLeftClick(term, sidebarCol, 3);
      sendSgrLeftClick(term, sidebarCol, 3);
      sendSgrLeftClick(term, sidebarCol, 5);
      sendSgrLeftClick(term, sidebarCol, 5);
      sendSgrLeftClick(term, 10, rowFirst);
      sendSgrLeftClick(term, 10, rowFirst);
      sendSgrLeftClick(term, sidebarCol, 20);
      sendSgrLeftClick(term, sidebarCol, 20);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Clicking main pane in between cancels a pending double-click
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, 15, rowFirst);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Hidden sidebar ignores clicks in the former sidebar column
      await ctrl.handleSubmit('$sidebar hide');
      flushRender(ctrl);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Re-show sidebar, verify Ctrl+B no longer opens Board, then open Board via $board -> clicks do not leak to sidebar
      await ctrl.handleSubmit('$sidebar show');
      flushRender(ctrl);
      term.sendInput('\x02'); // Ctrl+B removed
      expect(ctrl.tui.hasOverlay()).toBe(false);
      await ctrl.handleSubmit('$board');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      vi.advanceTimersByTime(50);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      term.sendInput('\x1b'); // Esc closes overlay
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Finally verify rapid double-click within threshold works cleanly on s1/s2
      expect([s1.code, s2.code]).toContain(firstRowCode);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      vi.advanceTimersByTime(120);
      sendSgrLeftClick(term, sidebarCol, rowFirst);
      expect(ctrl.getActiveWorkSession()?.code).toBe(firstRowCode);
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
        app.workSessions.createWorkSession({ title: `Item ${i}`, goal: `p${i}`, preset: 'ship' });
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
      const targetCodeBefore = getSidebarSessionCodeAtRow(ctrl, 130, 14);
      expect(targetCodeBefore).toBeDefined();

      // Click 1 + full render MUST NOT shift the row under the cursor
      sendSgrLeftClick(term, sidebarCol, 14);
      flushRender(ctrl);
      expect(ctrl.taskSidebar.getWindowStart()).toBe(startBeforeClick);
      expect(getSidebarSessionCodeAtRow(ctrl, 130, 14)).toBe(targetCodeBefore);

      // Click 2 on the same row enters that exact work session
      sendSgrLeftClick(term, sidebarCol, 14);
      flushRender(ctrl);
      expect(ctrl.getActiveWorkSession()?.code).toBe(targetCodeBefore);

      // Also verify double-click while sidebar is focused (Ctrl+R) enters session & returns focus to composer
      term.sendInput('\x12'); // Ctrl+R focuses Sessions Sidebar
      flushRender(ctrl);
      expect(ctrl.taskSidebar.focused).toBe(true);
      const focusedRow = 6;
      const focusedTargetCode = getSidebarSessionCodeAtRow(ctrl, 130, focusedRow);
      expect(focusedTargetCode).toBeDefined();

      sendSgrLeftClick(term, sidebarCol, focusedRow);
      flushRender(ctrl);
      sendSgrLeftClick(term, sidebarCol, focusedRow);
      flushRender(ctrl);
      expect(ctrl.getActiveWorkSession()?.code).toBe(focusedTargetCode);
      expect(ctrl.taskSidebar.focused).toBe(false);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

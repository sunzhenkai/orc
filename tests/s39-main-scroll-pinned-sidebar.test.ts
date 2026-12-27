import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { computeSplitWidths } from '../src/cli/tui/components/split-workspace.js';
import {
  DISABLE_MOUSE_TRACKING_SEQ,
  ENABLE_MOUSE_TRACKING_SEQ,
  ENTER_ALT_SCREEN_SEQ,
  EXIT_ALT_SCREEN_SEQ,
  MOUSE_WHEEL_SCROLL_LINES,
} from '../src/cli/tui/mouse.js';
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
  private onResize?: () => void;

  constructor(columns = 130, rows = 28) {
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

  countClearScrollback(): number {
    return this.writes.filter((w) => w.includes('\x1b[3J') || w.includes('\x1b[2J')).length;
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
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

function extractRightColumn(lines: readonly string[], mainWidth: number, gapWidth: number): string[] {
  const sidebarStart = mainWidth + gapWidth;
  // Drop bottom full-width StatusLine; inspect every body row
  return lines.slice(0, -1).map((line) => {
    const plain = stripAnsi(line);
    // Walk code points using visibleWidth so CJK columns slice accurately
    let col = 0;
    let idx = 0;
    while (idx < plain.length && col < sidebarStart) {
      const cp = plain.codePointAt(idx)!;
      const ch = String.fromCodePoint(cp);
      col += visibleWidth(ch);
      idx += ch.length;
    }
    return plain.slice(idx);
  });
}

describe('Slice 39: Main Session Independent Scroll with Pinned Right Task Panel', () => {
  it('keeps right Task panel byte-for-byte pinned while scrolling main conversation via mouse wheel and keyboard', async () => {
    const dir = await makeTempDir('orc-s39-pin-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      app.workSessions.createWorkSession({ title: 'Alpha session', goal: 'p1', preset: 'ship' });
      app.workSessions.createWorkSession({ title: 'Beta session', goal: 'p2', preset: 'shape' });

      const term = new SpyTerminal(130, 28);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();

      expect(term.writes).toContain(ENTER_ALT_SCREEN_SEQ);
      expect(term.writes).toContain(ENABLE_MOUSE_TRACKING_SEQ);

      // Populate long main conversation well beyond terminal viewport
      for (let i = 1; i <= 24; i += 1) {
        ctrl.feed.addUserMessage(`Main message #${i}`, 'chat');
        const ast = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
        ast.text = `Reply body #${i}\nDetail line for #${i}`;
        ast.status = 'done';
      }
      ctrl.composer.editor.setText('keep draft');
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      expect(geom.splitActive).toBe(true);

      const frameAtBottom = ctrl.tui.render(130);
      expect(frameAtBottom.length).toBe(term.rows);
      const sidebarAtBottom = extractRightColumn(frameAtBottom, geom.mainWidth, geom.gapWidth);
      expect(sidebarAtBottom[0]).toContain('◆ Sessions 2/2');
      expect(sidebarAtBottom[sidebarAtBottom.length - 1]).toContain('Ctrl+T hide');
      expect(frameAtBottom.map(stripAnsi).join('\n')).toContain('Reply body #24');
      expect(frameAtBottom.map(stripAnsi).join('\n')).not.toContain('Main message #1\n');

      // Reset counters and scroll main column UP via SGR mouse wheel (col=20 is inside left main pane)
      term.writes.length = 0;
      const redrawsBefore = ctrl.tui.fullRedraws;

      term.sendInput('\x1b[<64;20;10M');
      expect(ctrl.workspaceLayout.getScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES);
      flushRender(ctrl);

      const frameAfterWheelUp = ctrl.tui.render(130);
      expect(frameAfterWheelUp.length).toBe(term.rows);
      expect(extractRightColumn(frameAfterWheelUp, geom.mainWidth, geom.gapWidth)).toEqual(
        sidebarAtBottom,
      );
      expect(frameAfterWheelUp.map(stripAnsi).join('\n')).toContain(
        t('tui.split.moreBelowFull', { count: MOUSE_WHEEL_SCROLL_LINES }),
      );

      // Scroll further up via PgUp and Shift+Up -> right Task panel MUST remain completely identical
      term.sendInput('\x1b[5~'); // PgUp
      term.sendInput('\x1b[1;2A'); // Shift+Up
      flushRender(ctrl);
      const scrolledOffset = ctrl.workspaceLayout.getScrollOffset();
      expect(scrolledOffset).toBeGreaterThan(MOUSE_WHEEL_SCROLL_LINES);

      const frameHigherUp = ctrl.tui.render(130);
      expect(frameHigherUp.length).toBe(term.rows);
      expect(extractRightColumn(frameHigherUp, geom.mainWidth, geom.gapWidth)).toEqual(
        sidebarAtBottom,
      );
      // Composer draft is untouched while scrolling
      expect(ctrl.composer.editor.getText()).toBe('keep draft');

      // Scrolling all the way to top reveals LaunchDeck while right Task panel stays identically pinned
      expect(ctrl.workspaceLayout.scrollToTop()).toBe(true);
      flushRender(ctrl);
      const frameAtTop = ctrl.tui.render(130);
      expect(frameAtTop.length).toBe(term.rows);
      expect(stripAnsi(frameAtTop[0]!)).toContain('◆ orc');
      expect(extractRightColumn(frameAtTop, geom.mainWidth, geom.gapWidth)).toEqual(sidebarAtBottom);

      // Scroll down via SGR mouse wheel and Shift+End returns to live bottom
      term.sendInput('\x1b[<65;20;10M');
      expect(ctrl.workspaceLayout.getScrollOffset()).toBeLessThan(
        ctrl.workspaceLayout.getMaxScrollOffset(),
      );
      term.sendInput('\x1b[1;2F'); // Shift+End
      expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);
      flushRender(ctrl);

      const frameBackAtBottom = ctrl.tui.render(130);
      expect(frameBackAtBottom.map(stripAnsi).join('\n')).toContain('Reply body #24');
      expect(frameBackAtBottom.map(stripAnsi).join('\n')).not.toContain('▼');
      expect(extractRightColumn(frameBackAtBottom, geom.mainWidth, geom.gapWidth)).toEqual(
        sidebarAtBottom,
      );

      // Zero full redraws / zero scrollback wipes throughout all scrolling
      expect(ctrl.tui.fullRedraws - redrawsBefore).toBe(0);
      expect(term.countClearScrollback()).toBe(0);

      // Shutdown cleans up mouse tracking and alternate screen
      term.writes.length = 0;
      ctrl.stop();
      expect(term.writes).toContain(DISABLE_MOUSE_TRACKING_SEQ);
      expect(term.writes).toContain(EXIT_ALT_SCREEN_SEQ);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('preserves scrolled reading position when new messages arrive and snaps to bottom on submit', async () => {
    const dir = await makeTempDir('orc-s39-anchor-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'Fresh assistant reply' })),
    });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new SpyTerminal(130, 26);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();

      for (let i = 1; i <= 20; i += 1) {
        ctrl.feed.addNotice('info', `Entry #${i}`, `Payload ${i}`);
      }
      flushRender(ctrl);

      // Scroll up 9 lines from bottom
      expect(ctrl.workspaceLayout.scrollUp(9)).toBe(true);
      flushRender(ctrl);
      const offsetBeforeAppend = ctrl.workspaceLayout.getScrollOffset();
      expect(offsetBeforeAppend).toBe(9);
      const topRowBefore = stripAnsi(ctrl.tui.render(130)[0]!).slice(0, 80);

      // Append new notice while user is reading history -> visible top line stays anchored, offset grows
      ctrl.feed.addNotice('info', 'New incoming event', 'Arrived while scrolled up');
      flushRender(ctrl);
      expect(ctrl.workspaceLayout.getScrollOffset()).toBeGreaterThan(offsetBeforeAppend);
      const topRowAfter = stripAnsi(ctrl.tui.render(130)[0]!).slice(0, 80);
      expect(topRowAfter).toBe(topRowBefore);

      // Submitting a command/prompt snaps back to live bottom
      await ctrl.handleSubmit('$main show');
      flushRender(ctrl);
      expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('routes mouse wheel over the right Task Sidebar to the sidebar list without scrolling the main feed', async () => {
    const dir = await makeTempDir('orc-s39-sidebar-wheel-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      // Create more work sessions than fit in the sidebar viewport
      for (let i = 1; i <= 26; i += 1) {
        app.workSessions.createWorkSession({ title: `Sidebar item ${i}`, goal: `p${i}`, preset: 'ship' });
      }

      const term = new SpyTerminal(130, 24);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();

      for (let i = 1; i <= 20; i += 1) {
        ctrl.feed.addNotice('info', `Main entry #${i}`, `Body ${i}`);
      }
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      const sidebarCol = geom.mainWidth + geom.gapWidth + 4;
      const initialSidebarStart = ctrl.taskSidebar.getWindowStart();

      // Wheel down over the right Task Sidebar scrolls ONLY the Task Sidebar list, NOT the main feed
      term.sendInput(`\x1b[<65;${sidebarCol};10M`);
      term.sendInput(`\x1b[<65;${sidebarCol};10M`);
      flushRender(ctrl);

      expect(ctrl.taskSidebar.getWindowStart()).toBeGreaterThan(initialSidebarStart);
      expect(ctrl.workspaceLayout.getScrollOffset()).toBe(0);

      // Wheel up over the left main feed scrolls ONLY the main feed, NOT the Task Sidebar list
      const sidebarStartAfterWheel = ctrl.taskSidebar.getWindowStart();
      term.sendInput('\x1b[<64;15;10M');
      flushRender(ctrl);

      expect(ctrl.workspaceLayout.getScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES);
      expect(ctrl.taskSidebar.getWindowStart()).toBe(sidebarStartAfterWheel);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

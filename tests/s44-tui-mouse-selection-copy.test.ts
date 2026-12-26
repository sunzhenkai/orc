import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CURSOR_MARKER, StdinBuffer, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  copyTextToClipboard,
  encodeOsc52ClipboardSeq,
  OSC52_MAX_BYTES,
  resolveNativeClipboardCommands,
  type NativeClipboardCommand,
} from '../src/cli/tui/clipboard.js';
import { computeSplitWidths } from '../src/cli/tui/components/split-workspace.js';
import {
  DISABLE_MOUSE_TRACKING_SEQ,
  ENABLE_MOUSE_TRACKING_SEQ,
  isLeftMouseDrag,
  isLeftMouseRelease,
  parseMouseInput,
} from '../src/cli/tui/mouse.js';
import {
  detectPanelInnerBounds,
  extractSelectedText,
  highlightLineColumns,
  type SelectionPaneRect,
} from '../src/cli/tui/selection.js';
import { palette, renderPanel } from '../src/cli/tui/theme.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const originalTerm = process.env['TERM'];
const originalNoColor = process.env['NO_COLOR'];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  process.env['TERM'] = 'xterm-256color';
  delete process.env['NO_COLOR'];
});

afterEach(async () => {
  if (originalTerm === undefined) delete process.env['TERM'];
  else process.env['TERM'] = originalTerm;
  if (originalNoColor === undefined) delete process.env['NO_COLOR'];
  else process.env['NO_COLOR'] = originalNoColor;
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
}

function flushRender(ctrl: OrcTuiController): void {
  (ctrl.tui as unknown as { doRender: () => void }).doRender();
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

function decodeOsc52Writes(writes: readonly string[]): string[] {
  const decoded: string[] = [];
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/gu;
  for (const w of writes) {
    for (const match of w.matchAll(re)) {
      decoded.push(Buffer.from(match[1]!, 'base64').toString('utf8'));
    }
  }
  return decoded;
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

function sendSgrDrag(
  term: SpyTerminal,
  startCol: number,
  startRow: number,
  endCol: number,
  endRow: number,
): void {
  term.sendInput(`\x1b[<0;${startCol};${startRow}M`);
  term.sendInput(`\x1b[<32;${endCol};${endRow}M`);
  term.sendInput(`\x1b[<0;${endCol};${endRow}m`);
}

function sendSgrClick(term: SpyTerminal, col: number, row: number): void {
  term.sendInput(`\x1b[<0;${col};${row}M`);
  term.sendInput(`\x1b[<0;${col};${row}m`);
}

describe('Slice 44: TUI split-pane & overlay drag text selection and clipboard copy', () => {
  it('enables ?1002h button-event drag mode and parses SGR/X10 drag & release events cleanly', () => {
    expect(ENABLE_MOUSE_TRACKING_SEQ).toContain('\x1b[?1000h');
    expect(ENABLE_MOUSE_TRACKING_SEQ).toContain('\x1b[?1002h');
    expect(ENABLE_MOUSE_TRACKING_SEQ).toContain('\x1b[?1006h');
    expect(DISABLE_MOUSE_TRACKING_SEQ).toContain('\x1b[?1002l');
    expect(DISABLE_MOUSE_TRACKING_SEQ).toContain('\x1b[?1006l');
    expect(DISABLE_MOUSE_TRACKING_SEQ).toContain('\x1b[?1000l');

    // SGR drag (32) vs non-left drags / hover / modifiers
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<32;15;8M')!)).toBe(true);
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<32;15;8m')!)).toBe(false);
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<33;15;8M')!)).toBe(false); // middle drag
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<34;15;8M')!)).toBe(false); // right drag
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<35;15;8M')!)).toBe(false); // bare hover
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<36;15;8M')!)).toBe(false); // shift+left drag
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<0;15;8M')!)).toBe(false); // press
    expect(isLeftMouseDrag(parseMouseInput('\x1b[<64;15;8M')!)).toBe(false); // wheel

    // X10 left drag ('@' = 32 + 32)
    expect(isLeftMouseDrag(parseMouseInput('\x1b[M@!!')!)).toBe(true);

    // SGR & X10 left releases vs middle/right/wheel releases
    expect(isLeftMouseRelease(parseMouseInput('\x1b[<0;15;8m')!)).toBe(true);
    expect(isLeftMouseRelease(parseMouseInput('\x1b[<4;15;8m')!)).toBe(true); // left release w/ shift
    expect(isLeftMouseRelease(parseMouseInput('\x1b[<32;15;8m')!)).toBe(true); // left release w/ motion bit
    expect(isLeftMouseRelease(parseMouseInput('\x1b[<1;15;8m')!)).toBe(false); // middle release
    expect(isLeftMouseRelease(parseMouseInput('\x1b[<2;15;8m')!)).toBe(false); // right release
    expect(isLeftMouseRelease(parseMouseInput('\x1b[<64;15;8m')!)).toBe(false); // wheel release
    expect(isLeftMouseRelease(parseMouseInput('\x1b[<0;15;8M')!)).toBe(false); // press
    expect(isLeftMouseRelease(parseMouseInput('\x1b[M#!!')!)).toBe(true); // X10 release

    // StdinBuffer splits chunked ?1002h drag events accurately
    const buffer = new StdinBuffer({ timeout: 10 });
    const received: string[] = [];
    buffer.on('data', (seq: string) => received.push(seq));
    buffer.process('\x1b[<0;10;5M\x1b[<32;12;');
    buffer.process('5M\x1b[<0;12;5m');
    buffer.destroy();
    expect(received).toEqual(['\x1b[<0;10;5M', '\x1b[<32;12;5M', '\x1b[<0;12;5m']);
  });

  it('encodes OSC 52 UTF-8/CJK clipboard sequences and resolves platform-specific native fallbacks', () => {
    const seq = encodeOsc52ClipboardSeq('hello 你好\n第二行');
    expect(decodeOsc52Writes([seq])).toEqual(['hello 你好\n第二行']);

    expect(resolveNativeClipboardCommands('darwin', {})).toEqual([{ command: 'pbcopy', args: [] }]);
    expect(resolveNativeClipboardCommands('win32', {})).toEqual([
      { command: 'clip.exe', args: [] },
    ]);
    expect(resolveNativeClipboardCommands('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toEqual([
      { command: 'wl-copy', args: [] },
    ]);
    expect(resolveNativeClipboardCommands('linux', { DISPLAY: ':0' })).toEqual([
      { command: 'xclip', args: ['-selection', 'clipboard'] },
      { command: 'xsel', args: ['--clipboard', '--input'] },
    ]);
    expect(
      resolveNativeClipboardCommands('linux', {
        WAYLAND_DISPLAY: 'wayland-0',
        DISPLAY: ':0',
        WSL_DISTRO_NAME: 'Ubuntu',
      }).map((c) => c.command),
    ).toEqual(['wl-copy', 'xclip', 'xsel', 'clip.exe']);
    expect(resolveNativeClipboardCommands('linux', {})).toEqual([]);

    const writes: string[] = [];
    const nativeCalls: Array<{ commands: readonly NativeClipboardCommand[]; text: string }> = [];
    const res = copyTextToClipboard('复制测试\nline 2', {
      writeTerminal: (s) => writes.push(s),
      enableNativeFallback: true,
      platform: 'linux',
      env: { DISPLAY: ':0' },
      spawnNative: (commands, text) => {
        nativeCalls.push({ commands, text });
        return true;
      },
    });
    expect(res).toEqual({
      osc52Sent: true,
      nativeAttempted: true,
      charCount: 11,
      lineCount: 2,
    });
    expect(decodeOsc52Writes(writes)).toEqual(['复制测试\nline 2']);
    expect(nativeCalls).toHaveLength(1);
    expect(nativeCalls[0]!.text).toBe('复制测试\nline 2');

    // Guard against huge OSC 52 payloads while still allowing native fallback
    const hugeWrites: string[] = [];
    const hugeText = 'a'.repeat(OSC52_MAX_BYTES + 10);
    const hugeRes = copyTextToClipboard(hugeText, {
      writeTerminal: (s) => hugeWrites.push(s),
      enableNativeFallback: true,
      platform: 'darwin',
      spawnNative: () => true,
    });
    expect(hugeRes.osc52Sent).toBe(false);
    expect(hugeWrites).toHaveLength(0);
    expect(hugeRes.nativeAttempted).toBe(true);
  });

  it('highlights and extracts CJK/styled/CURSOR_MARKER lines without width drift or half-char slicing', () => {
    const styled = `${palette.task('你好')} ${palette.bold('world')}${CURSOR_MARKER}  `;
    const highlighted = highlightLineColumns(styled, 1, 7);

    // Width stays identical and CURSOR_MARKER survives at the exact visual column
    expect(visibleWidth(highlighted)).toBe(visibleWidth(styled));
    const origCursorCol = visibleWidth(styled.slice(0, styled.indexOf(CURSOR_MARKER)));
    const hlCursorIdx = highlighted.indexOf(CURSOR_MARKER);
    expect(hlCursorIdx).toBeGreaterThan(-1);
    expect(visibleWidth(highlighted.slice(0, hlCursorIdx))).toBe(origCursorCol);
    expect(highlighted).toContain(palette.selectionBgCode);
    expect(stripAnsi(highlighted)).toBe('你好 world  ');

    // Original SGR color is restored right after a mid-span selection ends
    const amber = palette.task('abcdef');
    const midHighlighted = highlightLineColumns(amber, 1, 3);
    expect(midHighlighted).toContain(`${palette.selectionBgCode}${palette.selectionFgCode}bcd`);
    expect(midHighlighted).toContain('\x1b[0m\x1b[38;2;245;158;11mef');
    expect(stripAnsi(midHighlighted)).toBe('abcdef');

    // NO_COLOR uses reverse video (\x1b[7m) and TERM=dumb skips ANSI injection
    process.env['NO_COLOR'] = '1';
    expect(highlightLineColumns('hello world', 0, 4)).toContain('\x1b[7mhello\x1b[0m');
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'dumb';
    expect(highlightLineColumns('hello world', 0, 4)).toBe('hello world');
    process.env['TERM'] = 'xterm-256color';

    // Overlapping either half of wide CJK chars selects the full grapheme cleanly
    const pane: SelectionPaneRect = {
      id: 'main',
      hitMinCol: 0,
      hitMaxCol: 19,
      hitMinRow: 0,
      hitMaxRow: 2,
      minCol: 0,
      maxCol: 19,
      minRow: 0,
      maxRow: 2,
    };
    const lines = [
      `${palette.task('你好世界')}            `,
      `foo bar             `,
      `   trailing         `,
    ];

    // Col 1 (2nd cell of '你') to col 4 (1st cell of '世') => '你好世'
    expect(
      extractSelectedText(lines, {
        pane,
        start: { col: 1, row: 0 },
        end: { col: 4, row: 0 },
      }),
    ).toBe('你好世');

    // Intentional mid-line trailing space is preserved ('foo ' in 'foo bar')
    expect(
      extractSelectedText(lines, {
        pane,
        start: { col: 0, row: 1 },
        end: { col: 3, row: 1 },
      }),
    ).toBe('foo ');

    // Multi-line extraction strips layout padding on every line
    expect(
      extractSelectedText(lines, {
        pane,
        start: { col: 2, row: 0 },
        end: { col: 18, row: 2 },
      }),
    ).toBe('好世界\nfoo bar\n   trailing');

    // Blank padding-only drag yields empty string
    expect(
      extractSelectedText(lines, {
        pane,
        start: { col: 10, row: 0 },
        end: { col: 18, row: 0 },
      }),
    ).toBe('');

    // Panel border + symmetric 1-col padding detector excludes │ and padding margins
    const panelLines = renderPanel({
      width: 24,
      lines: ['Alpha task', 'Beta task'],
      paddingX: 1,
    });
    expect(
      detectPanelInnerBounds(panelLines, { minCol: 0, maxCol: 23, minRow: 0, maxRow: 3 }),
    ).toEqual({
      minCol: 2,
      maxCol: 21,
      minRow: 1,
      maxRow: 2,
    });
  });

  it('isolates left-pane and right-sidebar drags, copies via OSC 52, and preserves sidebar double-click', async () => {
    const dir = await makeTempDir('orc-s44-split-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      app.workSessions.createWorkSession({ title: 'SidebarAlpha', goal: 'p1', preset: 'ship' });
      app.workSessions.createWorkSession({ title: 'SidebarBeta', goal: 'p2', preset: 'shape' });

      const term = new SpyTerminal(130, 26);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.setFocus(ctrl.composer);
      ctrl.tui.start();

      // Add distinctive multi-line content in the left feed
      ctrl.feed.addNotice('info', 'LEFT_ALPHA_TOKEN', 'LEFT_BETA_中文内容');
      flushRender(ctrl);

      const geom = computeSplitWidths(130, true);
      expect(geom.splitActive).toBe(true);

      const rendered = ctrl.tui.render(130).map((l) => stripAnsi(l));
      const leftAlphaRowIdx = rendered.findIndex((l) => l.includes('LEFT_ALPHA_TOKEN'));
      const leftBetaRowIdx = rendered.findIndex((l) => l.includes('LEFT_BETA_中文内容'));
      expect(leftAlphaRowIdx).toBeGreaterThan(-1);
      expect(leftBetaRowIdx).toBeGreaterThan(leftAlphaRowIdx);

      // Drag in left pane across both rows, intentionally overshooting horizontally into right sidebar!
      term.writes.length = 0;
      const startCol1 = rendered[leftAlphaRowIdx]!.indexOf('LEFT_ALPHA_TOKEN') + 1;
      sendSgrDrag(term, startCol1, leftAlphaRowIdx + 1, 125, leftBetaRowIdx + 1);
      flushRender(ctrl);

      const mainCopies = decodeOsc52Writes(term.writes);
      expect(mainCopies).toHaveLength(1);
      expect(mainCopies[0]).toContain('LEFT_ALPHA_TOKEN');
      expect(mainCopies[0]).toContain('LEFT_BETA_中文内容');
      // Strictly clamped to left pane: ZERO right-sidebar text or panel borders leaked!
      expect(mainCopies[0]).not.toContain('SidebarAlpha');
      expect(mainCopies[0]).not.toContain('SidebarBeta');
      expect(mainCopies[0]).not.toContain('│');

      // Highlight is actively rendered inside left pane, and status line displays copy badge
      expect(ctrl.selection.hasCommittedSelection()).toBe(true);
      const highlightedFrame = ctrl.tui.render(130);
      expect(highlightedFrame[leftAlphaRowIdx]).toContain(palette.selectionBgCode);
      expect(stripAnsi(highlightedFrame[highlightedFrame.length - 1]!)).toContain(
        t('tui.app.copiedChars', { chars: 1 }).slice(0, 6),
      );

      // Instinctive Ctrl+C re-copies and clears selection without triggering quit hint or touching composer
      ctrl.composer.editor.setText('keep draft');
      term.writes.length = 0;
      term.sendInput('\x03');
      flushRender(ctrl);
      expect(decodeOsc52Writes(term.writes)).toEqual([mainCopies[0]]);
      expect(ctrl.selection.hasSelection()).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('keep draft');
      ctrl.composer.editor.setText('');

      // Drag inside right Sessions Sidebar across both session rows, overshooting left into main pane!
      const ordered = ctrl.taskSidebar.getOrderedSessions();
      expect(ordered).toHaveLength(2);
      const firstSession = ordered[0]!.session;
      const secondSession = ordered[1]!.session;
      const framePlain = ctrl.tui.render(130).map((l) => stripAnsi(l));
      const firstRow1 =
        framePlain.findIndex((l) => l.slice(geom.mainWidth).includes(firstSession.code)) + 1;
      const secondRow1 =
        framePlain.findIndex((l) => l.slice(geom.mainWidth).includes(secondSession.code)) + 1;
      expect(firstRow1).toBeGreaterThan(0);
      expect(secondRow1).toBe(firstRow1 + 1);

      term.writes.length = 0;
      const sidebarStartCol = geom.mainWidth + geom.gapWidth + 3;
      // Reverse/overshoot drag from secondRow1 col sidebarEnd -> firstRow1 col 10 (inside main pane)
      sendSgrDrag(term, 127, secondRow1, 10, firstRow1);
      flushRender(ctrl);

      const sidebarCopies = decodeOsc52Writes(term.writes);
      expect(sidebarCopies).toHaveLength(1);
      expect(sidebarCopies[0]).toContain(firstSession.code);
      expect(sidebarCopies[0]).toContain(secondSession.code);
      expect(sidebarCopies[0]).not.toContain('│');
      expect(sidebarCopies[0]).not.toContain('LEFT_ALPHA_TOKEN');
      // Dragging in sidebar MUST NOT enter session context
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Double-clicking a Sessions Sidebar row STILL enters work session context cleanly
      sendSgrClick(term, sidebarStartCol, secondRow1);
      sendSgrClick(term, sidebarStartCol, secondRow1);
      flushRender(ctrl);
      expect(ctrl.getActiveWorkSession()?.code).toBe(secondSession.code);

      // Typing a regular character clears any committed selection and inserts the character
      const sessionFrame = ctrl.tui.render(130).map((l) => stripAnsi(l));
      const anyTextRow = sessionFrame.findIndex((l) => l.includes(secondSession.code));
      expect(anyTextRow).toBeGreaterThan(-1);
      sendSgrDrag(term, 2, anyTextRow + 1, 20, anyTextRow + 1);
      expect(ctrl.selection.hasCommittedSelection()).toBe(true);
      term.sendInput('x');
      expect(ctrl.selection.hasSelection()).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('x');

      // Terminal resize clears active selection cleanly
      sendSgrDrag(term, 2, anyTextRow + 1, 20, anyTextRow + 1);
      expect(ctrl.selection.hasCommittedSelection()).toBe(true);
      term.resize(110, 24);
      flushRender(ctrl);
      expect(ctrl.selection.hasSelection()).toBe(false);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('supports drag-select copy inside modal overlays (Session Inbox) without leaking borders or backdrop', async () => {
    const dir = await makeTempDir('orc-s44-overlay-');
    const bridge = new FakeBridge(async () => ({
      text: 'INBOX_SECRET_LINE_ONE\nINBOX_SECOND_中文行\n第三行收尾内容',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new SpyTerminal(126, 28);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();
      ctrl.feed.addNotice('info', 'BACKDROP_SHOULD_NOT_LEAK');

      const handle = app.workSessionRunner.dispatchTurn({
        domainSlug: 'personal',
        title: 'OverlayCopySession',
        goal: 'check copy',
        input: 'check copy',
        cwd: dir,
        preset: 'ship',
      });
      await handle.promise;

      // Open Task Inbox overlay and render full composited frame
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      flushRender(ctrl);

      const overlayPane = ctrl.selection.getPanes()[0];
      expect(overlayPane?.id).toBe('overlay');

      // Find the rendered overlay line containing the task title or reply snippet
      const prevLines = (ctrl.tui as unknown as { previousLines: string[] }).previousLines;
      const plainFrame = prevLines.map((l) => stripAnsi(l));
      const targetRowIdx = plainFrame.findIndex(
        (l, idx) =>
          idx >= overlayPane!.minRow &&
          idx <= overlayPane!.maxRow &&
          l.includes('INBOX_SECRET_LINE_ONE'),
      );
      expect(targetRowIdx).toBeGreaterThan(-1);

      // Drag across the overlay line, overshooting outside left/right edges into dimmed backdrop
      term.writes.length = 0;
      sendSgrDrag(term, overlayPane!.minCol + 1, targetRowIdx + 1, 125, targetRowIdx + 1);
      flushRender(ctrl);

      const copied = decodeOsc52Writes(term.writes);
      expect(copied).toHaveLength(1);
      expect(copied[0]).toContain('INBOX_SECRET_LINE_ONE');
      expect(copied[0]).not.toContain('│');
      expect(copied[0]).not.toContain('BACKDROP_SHOULD_NOT_LEAK');

      // Wheel scrolling inside Task Inbox still scrolls and clears selection highlight
      expect(ctrl.selection.hasCommittedSelection()).toBe(true);
      term.sendInput('\x1b[<65;40;12M');
      expect(ctrl.selection.hasSelection()).toBe(false);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('falls back to press+release selection when a terminal omits ?1002h intermediate motion events', async () => {
    const dir = await makeTempDir('orc-s44-x10-fallback-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new SpyTerminal(120, 24);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();
      ctrl.feed.addNotice('ok', 'FALLBACK_COPY_TARGET');
      flushRender(ctrl);

      const rendered = ctrl.tui.render(120).map((l) => stripAnsi(l));
      const rowIdx = rendered.findIndex((l) => l.includes('FALLBACK_COPY_TARGET'));
      expect(rowIdx).toBeGreaterThan(-1);
      const startCol = rendered[rowIdx]!.indexOf('FALLBACK_COPY_TARGET') + 1;
      const endCol = startCol + 'FALLBACK_COPY_TARGET'.length - 1;

      // Press at start, release directly at end with no intermediate 32 motion sequence
      term.writes.length = 0;
      term.sendInput(`\x1b[<0;${startCol};${rowIdx + 1}M`);
      term.sendInput(`\x1b[<0;${endCol};${rowIdx + 1}m`);

      expect(decodeOsc52Writes(term.writes)).toEqual(['FALLBACK_COPY_TARGET']);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

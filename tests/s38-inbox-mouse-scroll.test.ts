import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StdinBuffer, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import {
  DISABLE_MOUSE_TRACKING_SEQ,
  ENABLE_MOUSE_TRACKING_SEQ,
  ENTER_ALT_SCREEN_SEQ,
  EXIT_ALT_SCREEN_SEQ,
  MOUSE_WHEEL_SCROLL_LINES,
  isMouseInputSequence,
  parseMouseInput,
} from '../src/cli/tui/mouse.js';
import type { SessionHandoffView } from '../src/domain/types.js';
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

  constructor(columns = 126, rows = 32) {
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

function makeLongHandoff(code = 'S-1'): SessionHandoffView {
  const now = new Date().toISOString();
  const lines = [
    '**结论**：已完成全量巡检，待确认处置方案。',
    '',
    '**关键产出**：',
    ...Array.from({ length: 36 }, (_, idx) => `- 条目 ${idx + 1}：模块检查结果正常，详见报告第 ${idx + 1} 节。`),
  ];
  return {
    id: `ho_${code}`,
    domainId: 'dom_personal',
    workSessionId: `ws_${code}`,
    sessionCode: code,
    sessionTitle: `长报告会话 ${code}`,
    workSessionStatus: 'paused',
    currentSessionStatus: 'paused',
    outcome: 'awaiting_action',
    headline: '已完成全量巡检，待确认处置方案',
    summaryMarkdown: lines.join('\n'),
    artifacts: [],
    quickActions: [],
    summarySource: 'heuristic',
    durationMs: 1200,
    deliveryState: 'pending',
    createdAt: now,
    updatedAt: now,
  };
}

describe('s38 Task Inbox mouse wheel scrolling', () => {
  it('parses SGR 1006 and legacy X10 mouse sequences and ignores non-mouse keys', () => {
    expect(parseMouseInput('\x1b[<64;42;15M')).toEqual({
      kind: 'wheel_up',
      buttonCode: 64,
      col: 42,
      row: 15,
      release: false,
    });
    expect(parseMouseInput('\x1b[<65;42;15M')).toEqual({
      kind: 'wheel_down',
      buttonCode: 65,
      col: 42,
      row: 15,
      release: false,
    });
    // Modifier bits (Shift=4, Alt=8, Ctrl=16) preserve wheel direction
    expect(parseMouseInput('\x1b[<68;10;10M')?.kind).toBe('wheel_up');
    expect(parseMouseInput('\x1b[<73;10;10M')?.kind).toBe('wheel_down');
    expect(parseMouseInput('\x1b[<80;10;10M')?.kind).toBe('wheel_up');
    expect(parseMouseInput('\x1b[<66;10;10M')?.kind).toBe('wheel_left');
    expect(parseMouseInput('\x1b[<67;10;10M')?.kind).toBe('wheel_right');

    // Clicks, releases, motion, extra buttons, and wheel-release are recognized as non-wheel mouse events
    expect(parseMouseInput('\x1b[<0;20;10M')?.kind).toBe('other');
    expect(parseMouseInput('\x1b[<0;20;10m')?.kind).toBe('other');
    expect(parseMouseInput('\x1b[<35;20;10M')?.kind).toBe('other');
    expect(parseMouseInput('\x1b[<128;20;10M')?.kind).toBe('other');
    expect(parseMouseInput('\x1b[<64;20;10m')?.kind).toBe('other');

    // Legacy X10 wheel up (64 + 32 = 96 = '`'), wheel down (65 + 32 = 97 = 'a'), left click (0 + 32 = ' ')
    expect(parseMouseInput('\x1b[M`!!')?.kind).toBe('wheel_up');
    expect(parseMouseInput('\x1b[Ma!!')?.kind).toBe('wheel_down');
    expect(parseMouseInput('\x1b[M !!')?.kind).toBe('other');

    // Regular keys and CSI keyboard sequences are not mouse sequences
    expect(parseMouseInput('a')).toBeNull();
    expect(parseMouseInput('\x1b')).toBeNull();
    expect(parseMouseInput('\x1b[A')).toBeNull();
    expect(parseMouseInput('\x1b[6~')).toBeNull();
    expect(parseMouseInput('\x1b[1;2B')).toBeNull();
    expect(parseMouseInput('\x1b[13;2u')).toBeNull();
    expect(isMouseInputSequence('\x1b[<65;10;10M')).toBe(true);
    expect(isMouseInputSequence('\x1b[6~')).toBe(false);
  });

  it('splits chunked and batched SGR mouse sequences through pi-tui StdinBuffer', () => {
    const buffer = new StdinBuffer({ timeout: 10 });
    const received: string[] = [];
    buffer.on('data', (seq: string) => received.push(seq));

    // Split a single SGR event across chunks + batch two events together
    buffer.process('\x1b[<65;');
    buffer.process('30;12M\x1b[<64;30;12M');
    buffer.destroy();

    expect(received).toEqual(['\x1b[<65;30;12M', '\x1b[<64;30;12M']);
    expect(received.map((s) => parseMouseInput(s)?.kind)).toEqual(['wheel_down', 'wheel_up']);
  });

  it('scrolls TaskInboxOverlayComponent detail on wheel events, clamps at bounds, and swallows non-wheel mouse events', () => {
    const actions: TaskInboxAction[] = [];
    let changeCount = 0;
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'default',
        handoffs: [makeLongHandoff('S-1')],
        busy: false,
      },
      (action) => actions.push(action),
      () => {
        changeCount += 1;
      },
    );
    overlay.setMaxHeightProvider(() => 24);
    overlay.focused = true;

    const initialPlain = stripAnsi(overlay.render(110).join('\n'));
    expect(initialPlain).toContain(t('tui.inbox.composerBottomRight'));
    expect(initialPlain).toContain('▼');

    // Type draft text in composer and scroll with SGR wheel down/up without disturbing draft
    overlay.handleInput('保留草稿');
    expect(overlay.getComposerEditor().getText()).toBe('保留草稿');

    overlay.handleInput('\x1b[<65;50;10M');
    expect(overlay.getDetailScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES);
    overlay.handleInput('\x1b[<65;50;10M');
    expect(overlay.getDetailScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES * 2);

    // X10 wheel up scrolls back by MOUSE_WHEEL_SCROLL_LINES
    overlay.handleInput('\x1b[M`!!');
    expect(overlay.getDetailScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES);

    const scrolledPlain = stripAnsi(overlay.render(110).join('\n'));
    expect(scrolledPlain).toContain(t('tui.inbox.moreAbove', { count: MOUSE_WHEEL_SCROLL_LINES }));

    // Inertial scroll down past bottom stays clamped so the very first wheel-up scrolls immediately
    for (let i = 0; i < 40; i += 1) {
      overlay.handleInput('\x1b[<65;50;10M');
    }
    const maxOffset = overlay.getDetailScrollOffset();
    expect(maxOffset).toBeGreaterThan(0);
    const changesAtBottom = changeCount;
    overlay.handleInput('\x1b[<65;50;10M');
    expect(overlay.getDetailScrollOffset()).toBe(maxOffset);
    expect(changeCount).toBe(changesAtBottom);

    overlay.handleInput('\x1b[<64;50;10M');
    expect(overlay.getDetailScrollOffset()).toBe(Math.max(0, maxOffset - MOUSE_WHEEL_SCROLL_LINES));

    // Works in actions focus mode too
    overlay.handleInput('\x1b[Z'); // Shift+Tab -> actions
    expect(overlay.getFocusArea()).toBe('actions');
    const beforeActionsWheel = overlay.getDetailScrollOffset();
    overlay.handleInput('\x1b[<64;50;10M');
    expect(overlay.getDetailScrollOffset()).toBe(
      Math.max(0, beforeActionsWheel - MOUSE_WHEEL_SCROLL_LINES),
    );

    // Non-wheel mouse events (clicks, releases, horizontal scroll, motion) are swallowed safely
    overlay.handleInput('i'); // return to composer
    expect(overlay.getFocusArea()).toBe('composer');
    const changesBeforeClick = changeCount;
    overlay.handleInput('\x1b[<0;20;8M');
    overlay.handleInput('\x1b[<0;20;8m');
    overlay.handleInput('\x1b[<66;20;8M');
    overlay.handleInput('\x1b[<67;20;8M');
    overlay.handleInput('\x1b[<35;20;8M');
    overlay.handleInput('\x1b[M !!');
    expect(overlay.getComposerEditor().getText()).toBe('保留草稿');
    expect(actions).toEqual([]);
    expect(changeCount).toBe(changesBeforeClick);

    // Empty inbox swallows mouse input safely
    const emptyActions: TaskInboxAction[] = [];
    const emptyOverlay = new TaskInboxOverlayComponent(
      { domainSlug: 'default', handoffs: [], busy: false },
      (action) => emptyActions.push(action),
      () => {},
    );
    emptyOverlay.handleInput('\x1b[<65;10;10M');
    emptyOverlay.handleInput('\x1b[<0;10;10M');
    expect(emptyActions).toEqual([]);
  });

  it('keeps terminal alt-screen & mouse tracking active across overlays, routes wheel to Task Inbox, and cleans up on stop', async () => {
    const tmp = await makeTempDir('orc-s38-');
    const dataDir = path.join(tmp, 'data');
    const workDir = path.join(tmp, 'work');
    await fs.mkdir(workDir, { recursive: true });

    const longReply = [
      '## 完整巡检汇报',
      ...Array.from({ length: 35 }, (_, idx) => `- 检查项 ${idx + 1}：服务节点 node-${idx + 1} 状态正常`),
    ].join('\n');

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '已完成 35 个节点巡检，状态正常',
            conclusion: '全部 35 个节点检查通过，无异常告警。',
            keyOutputs: ['35 个服务节点状态正常'],
            nextSteps: ['确认后可归档或标记完成'],
            artifacts: [],
          }),
        };
      }
      return { text: longReply };
    });
    const app = createOrcApp({ orcHome: dataDir, bridge });
    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      apiKey: 'unit-test-key',
    });
    const term = new SpyTerminal(126, 30);
    const ctrl = new OrcTuiController(app, {
      domainSlug: 'default',
      cwd: workDir,
      terminal: term,
      autoSummaryOnFinish: false,
    });

    try {
      ctrl.tui.start();

      // Main view enters alt-screen and enables mouse tracking so main-pane wheel scrolls independently
      expect(term.writes).toContain(ENTER_ALT_SCREEN_SEQ);
      expect(term.writes).toContain(ENABLE_MOUSE_TRACKING_SEQ);

      // Produce a pending handoff with long content
      const handle = app.workSessionRunner.dispatchTurn({
        domainSlug: 'default',
        title: '长汇报滚轮测试',
        goal: '检查所有节点',
        input: '检查所有节点',
        cwd: workDir,
        preset: 'ship',
      });
      await handle.promise;
      expect(ctrl.getPendingHandoffCount()).toBe(1);

      // Open Task Inbox via Ctrl+N
      term.writes.length = 0;
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);

      const overlay = ctrl.getInboxOverlay()!;
      // Switch to full reply view (35+ lines) so the detail viewport is guaranteed scrollable
      term.sendInput('\x0f');
      expect(overlay.isShowingFullReply()).toBe(true);
      overlay.render(116);

      // Mouse wheel down/up scrolls inbox detail while keeping composer draft intact
      term.sendInput('继续排查');
      term.sendInput('\x1b[<65;40;12M');
      expect(overlay.getDetailScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES);
      term.sendInput('\x1b[<64;40;12M');
      expect(overlay.getDetailScrollOffset()).toBe(0);
      expect(overlay.getComposerEditor().getText()).toBe('继续排查');

      // Close Task Inbox via Esc -> mouse tracking stays active for main-pane scrolling
      term.writes.length = 0;
      term.sendInput('\x1b');
      expect(ctrl.isInboxOverlayOpen()).toBe(false);
      expect(term.writes).not.toContain(DISABLE_MOUSE_TRACKING_SEQ);

      // Mouse events on main view are handled/swallowed without polluting main composer
      term.sendInput('\x1b[<65;40;12M');
      term.sendInput('\x1b[<0;40;12M');
      term.sendInput('\x1b[M !!');
      expect(ctrl.composer.editor.getText()).toBe('');

      // Re-open Task Inbox and switch directly to Board overlay -> swallows mouse events safely
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);

      for (const ch of '$board') {
        term.sendInput(ch);
      }
      term.sendInput('\r');
      expect(ctrl.getInboxOverlay()?.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await new Promise((r) => setTimeout(r, 20));
      expect(ctrl.isInboxOverlayOpen()).toBe(false);

      // Close board, re-open Task Inbox, then stop() -> disables mouse tracking & exits alt-screen
      term.sendInput('\x1b');
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      term.writes.length = 0;
      ctrl.stop();
      expect(term.writes).toContain(DISABLE_MOUSE_TRACKING_SEQ);
      expect(term.writes).toContain(EXIT_ALT_SCREEN_SEQ);
    } finally {
      ctrl.stop();
      app.close();
    }
  });
});

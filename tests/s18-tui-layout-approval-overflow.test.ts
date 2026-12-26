import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  ApprovalCardComponent,
  type ApprovalOutcome,
} from '../src/cli/tui/components/approval-card.js';
import { BoardOverlayComponent, type BoardData } from '../src/cli/tui/components/board-overlay.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import { PlanViewerComponent } from '../src/cli/tui/components/plan-viewer.js';
import { compositeOverlayLine } from '../src/cli/tui/layout-safety.js';
import {
  DEFAULT_WORK_SESSION_POLICY,
  type SessionPlan,
  type WorkSession,
} from '../src/domain/types.js';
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
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 91, rows = 39) {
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

  sendInput(data: string): void {
    this.onInput?.(data);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function getRenderedFrameLines(ctrl: OrcTuiController): string[] {
  const internal = ctrl.tui as unknown as { previousLines: string[] };
  return [...internal.previousLines];
}

function charAtColumn(plainLine: string, targetCol: number): string {
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let col = 0;
  for (const { segment } of seg.segment(plainLine)) {
    if (col === targetCol) return segment;
    col += visibleWidth(segment);
    if (col > targetCol) return '';
  }
  return '';
}

describe('Slice 18: TUI line sanitization, CJK overlay alignment & ApprovalCard height budget', () => {
  it('sanitizes multiline/CRLF/tab/control tool titles and outputs so no single rendered line contains CR/LF/TAB or cursor CSI', () => {
    const feed = new MessageFeedComponent();
    const item = feed.startAssistantMessage('acp:antigravity@gemini-4-neon');
    item.tools.push({
      id: 'tc-multiline',
      name: 'run_command',
      title:
        'LOGDIR=~/projects/tmp/tool-v0.1.95/logs\nmkdir -p "$LOGDIR"\r\n\tupgrade_host() {\n  local h="$1"\x1b[2K\x1b[1A\n}',
      input: {
        CommandLine: 'echo 1\necho 2\t3',
      },
      output: 'line1\r\n\tindented\x1b[2J\x1b[Hline2',
      status: 'running',
      startedAt: Date.now(),
    });
    item.text = '### 任务\r\n\t- 项 1\r\n```sh\r\necho "hi"\t# tab\r\n```';

    for (const expanded of [false, true]) {
      feed.setExpandDetails(expanded);
      const lines = feed.render(91);
      expect(lines.length).toBeGreaterThan(2);
      for (const line of lines) {
        expect(line).not.toMatch(/[\r\n\t]/u);
        expect(line).not.toMatch(/\x1b\[[0-9;?]*[GKHJABCD]/u);
        expect(visibleWidth(line)).toBeLessThanOrEqual(91);
      }
    }
  });

  it('keeps ApprovalCard header, all 3 action options, and borders strictly within overlay maxHeight even for huge single-line JSON inputs', async () => {
    const projectDir = await makeTempDir('orc-tui-approval-overflow-');
    const hugeCommand = Array.from(
      { length: 40 },
      (_, i) =>
        `upgrade_host host-${i} senv_v0.1.95_linux_amd64.tar.gz && echo "done_${i}"`,
    ).join('\n');

    let approvalOutcome: string | undefined;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.onEvent) {
        await req.onEvent({
          type: 'tool.started',
          runId: 'r1',
          sequence: 1,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc-big',
          toolName: 'run_command',
          title: hugeCommand,
          input: {
            CommandLine: hugeCommand,
            NotificationTimeoutSeconds: 60,
            WaitMsBeforeAsync: 10000,
            toolSummary: 'Upgrade senv binary across 4 hosts in parallel',
          },
        });
      }
      if (req.onAskPermission) {
        approvalOutcome = await req.onAskPermission(
          {
            toolCallId: 'tc-big',
            toolName: 'run_command',
            title: hugeCommand,
            input: {
              CommandLine: hugeCommand,
              NotificationTimeoutSeconds: 60,
              WaitMsBeforeAsync: 10000,
              toolSummary: 'Upgrade senv binary across 4 hosts in parallel',
            },
          },
          'execute',
        );
      }
      return { text: 'Completed upgrade.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      for (const rows of [39, 24, 14]) {
        const term = new MemoryTerminal(91, rows);
        const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
        void ctrl.run();

        // Populate CJK chat content behind the overlay to reproduce exact screenshot layout
        const hist = ctrl.feed.startAssistantMessage('acp:antigravity@gemini-4-neon');
        hist.status = 'done';
        hist.text = [
          '### 任务总览',
          '- 任务信息与执行时间 2026-12-20 10:00',
          '- 上游就绪 checksum 为 3e6f',
          '- 4 台目标主机（host-b / host-b2 / host-c / build-host）',
          '### 待确认事项',
          '确认立即并行对 4 台机执行升级动作：',
          '1. 升级 senv 到 v0.1.95',
          '2. 逐机核对版本并验证回写',
          '3. 逐机检查外部状态',
          '请确认：',
        ].join('\n');

        const turnPromise = ctrl.handleSubmit('确认');
        await waitFor(() => ctrl.tui.hasOverlay());
        ctrl.tui.requestRender(true);
        await waitFor(() => getRenderedFrameLines(ctrl).length > 0);

        const frame = getRenderedFrameLines(ctrl);
        const visibleViewport = frame.slice(-rows);
        const plainViewport = visibleViewport.map(stripAnsi);
        const viewportText = plainViewport.join('\n');

        // 1. No raw CR/LF/TAB in any rendered line
        for (const line of frame) {
          expect(line).not.toMatch(/[\r\n\t]/u);
          expect(visibleWidth(line)).toBeLessThanOrEqual(91);
        }

        // 2. Top border, header, ALL 3 action options, and bottom border must be visible on screen
        expect(viewportText).toContain('▲ Approval');
        expect(viewportText).toContain('Allow once');
        expect(viewportText).toContain('Allow kind in session');
        expect(viewportText).toContain('Deny');
        expect(plainViewport.some((l) => l.includes('╭─') && l.includes('▲ Approval'))).toBe(true);
        expect(plainViewport.some((l) => l.includes('╰─') && l.includes('╯'))).toBe(true);

        // 3. Left and right borders of the overlay must align at the EXACT same column on every modal row
        //    (no +1 column jitter when CJK characters cross startCol!)
        const modalTopIdx = plainViewport.findIndex(
          (l) => l.includes('╭─') && l.includes('▲ Approval'),
        );
        expect(modalTopIdx).toBeGreaterThanOrEqual(0);

        const topCornerCol = visibleWidth(
          plainViewport[modalTopIdx]!.slice(0, plainViewport[modalTopIdx]!.indexOf('╭')),
        );
        const topRightCol = visibleWidth(
          plainViewport[modalTopIdx]!.slice(0, plainViewport[modalTopIdx]!.lastIndexOf('╮')),
        );
        const modalBottomIdx = plainViewport.findIndex(
          (l, idx) =>
            idx > modalTopIdx &&
            charAtColumn(l, topCornerCol) === '╰' &&
            charAtColumn(l, topRightCol) === '╯',
        );
        expect(modalBottomIdx).toBeGreaterThan(modalTopIdx);

        for (let r = modalTopIdx + 1; r < modalBottomIdx; r += 1) {
          const rowText = plainViewport[r]!;
          expect(
            charAtColumn(rowText, topCornerCol),
            `left border misaligned on row ${r}: ${rowText}`,
          ).toBe('│');
          expect(
            charAtColumn(rowText, topRightCol),
            `right border misaligned on row ${r}: ${rowText}`,
          ).toBe('│');
        }
        expect(charAtColumn(plainViewport[modalBottomIdx]!, topCornerCol)).toBe('╰');
        expect(charAtColumn(plainViewport[modalBottomIdx]!, topRightCol)).toBe('╯');

        // Approve cleanly with Enter
        term.sendInput('\r');
        await turnPromise;
        expect(approvalOutcome).toBe('allow_once');
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('supports PageDown/PageUp scrolling in ApprovalCard preview while preserving confirm buttons', () => {
    const outcomes: ApprovalOutcome[] = [];
    const linesInput = Array.from({ length: 30 }, (_, i) => `step_${String(i + 1).padStart(2, '0')}: run payload`).join('\n');
    const card = new ApprovalCardComponent(
      {
        toolCallId: 'tc-scroll',
        toolName: 'run_command',
        title: 'Multi-step\ncommand',
        input: linesInput,
      },
      'execute',
      (o) => outcomes.push(o),
      { maxHeight: 16 },
    );

    const page1 = card.render(70);
    expect(page1.length).toBeLessThanOrEqual(16);
    const plain1 = stripAnsi(page1.join('\n'));
    expect(plain1).toContain('step_01');
    expect(plain1).toContain('Allow once');
    expect(plain1).toContain('Deny');

    // Scroll down via PageDown (\x1b[6~)
    card.handleInput('\x1b[6~');
    const page2 = card.render(70);
    expect(page2.length).toBeLessThanOrEqual(16);
    const plain2 = stripAnsi(page2.join('\n'));
    expect(plain2).not.toContain('step_01');
    expect(plain2).toContain('Allow once');
    expect(plain2).toContain('Deny');

    // Scroll back up via PageUp (\x1b[5~)
    card.handleInput('\x1b[5~');
    const pageBack = stripAnsi(card.render(70).join('\n'));
    expect(pageBack).toContain('step_01');

    // Action selection still works cleanly
    card.handleInput('y');
    expect(outcomes).toEqual(['allow_once']);
  });

  it('respects tight maxHeight and narrow width across sibling overlays (Board, FuzzyPicker, PlanViewer)', () => {
    const narrowW = 46;
    const tightH = 14;

    const picker = new FuzzyPickerModal(
      'Select Item',
      Array.from({ length: 20 }, (_, i) => ({
        id: `id-${i}`,
        group: 'GRP',
        label: `Item ${i}\nwith newline`,
        description: `Desc\t${i}`,
        value: `v-${i}`,
      })),
      () => {},
      () => {},
      () => {},
    );
    picker.setMaxHeightProvider(() => tightH);
    const pickerLines = picker.render(narrowW);
    expect(pickerLines.length).toBeLessThanOrEqual(tightH);
    for (const line of pickerLines) {
      expect(line).not.toMatch(/[\r\n\t]/u);
      expect(visibleWidth(line)).toBeLessThanOrEqual(narrowW);
    }
    expect(stripAnsi(pickerLines[pickerLines.length - 1]!)).toContain('╯');

    const now = new Date().toISOString();
    const ws: WorkSession = {
      id: 'wses_1',
      code: 'S-1',
      domainId: 'd1',
      title: 'Test Session',
      goal: 'Goal',
      status: 'waiting',
      policy: DEFAULT_WORK_SESSION_POLICY,
      autoCreated: false,
      transcriptSessionId: 'ses_1',
      activePlanVersion: 1,
      cwd: '/tmp',
      createdAt: now,
      updatedAt: now,
    };
    const plan: SessionPlan = {
      id: 'p1',
      workSessionId: 'wses_1',
      version: 1,
      status: 'draft',
      markdown: Array.from({ length: 40 }, (_, i) => `- Step ${i + 1}`).join('\n'),
      sections: { analysis: 'A', steps: 'S', risks: 'R', acceptance: 'C' },
      createdAt: now,
    };
    const viewer = new PlanViewerComponent(ws, plan, () => {}, () => {});
    viewer.setMaxHeightProvider(() => tightH);
    const viewerLines = viewer.render(narrowW);
    expect(viewerLines.length).toBeLessThanOrEqual(tightH);
    for (const line of viewerLines) {
      expect(line).not.toMatch(/[\r\n\t]/u);
      expect(visibleWidth(line)).toBeLessThanOrEqual(narrowW);
    }
    expect(stripAnsi(viewerLines[viewerLines.length - 1]!)).toContain('╯');

    const boardData: BoardData = {
      domainSlug: 'personal',
      sessions: Array.from({ length: 20 }, (_, i) => ({
        session: { ...ws, id: `wses_${i}`, code: `S-${i + 1}`, title: `Session ${i + 1}` },
        completedTasks: 0,
        totalTasks: 1,
        isActive: i === 0,
      })),
      taskScopes: [],
      workers: [],
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
    };
    const board = new BoardOverlayComponent('sessions', boardData, () => {}, () => {});
    board.setMaxHeightProvider(() => tightH);
    const boardLines = board.render(narrowW);
    expect(boardLines.length).toBeLessThanOrEqual(tightH);
    for (const line of boardLines) {
      expect(line).not.toMatch(/[\r\n\t]/u);
      expect(visibleWidth(line)).toBeLessThanOrEqual(narrowW);
    }
    expect(stripAnsi(boardLines[boardLines.length - 1]!)).toContain('╯');
  });

  it('keeps overlay left/right borders and trailing background columns exact when CJK chars straddle startCol or afterStart', () => {
    const totalWidth = 40;
    const startCol = 11;
    const overlayWidth = 18;
    const overlayLine = `│${' '.repeat(overlayWidth - 2)}│`;

    // '    ### 任务' -> 4 + 4 + 2 + 2 = 12 cols: '务' straddles startCol=11 (cols 10..11)
    // And at col 28..29 (straddling afterStart=29), place another CJK char '界', followed by 'TAIL' at col 30..33
    const baseCjk = '    ### 任务' + 'x'.repeat(16) + '界TAIL';
    expect(visibleWidth('    ### 任务' + 'x'.repeat(16))).toBe(28);

    const composed = compositeOverlayLine(baseCjk, overlayLine, startCol, overlayWidth, totalWidth);
    expect(visibleWidth(composed)).toBe(totalWidth);
    const plain = stripAnsi(composed);

    // Overlay borders stay at exact col 11 and col 28 (startCol + overlayWidth - 1)
    expect(charAtColumn(plain, startCol)).toBe('│');
    expect(charAtColumn(plain, startCol + overlayWidth - 1)).toBe('│');
    // 'TAIL' stays at exact original column 30 (1 space inserted at col 29 where '界' straddled)
    expect(charAtColumn(plain, 29)).toBe(' ');
    expect(charAtColumn(plain, 30)).toBe('T');
    expect(charAtColumn(plain, 31)).toBe('A');
  });
});

import { TUI, type Terminal } from '@mariozechner/pi-tui';
import { describe, expect, it } from 'vitest';
import {
  ComposerDockComponent,
  resolveComposerFrameColors,
  type ComposerStatus,
} from '../src/cli/tui/components/composer-dock.js';

const ANSI_TASK_AMBER = '\x1b[38;2;245;158;11m'; // palette.task (#f59e0b, matches TaskInboxOverlay border)
const ANSI_SAGE_ACCENT = '\x1b[38;2;167;139;250m'; // palette.sage (#a78bfa)
const ANSI_SAGE_BORDER = '\x1b[38;2;76;29;149m'; // palette.sageBorder (#4c1d95)
const ANSI_CHAT_ACCENT = '\x1b[38;2;56;189;248m'; // palette.chat (#38bdf8)
const ANSI_CHAT_BORDER = '\x1b[38;2;30;75;102m'; // palette.chatBorder (#1e4b66)
const ANSI_SUBTASK_EMERALD = '\x1b[38;2;52;211;153m'; // palette.subtask (#34d399)

class HeadlessTerminal implements Terminal {
  columns = 100;
  rows = 30;
  kittyProtocolActive = false;
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
}

function makeStatus(overrides: Partial<ComposerStatus>): ComposerStatus {
  return {
    mode: 'sage',
    hasActiveWorkSession: false,
    domainSlug: 'personal',
    contextLabel: 'Main (sage)',
    agentLabel: 'native',
    reasoningEffort: 'medium',
    permissionMode: 'ask',
    outputMode: 'standard',
    displayCwd: '~/projects',
    sessionTokens: 0,
    contextInjected: true,
    expandDetails: false,
    busy: false,
    ...overrides,
  };
}

function withColorEnv(fn: () => void): void {
  const prevNoColor = process.env['NO_COLOR'];
  const prevTerm = process.env['TERM'];
  delete process.env['NO_COLOR'];
  process.env['TERM'] = 'xterm-256color';
  try {
    fn();
  } finally {
    if (prevNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = prevNoColor;
    if (prevTerm === undefined) delete process.env['TERM'];
    else process.env['TERM'] = prevTerm;
  }
}

describe('S-114 composer Main vs non-Main session frame colors', () => {
  it('keeps Main session composer in cool sage/chat borders', () => {
    withColorEnv(() => {
      const tui = new TUI(new HeadlessTerminal());

      const mainSage = new ComposerDockComponent(
        tui,
        makeStatus({ mode: 'sage', hasActiveWorkSession: false, contextLabel: 'Main (sage)' }),
      );
      const sageRendered = mainSage.render(100);
      expect(sageRendered[0]).toContain(`${ANSI_SAGE_BORDER}╭─`);
      expect(sageRendered[0]).toContain(`${ANSI_SAGE_ACCENT}◆`);
      expect(sageRendered[0]).toContain(`${ANSI_SAGE_ACCENT}Main (sage)`);
      expect(sageRendered[1]).toContain(`${ANSI_SAGE_BORDER}│`);
      expect(sageRendered[1]).toContain(`${ANSI_SAGE_ACCENT}› `);
      expect(sageRendered[sageRendered.length - 1]).toContain(`${ANSI_SAGE_BORDER}╰─`);
      expect(sageRendered[0]).not.toContain(`${ANSI_TASK_AMBER}╭─`);

      const mainChat = new ComposerDockComponent(
        tui,
        makeStatus({ mode: 'chat', hasActiveWorkSession: false, contextLabel: 'Main (orchestrator)' }),
      );
      const chatRendered = mainChat.render(100);
      expect(chatRendered[0]).toContain(`${ANSI_CHAT_BORDER}╭─`);
      expect(chatRendered[0]).toContain(`${ANSI_CHAT_ACCENT}Main (orchestrator)`);
      expect(chatRendered[chatRendered.length - 1]).toContain(`${ANSI_CHAT_BORDER}╰─`);
    });
  });

  it('uses Task Inbox signal amber (#f59e0b) for non-Main WorkSessions regardless of sage or orchestrator style', () => {
    withColorEnv(() => {
      const tui = new TUI(new HeadlessTerminal());

      for (const mode of ['sage', 'task'] as const) {
        const dock = new ComposerDockComponent(
          tui,
          makeStatus({
            mode,
            hasActiveWorkSession: true,
            contextLabel: 'S-114 · active',
          }),
        );
        const rendered = dock.render(100);

        // Top, body, and bottom frame borders match TaskInboxOverlay's signal amber
        expect(rendered[0]).toContain(`${ANSI_TASK_AMBER}╭─`);
        expect(rendered[0]).toContain(`${ANSI_TASK_AMBER}◆`);
        expect(rendered[0]).toContain(`${ANSI_TASK_AMBER}S-114 · active`);
        expect(rendered[1]).toContain(`${ANSI_TASK_AMBER}│`);
        expect(rendered[1]).toContain(`${ANSI_TASK_AMBER}› `);
        expect(rendered[rendered.length - 1]).toContain(`${ANSI_TASK_AMBER}╰─`);

        // Never falls back to Main sage violet border
        expect(rendered[0]).not.toContain(ANSI_SAGE_BORDER);
        expect(rendered[1]).not.toContain(ANSI_SAGE_BORDER);
      }
    });
  });

  it('uses distinct emerald frame when attached to a subtask worker', () => {
    withColorEnv(() => {
      const colors = resolveComposerFrameColors({ mode: 'subtask', hasActiveWorkSession: true });
      expect(colors.border('╭─')).toContain(`${ANSI_SUBTASK_EMERALD}╭─`);
      expect(colors.accent('› ')).toContain(`${ANSI_SUBTASK_EMERALD}› `);
      expect(colors.context('S-114/t1 [attach]')).toContain(`${ANSI_SUBTASK_EMERALD}S-114/t1 [attach]`);
    });
  });
});

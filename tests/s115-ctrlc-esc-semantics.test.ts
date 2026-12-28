import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent, type ApprovalOutcome } from '../src/cli/tui/components/approval-card.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import { setActiveLocale } from '../src/domain/i18n.js';
import { t } from '../src/i18n/index.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setActiveLocale('en-US');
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

  constructor(columns = 120, rows = 36) {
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
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('S-115: Ctrl+C clears input & never cancels turns; Esc cancels/pauses/dismisses', () => {
  it('clears recalled queued message in Main composer on Ctrl+C without cancelling running MainSessionRunner turn; Esc cancels it', async () => {
    const projectDir = await makeTempDir('orc-s115-main-runner-ctrlc-');
    const calls: { input: string; signal: AbortSignal | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      req.signal?.addEventListener('abort', () => gate.reject(new Error('aborted')));
      calls.push({ input: req.input, signal: req.signal, gate });
      return { text: await gate.promise };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      const domain = app.domains.getActive();
      const h1 = app.mainRunner.dispatchTurn({
        domainSlug: domain.slug,
        cwd: projectDir,
        input: 'active main turn',
      });
      await waitFor(() => calls.length === 1);
      app.mainRunner.dispatchTurn({
        domainSlug: domain.slug,
        cwd: projectDir,
        input: 'queued follow up',
      });
      expect(ctrl.getQueuedInputs()).toEqual(['queued follow up']);

      // Up arrow recalls queued message into composer editor
      term.sendInput('\x1b[A');
      expect(ctrl.composer.editor.getText()).toBe('queued follow up');
      expect(app.mainRunner.isRunning(domain.id)).toBe(true);

      // Ctrl+C MUST clear the editor ONLY and MUST NOT cancel the running Main turn!
      term.sendInput('\x03');
      expect(ctrl.composer.editor.getText()).toBe('');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(app.mainRunner.isRunning(domain.id)).toBe(true);
      expect(stripAnsi(ctrl.tui.render(120).join('\n'))).not.toContain('已取消主会话当前轮次');

      // Another single Ctrl+C on empty composer shows exit+Esc hint without cancelling the turn
      term.sendInput('\x03');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(app.mainRunner.isRunning(domain.id)).toBe(true);
      const renderedAfterEmptyCtrlC = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(renderedAfterEmptyCtrlC).toContain(t('tui.app.pressCtrlCAgain'));
      expect(renderedAfterEmptyCtrlC).toContain(t('tui.app.ctrlCRunningCancelHint'));

      // Esc cancels the running Main turn
      term.sendInput('\x1b');
      await h1.promise.catch(() => {});
      await waitFor(() => !app.mainRunner.isRunning(domain.id));
      expect(calls[0]!.signal?.aborted).toBe(true);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('clears composer draft (including whitespace-only) on Ctrl+C during foreground busy turn, guards double Ctrl+C exit, and cancels only on Esc', async () => {
    const projectDir = await makeTempDir('orc-s115-busy-ctrlc-');
    const calls: { input: string; signal: AbortSignal | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      req.signal?.addEventListener('abort', () => gate.reject(new Error('aborted')));
      calls.push({ input: req.input, signal: req.signal, gate });
      return { text: await gate.promise };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      const turn = ctrl.handleSubmit('$orc slow foreground turn');
      await waitFor(() => calls.length === 1 && ctrl.isBusy());

      // Non-empty draft -> Ctrl+C clears draft without aborting turn
      ctrl.composer.editor.setText('draft while busy');
      term.sendInput('\x03');
      expect(ctrl.composer.editor.getText()).toBe('');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(ctrl.isBusy()).toBe(true);

      // Whitespace-only draft -> Ctrl+C clears whitespace instead of triggering exit hint
      ctrl.composer.editor.setText('   ');
      term.sendInput('\x03');
      expect(ctrl.composer.editor.getText()).toBe('');
      expect(calls[0]!.signal?.aborted).toBe(false);

      // Empty composer double Ctrl+C -> hits graceful exit confirmation guard (does NOT silently stop or abort!)
      term.sendInput('\x03');
      term.sendInput('\x03');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(ctrl.isBusy()).toBe(true);
      expect(stripAnsi(ctrl.tui.render(120).join('\n'))).toContain('still running');

      // Esc cancels active foreground turn
      term.sendInput('\x1b');
      await turn;
      expect(calls[0]!.signal?.aborted).toBe(true);
      expect(ctrl.isBusy()).toBe(false);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('clears composer draft on Ctrl+C while focused on running WorkSession without pausing it; Esc pauses it', async () => {
    const projectDir = await makeTempDir('orc-s115-ws-ctrlc-');
    const calls: { input: string; signal: AbortSignal | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      req.signal?.addEventListener('abort', () => gate.reject(new Error('aborted')));
      calls.push({ input: req.input, signal: req.signal, gate });
      return { text: await gate.promise };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      const ws = app.workSessions.createWorkSession({
        domainSlug: app.domains.getActive().slug,
        title: 'WS CtrlC Test',
        goal: 'test work session ctrl+c',
        cwd: projectDir,
      });
      await ctrl.handleSubmit(`$session use ${ws.code}`);
      await ctrl.handleSubmit('start work session turn');
      await waitFor(() => calls.length === 1 && app.workSessionRunner.isRunning(ws.id));

      // Draft in WorkSession composer -> Ctrl+C clears draft only
      ctrl.composer.editor.setText('follow-up draft');
      term.sendInput('\x03');
      expect(ctrl.composer.editor.getText()).toBe('');
      expect(app.workSessionRunner.isRunning(ws.id)).toBe(true);

      // Empty composer Ctrl+C -> hints Esc to pause, does not pause
      term.sendInput('\x03');
      expect(app.workSessionRunner.isRunning(ws.id)).toBe(true);
      expect(stripAnsi(ctrl.tui.render(120).join('\n'))).toContain(t('tui.app.ctrlCRunningPauseHint'));

      // Esc pauses the running WorkSession
      term.sendInput('\x1b');
      await waitFor(() => !app.workSessionRunner.isRunning(ws.id));
      expect(calls[0]!.signal?.aborted).toBe(true);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('TaskInboxOverlay Ctrl+C clears composer text even when autocomplete is open, and never closes modal on empty Ctrl+C', async () => {
    const projectDir = await makeTempDir('orc-s115-inbox-ctrlc-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir });
    try {
      seedProvider(app);
      const domain = app.domains.getActive();
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Inbox CtrlC Session',
        goal: 'verify inbox ctrl+c',
        cwd: projectDir,
      });
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'Need confirmation',
        summaryMarkdown: 'Confirm next step',
        summarySource: 'heuristic',
      });

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      // Open Inbox overlay via Ctrl+N
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inbox = ctrl.getInboxOverlay()!;

      // Type `$se` to open autocomplete popup, then press Ctrl+C -> MUST clear editor & close autocomplete in one shot!
      for (const ch of '$se') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      term.sendInput('\x03');
      expect(inbox.getComposerEditor().getText()).toBe('');
      expect(inbox.getComposerEditor().isShowingAutocomplete()).toBe(false);
      expect(ctrl.isInboxOverlayOpen()).toBe(true);

      // Pressing Ctrl+C again on empty composer MUST NOT close Inbox overlay!
      term.sendInput('\x03');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);

      // Switching to Action Bar and pressing Ctrl+C MUST NOT close Inbox overlay!
      term.sendInput('\x1b[Z'); // Shift+Tab -> actions
      expect(inbox.getFocusArea()).toBe('actions');
      term.sendInput('\x03');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);

      // Esc closes Inbox overlay
      term.sendInput('\x1b');
      expect(ctrl.isInboxOverlayOpen()).toBe(false);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('FuzzyPickerModal Ctrl+C clears search query without closing; Esc cancels/closes', () => {
    let cancelled = 0;
    let changed = 0;
    const picker = new FuzzyPickerModal(
      'Select Model',
      [
        { id: 'gpt-4o', label: 'gpt-4o', value: 'gpt-4o' },
        { id: 'claude-3', label: 'claude-3', value: 'claude-3' },
      ],
      () => {},
      () => {
        cancelled += 1;
      },
      () => {
        changed += 1;
      },
    );

    // Type query `cla` -> filters to claude-3
    for (const ch of 'cla') picker.handleInput(ch);
    expect(stripAnsi(picker.render(80).join('\n'))).toContain('cla');
    expect(stripAnsi(picker.render(80).join('\n'))).not.toContain('gpt-4o');

    // Ctrl+C clears query & restores all items without cancelling
    const changedBefore = changed;
    picker.handleInput('\x03');
    expect(cancelled).toBe(0);
    expect(changed).toBeGreaterThan(changedBefore);
    expect(stripAnsi(picker.render(80).join('\n'))).toContain('gpt-4o');

    // Second Ctrl+C on empty query still does NOT close picker
    picker.handleInput('\x03');
    expect(cancelled).toBe(0);

    // Esc cancels/closes picker
    picker.handleInput('\x1b');
    expect(cancelled).toBe(1);
  });

  it('ApprovalCardComponent ignores Ctrl+C and only denies on Esc/n', () => {
    const outcomes: ApprovalOutcome[] = [];
    const card = new ApprovalCardComponent(
      {
        toolName: 'run_command',
        command: 'echo hi',
        description: 'Run test command',
      },
      'readonly',
      (outcome) => outcomes.push(outcome),
    );

    card.handleInput('\x03');
    expect(outcomes).toEqual([]);

    card.handleInput('\x1b');
    expect(outcomes).toEqual(['deny']);
  });

  it('TaskSidebarComponent search mode clears query on Ctrl+C while staying in search mode', () => {
    const actions: string[] = [];
    const sidebar = new TaskSidebarComponent(
      {
        sessions: [],
        activeSessionCode: undefined,
        focused: true,
        mainSummary: { running: false, queuedCount: 0 },
      },
      (action) => actions.push(action.type),
      () => {},
    );

    sidebar.startSearch('gateway');
    expect(sidebar.isSearchActive()).toBe(true);
    expect(sidebar.getSearchQuery()).toBe('gateway');

    // Ctrl+C with non-empty query clears query while keeping search active
    sidebar.handleInput('\x03');
    expect(sidebar.getSearchQuery()).toBe('');
    expect(sidebar.isSearchActive()).toBe(true);
    expect(actions).toContain('search_state_changed');

    // Ctrl+C with empty query exits search mode cleanly
    sidebar.handleInput('\x03');
    expect(sidebar.isSearchActive()).toBe(false);
  });

  it('MessageFeed liveness and stuck hints reference Esc instead of Ctrl+C in both en and zh locales', () => {
    for (const locale of ['en-US', 'zh-CN'] as const) {
      setActiveLocale(locale);
      const feed = new MessageFeedComponent();
      const item = feed.startAssistantMessage('acp:demo@model');
      item.livenessNote = 'Waiting on tool';

      const waitOut = stripAnsi(feed.render(100).join('\n'));
      expect(waitOut).toContain('Esc');
      expect(waitOut).not.toContain('Ctrl+C');

      item.suspectedStuck = true;
      const stuckOut = stripAnsi(feed.render(100).join('\n'));
      expect(stuckOut).toContain('Esc');
      expect(stuckOut).not.toContain('Ctrl+C');
    }
  });
});

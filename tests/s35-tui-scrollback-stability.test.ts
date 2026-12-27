import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { t } from '../src/i18n/index.js';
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

class SpyTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 130, rows = 30) {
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

  resetWrites(): void {
    this.writes.length = 0;
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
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

function flushRender(ctrl: OrcTuiController): void {
  (ctrl.tui as unknown as { doRender: () => void }).doRender();
}

function populateLongFeed(ctrl: OrcTuiController, pairs = 16): void {
  for (let i = 0; i < pairs; i += 1) {
    ctrl.feed.addUserMessage(`Question ${i}: explain module ${i}`, 'chat');
    const ast = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
    ast.text = `Answer ${i}\nDetail line 2 for ${i}\nDetail line 3 for ${i}`;
    ast.status = 'done';
  }
}

describe('Slice 35: TUI Scrollback Stability (No Spurious fullRender / \\x1b[3J Flicker)', () => {
  it('keeps native scrollback intact across real 120ms spinner ticks while background work sessions run and LaunchDeck is scrolled above viewport', async () => {
    const dir = await makeTempDir('orc-s35-spinner-');
    const bgHold = new Deferred<string>();
    let bgStarted = false;

    const bridge = new FakeBridge(async (_req: ExecuteAgentRequest) => {
      bgStarted = true;
      return { text: await bgHold.promise };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new SpyTerminal(130, 30);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      // While LaunchDeck is still visible on screen (not yet scrolled), refreshUi updates it normally
      expect(ctrl.workspaceLayout.hasScrolledAboveTop()).toBe(false);
      await ctrl.handleSubmit('$main style orchestrator');
      flushRender(ctrl);
      const deckPlain = stripAnsi(ctrl.launchDeck.render(97).join('\n'));
      expect(deckPlain).toContain('MAIN');
      expect(deckPlain).toContain(t('tui.deck.modeOrchestrator').trim());

      // Fill conversation well past terminal height so LaunchDeck sits in scrollback
      populateLongFeed(ctrl, 16);
      await ctrl.handleSubmit('$bg 梳理服务部署方案');
      await waitFor(() => bgStarted);
      flushRender(ctrl);

      expect(ctrl.workspaceLayout.hasScrolledAboveTop()).toBe(true);
      const sidebarBefore = stripAnsi(ctrl.taskSidebar.render(32, 24).join('\n'));
      const initialFrameMatch = sidebarBefore.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
      expect(initialFrameMatch, sidebarBefore).not.toBeNull();

      // Snapshot redraw counters AFTER session has started and rendered once
      term.resetWrites();
      const redrawsBefore = ctrl.tui.fullRedraws;

      // Wait through several real 120ms spinnerTimer ticks and confirm sidebar animates
      await waitFor(() => {
        const cur = stripAnsi(ctrl!.taskSidebar.render(32, 24).join('\n'));
        const m = cur.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
        return Boolean(m && m[1] !== initialFrameMatch![1]);
      }, 1500);
      await new Promise((r) => setTimeout(r, 380));
      flushRender(ctrl);

      // Routine refreshUi while scrolled must also never unfreeze LaunchDeck or wipe scrollback
      ctrl.refreshUi();
      flushRender(ctrl);

      expect(ctrl.tui.fullRedraws - redrawsBefore).toBe(0);
      expect(term.countClearScrollback()).toBe(0);
      // LaunchDeck renders static status badge (no animated spinner frames)
      expect(stripAnsi(ctrl.launchDeck.render(97).join('\n'))).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);

      bgHold.resolve('部署方案已完成');
      await app.workSessionRunner.waitForSessions(['S-1']);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('does not trigger fullRender/\\x1b[3J] when a long streaming reply updates usage, completes, runs a tool above viewport, or streams long expanded thinking', async () => {
    const dir = await makeTempDir('orc-s35-feed-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new SpyTerminal(130, 30);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      populateLongFeed(ctrl, 12);
      const ast = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
      ast.tools.push({
        id: 'tc_long',
        name: 'run_command',
        title: 'pnpm test',
        status: 'running',
        startedAt: Date.now() - 2_000,
      });
      ast.text = Array.from({ length: 38 }, (_, i) => `Streamed body line ${i + 1}`).join('\n');
      flushRender(ctrl);

      // 1. Running tool above viewport: advancing wall-clock time must NOT trigger full redraws
      term.resetWrites();
      let redrawsBefore = ctrl.tui.fullRedraws;
      for (let i = 0; i < 4; i += 1) {
        ast.tools[0]!.startedAt -= 750;
        flushRender(ctrl);
      }
      expect(ctrl.tui.fullRedraws - redrawsBefore).toBe(0);
      expect(term.countClearScrollback()).toBe(0);

      // 2. Token usage updates & completion on a >1-viewport reply mutate only the bottom footer
      term.resetWrites();
      redrawsBefore = ctrl.tui.fullRedraws;
      ast.tokens = 1280;
      flushRender(ctrl);
      ast.tokens = 2450;
      flushRender(ctrl);
      ast.status = 'done';
      ast.durationMs = 6400;
      flushRender(ctrl);

      expect(ctrl.tui.fullRedraws - redrawsBefore).toBe(0);
      expect(term.countClearScrollback()).toBe(0);
      const renderedPlain = stripAnsi(ctrl.feed.render(97).join('\n'));
      expect(renderedPlain).toContain('2.5k tok');
      expect(renderedPlain).toContain('6.4s');

      // 3. Long expanded thinking (>1 viewport) streaming thought deltas must NOT mutate its top header
      ctrl.feed.setExpandDetails(true);
      const thinkAst = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
      thinkAst.thinking = Array.from({ length: 34 }, (_, i) => `Thought step ${i + 1}`).join('\n');
      flushRender(ctrl);

      term.resetWrites();
      redrawsBefore = ctrl.tui.fullRedraws;
      for (let i = 35; i <= 38; i += 1) {
        thinkAst.thinking += `\nThought step ${i}`;
        flushRender(ctrl);
      }
      expect(ctrl.tui.fullRedraws - redrawsBefore).toBe(0);
      expect(term.countClearScrollback()).toBe(0);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('prevents SplitWorkspace shrink from triggering \\x1b[3J] when sidebar is active, absorbs padding on growth, and resets cleanly on $clear/resize', async () => {
    const dir = await makeTempDir('orc-s35-shrink-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new SpyTerminal(130, 30);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      populateLongFeed(ctrl, 16);
      const ast = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
      ast.text = 'Streaming response line 1';
      ast.livenessNote = 'Waiting on tool output (silent 30s)';
      flushRender(ctrl);

      const linesBeforeShrink = (ctrl.tui as unknown as { previousLines: string[] }).previousLines.length;
      expect(linesBeforeShrink).toBe(30);
      expect(ctrl.workspaceLayout.getLastViewportStart()).toBeGreaterThan(0);

      // Shrinking by 1 line (livenessNote cleared) keeps fixed viewport height -> ZERO fullRender/3J
      term.resetWrites();
      const redrawsBefore = ctrl.tui.fullRedraws;
      ast.livenessNote = undefined;
      flushRender(ctrl);

      expect(ctrl.tui.fullRedraws - redrawsBefore).toBe(0);
      expect(term.countClearScrollback()).toBe(0);
      expect((ctrl.tui as unknown as { previousLines: string[] }).previousLines.length).toBe(30);

      // Next appended line also keeps fixed viewport height -> ZERO fullRender/3J
      ast.text += '\nStreaming response line 2';
      flushRender(ctrl);
      expect(ctrl.tui.fullRedraws - redrawsBefore).toBe(0);
      expect(term.countClearScrollback()).toBe(0);
      expect((ctrl.tui as unknown as { previousLines: string[] }).previousLines.length).toBe(30);

      // Explicit $clear resets scroll floor so viewport returns to exact terminal height
      await ctrl.handleSubmit('$clear');
      flushRender(ctrl);
      expect(ctrl.workspaceLayout.hasScrolledAboveTop()).toBe(false);
      expect((ctrl.tui as unknown as { previousLines: string[] }).previousLines.length).toBe(30);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

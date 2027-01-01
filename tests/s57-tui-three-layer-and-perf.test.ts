import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessRunResult } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { ORC_DECISION_MARKER } from '../src/domain/types.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';
import { EN_MESSAGES, ZH_MESSAGES, type MessageKey } from '../src/i18n/index.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];
const originalLocale = getActiveLocale();

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

function makeTempDir(prefix = 'orc-s57-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 132, rows = 36) {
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

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason?: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

class FakeBridge implements AgentExecutionPort {
  readonly calls: ExecuteAgentRequest[] = [];
  constructor(
    private readonly handler: (req: ExecuteAgentRequest) => Promise<ExecuteAgentResponse>,
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    this.calls.push(request);
    return this.handler(request);
  }

  async probeHarness() {
    return { kind: 'native' as const, ok: true, message: 'ok' };
  }

  async discoverLocalAgents() {
    return [];
  }

  async listAcpAgentModels() {
    return undefined;
  }

  async closeSession() {}
  async closeAll() {}
}

function makeOkResponse(text: string): ExecuteAgentResponse {
  const result: HarnessRunResult = {
    text,
    stopReason: 'end_turn',
    usage: { inputTokens: 12, outputTokens: 18, totalTokens: 30, turns: 1 },
  };
  return { result, warnings: [] };
}

function createTestApp(bridge: AgentExecutionPort, cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s57-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge,
    handoffDistillTimeoutMs: 50,
  });
  app.agents.addProvider({
    id: 'openai',
    kind: 'openai-compatible',
    name: 'OpenAI',
    baseUrl: 'https://fake.local/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
    apiKey: 'sk-test-fake',
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
  app.domains.update('default', { defaultCwd: cwd });
  openApps.push(app);
  return app;
}

afterEach(async () => {
  setActiveLocale(originalLocale);
  while (openControllers.length > 0) {
    openControllers.pop()!.stop();
  }
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S57 Slice 3 — 3-Layer TUI, Unified Sidebar, 3-Tab Board, Ctrl+J Offload & Streaming Perf', () => {
  it('initializes single-active Main and persists $main think / style / agent preferences', async () => {
    const cwd = makeTempDir('orc-s57-cwd-');
    const bridge = new FakeBridge(async (req) => makeOkResponse(`reply:${req.input}`));
    const app = createTestApp(bridge, cwd);
    const controller = new OrcTuiController(app, { terminal: new MemoryTerminal() });
    openControllers.push(controller);

    expect(controller.getActiveWorkSession()).toBeUndefined();
    expect(controller.getDefaultSessionStyle()).toBe('sage');
    expect(controller.getMainReasoningEffort()).toBe('low');

    await controller.handleSubmit('$main think high');
    expect(controller.getMainReasoningEffort()).toBe('high');
    expect(app.getEffectiveUiPreferences().mainReasoningEffort).toBe('high');

    await controller.handleSubmit('$main style orchestrator');
    expect(controller.getDefaultSessionStyle()).toBe('orchestrator');
    expect(app.getEffectiveUiPreferences().defaultSessionStyle).toBe('orchestrator');

    await controller.handleSubmit('$main agent native:openai@gpt-4o');
    expect(app.getEffectiveUiPreferences().mainBinding).toMatchObject({
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-4o',
    });

    await controller.handleSubmit('$main agent inherit');
    expect(app.getEffectiveUiPreferences().mainBinding).toBeUndefined();

    // setDefaultSessionStyle switches defaultSessionStyle (no legacy 3-mode split)
    controller.setDefaultSessionStyle('sage');
    expect(controller.getDefaultSessionStyle()).toBe('sage');
    expect(app.getEffectiveUiPreferences().defaultSessionStyle).toBe('sage');
  });

  it('renders unified Sessions sidebar with pinned MAIN row + WorkSessions and supports select_main / select_session', () => {
    const cwd = makeTempDir('orc-s57-sidebar-');
    const bridge = new FakeBridge(async () => makeOkResponse('ok'));
    const app = createTestApp(bridge, cwd);

    const ws1 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Fix login redirect',
      goal: 'Fix login redirect bug',
      cwd,
      style: 'sage',
    });
    const ws2 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Refactor metrics',
      goal: 'Refactor metrics collector',
      cwd,
      style: 'orchestrator',
    });

    const actions: string[] = [];
    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'default',
        main: {
          running: true,
          startedAt: Date.now() - 1200,
          readonlyToolCount: 2,
          maxReadonlySteps: 5,
          isActive: true,
        },
        sessions: [
          { session: ws1, completedTasks: 1, totalTasks: 3, isActive: false },
          { session: ws2, completedTasks: 0, totalTasks: 0, isActive: false },
        ],
        currentPermissionMode: 'auto',
        busy: false,
        spinnerTick: 1,
      },
      (action) => actions.push(action.type),
    );

    const rendered = sidebar.render(42).map(stripAnsi).join('\n');
    expect(rendered).toContain('MAIN');
    expect(rendered).toContain(ws1.code);
    expect(rendered).toContain(ws2.code);
    expect(rendered).toContain('2/5');

    // Focusing index 0 (pinned MAIN) and pressing Enter emits select_main
    sidebar.focused = true;
    sidebar.handleInput('\r');
    expect(actions).toEqual(['select_main']);
  });

  it('renders 3-tab Board (Sessions / Tasks & Workers / Archive) cleanly in EN and ZH', () => {
    const cwd = makeTempDir('orc-s57-board-');
    const bridge = new FakeBridge(async () => makeOkResponse('ok'));
    const app = createTestApp(bridge, cwd);

    const activeWs = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Build payment webhook',
      goal: 'Implement payment webhook handler',
      cwd,
    });
    app.sessionTasks.upsertTask('work_session', activeWs.id, {
      title: 'Verify HMAC signature',
      key: 'T1',
    });
    const archivedWs = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Old cleanup session',
      goal: 'Old cleanup',
      cwd,
    });
    app.workSessions.completeWorkSession(archivedWs.id);
    app.workSessions.archiveWorkSession(archivedWs.id);

    const archivedFresh = app.store.getWorkSessionById(archivedWs.id)!;
    const taskSnap = app.sessionTasks.getTree('work_session', activeWs.id);

    const data = {
      domainSlug: 'default',
      sessions: [{ session: activeWs, completedTasks: 0, totalTasks: 1, isActive: true }],
      archivedSessions: [
        { session: archivedFresh, completedTasks: 0, totalTasks: 0, isActive: false },
      ],
      taskScopes: [
        {
          id: `work_session:${activeWs.id}`,
          sessionCode: activeWs.code,
          label: `${activeWs.code} · ${activeWs.title}`,
          snapshot: taskSnap,
        },
      ],
      workers: [],
      runningSinceByTaskKey: new Map<string, number>(),
      activeToolByTaskKey: new Map<string, string>(),
    };

    for (const locale of ['en-US', 'zh-CN'] as const) {
      setActiveLocale(locale);
      const tabChanges: string[] = [];
      const board = new BoardOverlayComponent(
        'sessions',
        data,
        (action) => {
          if (action.type === 'tab_changed') tabChanges.push(action.tab);
        },
        () => {},
      );

      const sessionsRender = board.render(100).map(stripAnsi).join('\n');
      expect(sessionsRender).toContain(activeWs.code);
      expect(sessionsRender).not.toContain('1.1.');
      expect(sessionsRender).toContain(locale === 'en-US' ? '1.Sessions' : '1.工作会话');

      // Press '2' -> Tasks & Workers tab
      board.handleInput('2');
      expect(tabChanges.at(-1)).toBe('tasks');
      const tasksRender = board.render(100).map(stripAnsi).join('\n');
      expect(tasksRender).toContain('Verify HMAC signature');

      // Press '3' -> Archive tab
      board.handleInput('3');
      expect(tabChanges.at(-1)).toBe('archive');
      const archiveRender = board.render(100).map(stripAnsi).join('\n');
      expect(archiveRender).toContain(archivedFresh.code);
    }
  });

  it('offloads an in-flight $orc Main turn via offloadActiveMainTurnInUi (Ctrl+J) into a background WorkSession', async () => {
    const cwd = makeTempDir('orc-s57-offload-');
    const mainStarted = new Deferred<void>();
    const releaseBg = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return makeOkResponse(
          JSON.stringify({
            action: 'direct',
            requireWorktree: false,
            confidence: 'high',
            rationale: 'keep in main for manual offload test',
          }),
        );
      }
      if (req.input.includes('$orc')) {
        mainStarted.resolve();
        // Wait until aborted by manual offload
        await new Promise<void>((_, reject) => {
          if (req.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return makeOkResponse('unreachable');
      }
      await releaseBg.promise;
      return makeOkResponse('Background WorkSession completed the offloaded request.');
    });

    const app = createTestApp(bridge, cwd);
    const controller = new OrcTuiController(app, { terminal: new MemoryTerminal() });
    openControllers.push(controller);

    // Start a direct Main turn via $orc (non-blocking)
    const submitPromise = controller.handleSubmit('$orc Inspect all modules and summarize design');
    await mainStarted.promise;
    expect(controller.isMainRunning()).toBe(true);

    // Trigger manual offload (same entry point as Ctrl+J)
    const offloaded = await controller.offloadActiveMainTurnInUi();
    expect(offloaded).toBeDefined();
    expect(offloaded!.code).toMatch(/^S-\d+$/u);

    // Main is released back to idle while the offloaded WorkSession runs in background
    await submitPromise;
    await waitFor(() => !controller.isMainRunning());
    expect(controller.getRunningWorkSessionCount()).toBe(1);

    // Let background WorkSession finish and produce a real SessionHandoff
    releaseBg.resolve();
    await waitFor(() => controller.getRunningWorkSessionCount() === 0);
    await waitFor(() => controller.getPendingHandoffCount() >= 1);

    const handoffs = app.handoffs.listPending('default');
    expect(handoffs.some((h) => h.workSessionId === offloaded!.id)).toBe(true);
  });

  it('maintains strict EN/ZH i18n key parity and includes v0.2 3-layer keys', () => {
    const enKeys = Object.keys(EN_MESSAGES).sort();
    const zhKeys = Object.keys(ZH_MESSAGES).sort();
    expect(zhKeys).toEqual(enKeys);

    for (const key of enKeys as MessageKey[]) {
      expect(EN_MESSAGES[key].trim().length, `EN key empty: ${key}`).toBeGreaterThan(0);
      expect(ZH_MESSAGES[key].trim().length, `ZH key empty: ${key}`).toBeGreaterThan(0);
    }

    const requiredV02Keys: readonly MessageKey[] = [
      'tui.board.tabSessions',
      'tui.board.tabTasksWorkers',
      'tui.composer.placeholderMainRunning',
      'tui.status.offloadBg',
      'tui.status.offloadCompact',
      'cmd.desc.main',
      'cmd.desc.orc',
      'cli.cmd.main',
      'cli.cmd.session',
    ];
    for (const k of requiredV02Keys) {
      expect(EN_MESSAGES[k]).toBeDefined();
      expect(ZH_MESSAGES[k]).toBeDefined();
    }
  });

  it('does not trigger O(N) SQLite queries during 100 rapid stream_delta events and spinner ticks', async () => {
    const cwd = makeTempDir('orc-s57-perf-');
    const emitReady = new Deferred<(delta: string) => void>();
    const finishTurn = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      emitReady.resolve((delta: string) => {
        req.onEvent?.({ type: 'text_delta', text: delta });
      });
      await finishTurn.promise;
      return makeOkResponse('streamed-complete');
    });

    const app = createTestApp(bridge, cwd);
    // Seed 5 WorkSessions with messages to simulate a realistic populated DB
    for (let i = 1; i <= 5; i += 1) {
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: `Seeded session ${i}`,
        goal: `Goal ${i}`,
        cwd,
      });
      app.store.appendMessage({
        sessionId: ws.transcriptSessionId,
        role: 'user',
        content: `Hello session ${i}`,
      });
      app.store.appendMessage({
        sessionId: ws.transcriptSessionId,
        role: 'assistant',
        content: `Reply session ${i}`,
      });
    }

    const controller = new OrcTuiController(app, { terminal: new MemoryTerminal() });
    openControllers.push(controller);

    // Start streaming Main turn and wait until stream emitter is active
    const submitPromise = controller.handleSubmit('Stream a long answer');
    const emitDelta = await emitReady.promise;
    // Allow initial turn start refresh to settle
    await new Promise((r) => setTimeout(r, 80));

    // Spy on SQLite listWorkSessions & listMessages strictly during the streaming + spinner window
    const listWorkSessionsSpy = vi.spyOn(app.store, 'listWorkSessions');
    const listMessagesSpy = vi.spyOn(app.store, 'listMessages');
    listWorkSessionsSpy.mockClear();
    listMessagesSpy.mockClear();

    // Emit 100 rapid text_delta events over ~350ms so both 50ms streamRedrawTimer and 120ms spinnerTimer fire multiple times
    for (let i = 0; i < 100; i += 1) {
      emitDelta(`chunk-${i} `);
      if (i % 15 === 0) {
        await new Promise((r) => setTimeout(r, 55));
      }
    }
    // Wait one more spinner interval (140ms) to ensure spinnerTimer ticks execute renderLiveTick()
    await new Promise((r) => setTimeout(r, 140));

    const wsQueries = listWorkSessionsSpy.mock.calls.length;
    const msgQueries = listMessagesSpy.mock.calls.length;

    // Clean up turn
    finishTurn.resolve();
    await submitPromise;
    await waitFor(() => !controller.isMainRunning());

    // Zero-SQLite renderLiveTick guarantees <= 2 queries (ideally 0) across 100 deltas + multiple spinner ticks
    expect(wsQueries, `listWorkSessions called ${wsQueries} times during streaming`).toBeLessThanOrEqual(2);
    expect(msgQueries, `listMessages called ${msgQueries} times during streaming`).toBeLessThanOrEqual(2);
  });

  it('hides raw run_command/read_file names in Main feed & composer status and suppresses attach/back nav notices', async () => {
    const cwd = makeTempDir('orc-s57-main-human-');
    const toolRunning = new Deferred<void>();
    const finishTurn = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      req.onEvent?.({
        type: 'tool.started',
        toolCallId: 'tc_rg',
        toolName: 'run_command',
        title: 'rg -n "sage" src/',
        input: { command: 'rg -n "sage" src/' },
      });
      toolRunning.resolve();
      await finishTurn.promise;
      req.onEvent?.({
        type: 'tool.completed',
        toolCallId: 'tc_rg',
        toolName: 'run_command',
        content: 'matched 3 lines',
        isError: false,
      });
      req.onEvent?.({ type: 'text.delta', text: '已查清用法：直接输入即可。' });
      return makeOkResponse('已查清用法：直接输入即可。');
    });

    const app = createTestApp(bridge, cwd);
    const controller = new OrcTuiController(app, { cwd, terminal: new MemoryTerminal(128, 36) });
    openControllers.push(controller);
    void controller.run();

    const submitPromise = controller.handleSubmit('$orc sage 模式怎么用？');
    await toolRunning.promise;
    await new Promise((r) => setTimeout(r, 80));

    // While running in Main: neither feed nor composer leaks raw `run_command` or `rg -n`
    const liveFeed = stripAnsi(controller.feed.render(120).join('\n'));
    const liveComposer = stripAnsi(controller.composer.render(120).join('\n'));
    expect(liveFeed).toContain('处理中 · 已完成 0/1 步（正在检索工作区）');
    expect(liveFeed).not.toContain('run_command');
    expect(liveFeed).not.toContain('rg -n');
    expect(liveComposer).toContain('正在检索工作区');
    expect(liveComposer).not.toContain('run_command');
    expect(liveComposer).not.toContain('rg -n');

    finishTurn.resolve();
    await submitPromise;
    await waitFor(() => !controller.isMainRunning());

    const doneFeed = stripAnsi(controller.feed.render(120).join('\n'));
    expect(doneFeed).toContain('已完成 1 步操作');
    expect(doneFeed).toContain('已查清用法：直接输入即可。');
    expect(doneFeed).not.toContain('run_command');

    // Attach / back inside a WorkSession also emit no navigation notices
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Nav Silence Check',
      goal: 'Verify attach/back silence',
      cwd,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Check task',
    });
    await controller.handleSubmit(`$session use ${ws.code}`);
    expect(stripAnsi(controller.feed.render(120).join('\n'))).not.toContain('Entered session');
    await controller.handleSubmit('$attach T1');
    expect(stripAnsi(controller.feed.render(120).join('\n'))).not.toContain('Attached to');
    await controller.handleSubmit('$back');
    expect(stripAnsi(controller.feed.render(120).join('\n'))).not.toContain(
      'Returned to work session',
    );
    await controller.handleSubmit('$back');
    expect(stripAnsi(controller.feed.render(120).join('\n'))).not.toContain(
      'Returned to Main session',
    );
  });
});

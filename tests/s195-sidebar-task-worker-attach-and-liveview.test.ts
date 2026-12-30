import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, HarnessRunResult } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { computeSplitWidths } from '../src/cli/tui/components/split-workspace.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];
const originalLocale = getActiveLocale();

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

function makeTempDir(prefix = 'orc-s195-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 140, rows = 34) {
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
  write(): void {}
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
  constructor(
    private readonly handler: (req: ExecuteAgentRequest) => Promise<ExecuteAgentResponse>,
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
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
    runId: 'run_ok',
    text,
    stopReason: 'completed',
    messages: [],
    usage: { inputTokens: 10, outputTokens: 12, totalTokens: 22, turns: 1 },
  };
  return { result, warnings: [] };
}

function makeEventBase(seq: number) {
  return {
    runId: 'run_s195',
    sequence: seq,
    timestamp: new Date().toISOString(),
  };
}

function createTestApp(bridge: AgentExecutionPort, cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s195-home-');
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

function flushRender(ctrl: OrcTuiController): void {
  (ctrl.tui as unknown as { doRender: () => void }).doRender();
}

function feedText(ctrl: OrcTuiController, width = 120): string {
  return ctrl.feed
    .render(width)
    .map((line) => stripAnsi(line).trimEnd())
    .join('\n');
}

function sendSgrLeftClick(term: MemoryTerminal, col: number, row: number): void {
  term.sendInput(`\x1b[<0;${col};${row}M`);
  term.sendInput(`\x1b[<0;${col};${row}m`);
}

function navigateSidebarToTask(
  ctrl: OrcTuiController,
  term: MemoryTerminal,
  taskId: string,
): void {
  if (!ctrl.isTaskSidebarFocused()) {
    term.sendInput('\x12'); // Ctrl+R focuses Sessions Sidebar
  }
  ctrl.taskSidebar.handleInput('u');
  for (let i = 0; i < 40; i += 1) {
    if (ctrl.taskSidebar.getSelectedTask()?.id === taskId) return;
    ctrl.taskSidebar.handleInput('j');
  }
  throw new Error(`Could not navigate sidebar to task ${taskId}`);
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

describe('S-195 — Sidebar task Enter/double-click attaches worker session & running task liveView', () => {
  it('maintains a stable-stream TaskLiveView indexed by taskId across HarnessEvents and cleans up on completion, failure, and cancellation', async () => {
    const cwd = makeTempDir('orc-s195-live-svc-');
    const started = new Deferred<void>();
    const release = new Deferred<void>();
    const failRelease = new Deferred<void>();
    const failStarted = new Deferred<void>();
    const cancelStarted = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Task Alpha Live')) {
        let seq = 1;
        await req.onEvent?.({ ...makeEventBase(seq++), type: 'thought.delta', text: 'Plan: ' });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'thought.delta',
          text: 'inspect files',
        });
        await req.onEvent?.({ ...makeEventBase(seq++), type: 'text.delta', text: 'Part 1 ' });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'tool.started',
          toolCallId: 'tc_1',
          toolName: 'read_file',
          title: 'src/app.ts',
          input: { path: 'src/app.ts' },
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'tool.updated',
          toolCallId: 'tc_1',
          toolName: 'read_file',
          output: 'partial-out',
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'tool.completed',
          toolCallId: 'tc_1',
          toolName: 'read_file',
          content: 'file-contents',
          isError: false,
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'tool.started',
          toolCallId: 'tc_2',
          toolName: 'run_command',
          title: 'cat /tmp/restricted.txt',
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'permission.requested',
          request: {
            requestId: 'tc_2',
            toolName: 'run_command',
            title: 'cat /tmp/restricted.txt',
          },
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'permission.resolved',
          requestId: 'tc_2',
          decision: { outcome: 'deny', reason: 'blocked by policy' },
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'plan.updated',
          entries: [{ content: 'Verify liveView', status: 'in_progress' }],
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'usage.updated',
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            totalTokens: 150,
            contextTokens: 150,
            contextWindow: 128_000,
          },
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'warning',
          message: 'synthetic worker warning',
        } as unknown as HarnessEvent);

        started.resolve();
        await release.promise;

        await req.onEvent?.({ ...makeEventBase(seq++), type: 'text.delta', text: 'Part 2' });
        return makeOkResponse('Part 1 Part 2\n## Summary\nLive task done\n## Artifacts\n- a.ts');
      }

      if (req.input.includes('Task Beta Fail')) {
        await req.onEvent?.({ ...makeEventBase(1), type: 'text.delta', text: 'Before boom' });
        failStarted.resolve();
        await failRelease.promise;
        throw new Error('simulated worker crash');
      }

      if (req.input.includes('Task Gamma Cancel')) {
        await req.onEvent?.({ ...makeEventBase(1), type: 'text.delta', text: 'Working...' });
        cancelStarted.resolve();
        return await new Promise<ExecuteAgentResponse>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        });
      }

      return makeOkResponse('## Summary\nok\n## Artifacts\n- none');
    });

    const app = createTestApp(bridge, cwd);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'LiveView service session',
      goal: 'Verify liveView lifecycle',
      cwd,
    });
    const t1 = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T1',
      title: 'Task Alpha Live',
      objective: 'Task Alpha Live',
      roleId: 'explorer',
    });
    const t2 = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T2',
      title: 'Task Beta Fail',
      objective: 'Task Beta Fail',
    });
    const t3 = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T3',
      title: 'Task Gamma Cancel',
      objective: 'Task Gamma Cancel',
    });

    // Before running -> no liveView
    expect(app.sessionTasks.getTaskLiveView(t1.id)).toBeUndefined();

    // 1) Normal completion path
    const run1 = app.sessionTasks.runTask(ws.code, t1.id, { permissionMode: 'auto' });
    await started.promise;

    const live1 = app.sessionTasks.getTaskLiveView(t1.id);
    const live1Again = app.sessionTasks.getTaskLiveView(t1.id);
    expect(live1).toBeDefined();
    expect(live1Again).toBeDefined();
    expect(live1Again!.stream).toBe(live1!.stream); // stable stream reference!
    expect(live1!.taskId).toBe(t1.id);
    expect(live1!.taskKey).toBe('T1');
    expect(live1!.workSessionId).toBe(ws.id);
    expect(live1!.workerSessionId).toBeTruthy();
    expect(live1!.userInput).toContain('Task Alpha Live');
    expect(live1!.waitingApproval).toBe(false);
    expect(live1!.stream.status).toBe('streaming');
    expect(live1!.stream.thinking).toBe('Plan: inspect files');
    expect(live1!.stream.text).toBe('Part 1 ');
    expect(live1!.stream.tools).toHaveLength(2);
    expect(live1!.stream.tools[0]?.status).toBe('ok');
    expect(live1!.stream.tools[0]?.output).toContain('file-contents');
    expect(live1!.stream.tools[1]?.status).toBe('error');
    expect(live1!.stream.tools[1]?.deniedReason).toBe('blocked by policy');
    expect(live1!.stream.planEntries).toEqual([{ content: 'Verify liveView', status: 'in_progress' }]);
    expect(live1!.stream.tokens).toBe(150);
    expect(live1!.stream.contextTokens).toBe(150);
    expect(live1!.stream.contextWindow).toBe(128_000);
    expect(live1!.stream.warnings).toContain('synthetic worker warning');

    release.resolve();
    await run1;

    expect(app.sessionTasks.getTaskLiveView(t1.id)).toBeUndefined();
    expect(live1!.stream.status).toBe('done');
    expect(live1!.stream.text).toBe('Part 1 Part 2');
    expect(live1!.stream.durationMs).toBeGreaterThanOrEqual(0);

    // 2) Failure path cleans up liveView and marks stream error
    const run2 = app.sessionTasks.runTask(ws.code, t2.id, { permissionMode: 'auto' });
    await failStarted.promise;
    const live2 = app.sessionTasks.getTaskLiveView(t2.id);
    expect(live2).toBeDefined();
    expect(live2!.stream.text).toBe('Before boom');
    failRelease.resolve();
    await expect(run2).rejects.toThrow('simulated worker crash');
    expect(app.sessionTasks.getTaskLiveView(t2.id)).toBeUndefined();
    expect(live2!.stream.status).toBe('error');
    expect(live2!.stream.errorMessage).toContain('simulated worker crash');

    // 3) Cancellation path cleans up liveView and marks stream cancelled
    const ac = new AbortController();
    const run3 = app.sessionTasks.runTask(ws.code, t3.id, {
      permissionMode: 'auto',
      signal: ac.signal,
    });
    await cancelStarted.promise;
    const live3 = app.sessionTasks.getTaskLiveView(t3.id);
    expect(live3).toBeDefined();
    ac.abort();
    await expect(run3).rejects.toThrow();
    expect(app.sessionTasks.getTaskLiveView(t3.id)).toBeUndefined();
    expect(live3!.stream.status).toBe('cancelled');
  });

  it('opens completed task worker session on sidebar Enter and double-click across WorkSessions and exits cleanly with $back', async () => {
    const cwd = makeTempDir('orc-s195-completed-');
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Implement T1')) {
        return makeOkResponse('WORKER_T1_REPLY\n## Summary\nT1 done\n## Artifacts\n- t1.ts');
      }
      if (req.input.includes('Implement T2')) {
        return makeOkResponse('WORKER_T2_REPLY\n## Summary\nT2 done\n## Artifacts\n- t2.ts');
      }
      return makeOkResponse('ok');
    });

    const app = createTestApp(bridge, cwd);
    const s1 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Session One',
      goal: 'Goal One',
      cwd,
    });
    const s2 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Session Two',
      goal: 'Goal Two',
      cwd,
    });

    app.store.appendMessage({
      sessionId: s1.transcriptSessionId,
      role: 'assistant',
      content: 'PARENT_S1_TRANSCRIPT',
    });
    app.store.appendMessage({
      sessionId: s2.transcriptSessionId,
      role: 'assistant',
      content: 'PARENT_S2_TRANSCRIPT',
    });

    const t1 = app.sessionTasks.addExecutableTask(s1.code, {
      key: 'T1',
      title: 'Alpha task',
      objective: 'Implement T1',
    });
    const t2 = app.sessionTasks.addExecutableTask(s2.code, {
      key: 'T2',
      title: 'Beta task',
      objective: 'Implement T2',
    });

    await app.sessionTasks.runTask(s1.code, t1.id, { permissionMode: 'auto' });
    await app.sessionTasks.runTask(s2.code, t2.id, { permissionMode: 'auto' });

    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    // Starting on MAIN -> press Enter on S-2's completed task T2 -> switches to S-2 and enters T2 worker session
    navigateSidebarToTask(ctrl, term, t2.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);

    expect(ctrl.getActiveWorkSession()?.id).toBe(s2.id);
    expect(ctrl.getAttachedTask()?.id).toBe(t2.id);
    expect(ctrl.taskSidebar.focused).toBe(false);
    const t2Feed = feedText(ctrl);
    expect(t2Feed).toContain('WORKER_T2_REPLY');
    expect(t2Feed).not.toContain('PARENT_S2_TRANSCRIPT');
    expect(t2Feed).not.toContain('PARENT_S1_TRANSCRIPT');

    // $back exits task worker back to parent WorkSession S-2
    await ctrl.handleSubmit('$back');
    flushRender(ctrl);
    expect(ctrl.getActiveWorkSession()?.id).toBe(s2.id);
    expect(ctrl.getAttachedTask()).toBeUndefined();
    expect(feedText(ctrl)).toContain('PARENT_S2_TRANSCRIPT');

    // Double-click on S-1's task T1 in sidebar (cross-WorkSession from S-2 -> S-1/T1)
    const geom = computeSplitWidths(140, true);
    const sidebarCol = geom.mainWidth + geom.gapWidth + 4;
    const frame = ctrl.tui.render(140).map(stripAnsi);
    const t1RowIdx = frame.findIndex((line) => line.slice(geom.mainWidth).includes('Alpha task'));
    expect(t1RowIdx).toBeGreaterThan(3);
    const t1ScreenRow = t1RowIdx + 1;

    sendSgrLeftClick(term, sidebarCol, t1ScreenRow);
    flushRender(ctrl);
    sendSgrLeftClick(term, sidebarCol, t1ScreenRow);
    flushRender(ctrl);

    expect(ctrl.getActiveWorkSession()?.id).toBe(s1.id);
    expect(ctrl.getAttachedTask()?.id).toBe(t1.id);
    expect(ctrl.taskSidebar.focused).toBe(false);
    const t1Feed = feedText(ctrl);
    expect(t1Feed).toContain('WORKER_T1_REPLY');
    expect(t1Feed).not.toContain('PARENT_S1_TRANSCRIPT');

    // $back -> S-1, second $back -> Main
    await ctrl.handleSubmit('$back');
    expect(ctrl.getActiveWorkSession()?.id).toBe(s1.id);
    expect(ctrl.getAttachedTask()).toBeUndefined();
    await ctrl.handleSubmit('$back');
    expect(ctrl.getActiveWorkSession()).toBeUndefined();
  });

  it('falls back to showTaskDetailInUi for container and never-run tasks, and prevents unbound $attach from leaking parent WorkSession history', async () => {
    const cwd = makeTempDir('orc-s195-fallback-');
    const app = createTestApp(new FakeBridge(async () => makeOkResponse('ok')), cwd);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Fallback session',
      goal: 'Check container & unrun fallback',
      cwd,
    });
    app.store.appendMessage({
      sessionId: ws.transcriptSessionId,
      role: 'assistant',
      content: 'SECRET_PARENT_SESSION_HISTORY',
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      {
        title: 'Phase Container',
        status: 'pending',
        children: [
          {
            key: 'U1',
            title: 'Unrun leaf task',
            status: 'pending',
            objective: 'Do unrun work',
          },
        ],
      },
    ]);

    const tree = app.sessionTasks.getTree('work_session', ws.id);
    const containerNode = tree.roots[0]!;
    const unrunLeaf = containerNode.children[0]!;
    expect(containerNode.isContainer).toBe(true);
    expect(unrunLeaf.workerSessionId).toBeUndefined();

    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    // Enter on container node -> stays on MAIN, shows detail notice with container fallback hint
    navigateSidebarToTask(ctrl, term, containerNode.id);
    ctrl.taskSidebar.handleInput('\r');
    expect(ctrl.getActiveWorkSession()).toBeUndefined();
    expect(ctrl.getAttachedTask()).toBeUndefined();
    const containerNotice = ctrl.feed
      .getItems()
      .find((i) => i.kind === 'notice' && i.dedupKey === `task-detail:${containerNode.id}`);
    expect(containerNotice).toBeDefined();
    expect(containerNotice?.kind === 'notice' ? containerNotice.body : '').toContain('Container task node');

    // Enter on never-run leaf task U1 -> stays on MAIN, shows detail notice with unrun fallback hint
    navigateSidebarToTask(ctrl, term, unrunLeaf.id);
    ctrl.taskSidebar.handleInput('\r');
    expect(ctrl.getActiveWorkSession()).toBeUndefined();
    expect(ctrl.getAttachedTask()).toBeUndefined();
    const unrunNotice = ctrl.feed
      .getItems()
      .find((i) => i.kind === 'notice' && i.dedupKey === `task-detail:${unrunLeaf.id}`);
    expect(unrunNotice).toBeDefined();
    expect(unrunNotice?.kind === 'notice' ? unrunNotice.body : '').toContain('has not run yet');

    // Switch into ws -> sees parent history, then $attach U1 (unbound) -> must NOT render parent history
    await ctrl.handleSubmit(`$session use ${ws.code}`);
    expect(feedText(ctrl)).toContain('SECRET_PARENT_SESSION_HISTORY');

    await ctrl.handleSubmit('$attach U1');
    expect(ctrl.getAttachedTask()?.id).toBe(unrunLeaf.id);
    expect(feedText(ctrl)).not.toContain('SECRET_PARENT_SESSION_HISTORY');

    // $back restores parent WorkSession history
    await ctrl.handleSubmit('$back');
    expect(ctrl.getAttachedTask()).toBeUndefined();
    expect(feedText(ctrl)).toContain('SECRET_PARENT_SESSION_HISTORY');
  });

  it('mounts running task liveView on sidebar Enter, streams live updates without duplication across switches, and reloads persisted history on completion', async () => {
    const cwd = makeTempDir('orc-s195-live-tui-');
    const chunk1Emitted = new Deferred<void>();
    const emitChunk2 = new Deferred<void>();
    const chunk2Emitted = new Deferred<void>();
    const finishTask = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Streaming worker task')) {
        let seq = 1;
        await req.onEvent?.({ ...makeEventBase(seq++), type: 'text.delta', text: 'LIVE_CHUNK_1 ' });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'tool.started',
          toolCallId: 'tc_live',
          toolName: 'read_file',
          title: 'src/cli/tui/app.ts',
        });
        chunk1Emitted.resolve();

        await emitChunk2.promise;
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'tool.completed',
          toolCallId: 'tc_live',
          toolName: 'read_file',
          content: 'read ok',
          isError: false,
        });
        await req.onEvent?.({ ...makeEventBase(seq++), type: 'text.delta', text: 'LIVE_CHUNK_2' });
        chunk2Emitted.resolve();

        await finishTask.promise;
        return makeOkResponse(
          'LIVE_CHUNK_1 LIVE_CHUNK_2\n## Summary\nCompleted streaming worker\n## Artifacts\n- src/cli/tui/app.ts',
        );
      }
      return makeOkResponse('ok');
    });

    const app = createTestApp(bridge, cwd);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Live streaming session',
      goal: 'Stream worker into TUI',
      cwd,
    });
    app.store.appendMessage({
      sessionId: ws.transcriptSessionId,
      role: 'assistant',
      content: 'PARENT_SESSION_ONLY_MSG',
    });
    const runningTask = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'R1',
      title: 'Streaming worker task',
      objective: 'Streaming worker task',
    });

    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    // Start R1 in background (non-blocking)
    const runPromise = app.sessionTasks.runTask(ws.code, runningTask.id, { permissionMode: 'auto' });
    await chunk1Emitted.promise;

    const liveView = app.sessionTasks.getTaskLiveView(runningTask.id);
    expect(liveView).toBeDefined();

    // Enter running task R1 directly from sidebar (cross-session from MAIN)
    navigateSidebarToTask(ctrl, term, runningTask.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);

    expect(ctrl.getActiveWorkSession()?.id).toBe(ws.id);
    expect(ctrl.getAttachedTask()?.id).toBe(runningTask.id);
    expect(ctrl.feed.hasAttachedLiveStream(liveView!.stream)).toBe(true);
    expect(ctrl.feed.getItems().filter((i) => i.kind === 'user')).toHaveLength(1);
    expect(ctrl.feed.getItems().filter((i) => i.kind === 'assistant')).toHaveLength(1);

    const renderedInitial = feedText(ctrl);
    expect(renderedInitial).toContain('LIVE_CHUNK_1');
    expect(renderedInitial).toContain('read_file');
    expect(renderedInitial).not.toContain('PARENT_SESSION_ONLY_MSG');

    // Stream chunk 2 while viewing R1 -> feed updates live via sessionTasks subscription
    emitChunk2.resolve();
    await chunk2Emitted.promise;
    await waitFor(() => feedText(ctrl).includes('LIVE_CHUNK_2'));
    expect(feedText(ctrl)).toContain('LIVE_CHUNK_1 LIVE_CHUNK_2');

    // Switch back to ws via $back and re-enter R1 while STILL running -> no duplicate user/assistant items
    await ctrl.handleSubmit('$back');
    expect(ctrl.getAttachedTask()).toBeUndefined();
    expect(feedText(ctrl)).toContain('PARENT_SESSION_ONLY_MSG');

    navigateSidebarToTask(ctrl, term, runningTask.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.getAttachedTask()?.id).toBe(runningTask.id);
    expect(ctrl.feed.hasAttachedLiveStream(liveView!.stream)).toBe(true);
    expect(ctrl.feed.getItems().filter((i) => i.kind === 'user')).toHaveLength(1);
    expect(ctrl.feed.getItems().filter((i) => i.kind === 'assistant')).toHaveLength(1);

    // Finish R1 -> liveView cleans up and TUI reloads persisted history without stale liveSource or duplicates
    finishTask.resolve();
    await runPromise;

    await waitFor(() => {
      const items = ctrl.feed.getItems();
      const assistants = items.filter((i) => i.kind === 'assistant');
      return (
        assistants.length === 1 &&
        assistants[0]!.liveSource === undefined &&
        assistants[0]!.status === 'done'
      );
    });

    expect(app.sessionTasks.getTaskLiveView(runningTask.id)).toBeUndefined();
    const finalUsers = ctrl.feed.getItems().filter((i) => i.kind === 'user');
    const finalAssistants = ctrl.feed.getItems().filter((i) => i.kind === 'assistant');
    expect(finalUsers).toHaveLength(1);
    expect(finalAssistants).toHaveLength(1);
    expect(finalAssistants[0]!.liveSource).toBeUndefined();
    const finalText = feedText(ctrl);
    expect(finalText).toContain('Completed streaming worker');
    expect(finalText).not.toContain('PARENT_SESSION_ONLY_MSG');
  });

  it('reloads persisted history and surfaces terminal error notice when an attached running task fails', async () => {
    const cwd = makeTempDir('orc-s195-live-fail-');
    const started = new Deferred<void>();
    const failNow = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Failing worker task')) {
        await req.onEvent?.({ ...makeEventBase(1), type: 'text.delta', text: 'Partial before fail' });
        started.resolve();
        await failNow.promise;
        throw new Error('fatal worker error 500');
      }
      return makeOkResponse('ok');
    });

    const app = createTestApp(bridge, cwd);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Live fail session',
      goal: 'Verify fail reload',
      cwd,
    });
    const task = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'F1',
      title: 'Failing worker task',
      objective: 'Failing worker task',
    });

    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    const runPromise = app.sessionTasks.runTask(ws.code, task.id, { permissionMode: 'auto' });
    await started.promise;

    navigateSidebarToTask(ctrl, term, task.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.getAttachedTask()?.id).toBe(task.id);
    expect(feedText(ctrl)).toContain('Partial before fail');

    failNow.resolve();
    await expect(runPromise).rejects.toThrow('fatal worker error 500');

    await waitFor(() =>
      ctrl.feed
        .getItems()
        .some((i) => i.kind === 'notice' && i.dedupKey === `task-terminal:${task.id}`),
    );
    expect(app.sessionTasks.getTaskLiveView(task.id)).toBeUndefined();
    expect(
      ctrl.feed.getItems().some((i) => i.kind === 'assistant' && Boolean(i.liveSource)),
    ).toBe(false);
    expect(feedText(ctrl)).toContain('fatal worker error 500');
  });

  it('P1-1: rejects concurrent handleSubmit, $done, and chatWithTaskWorker while attached task is running', async () => {
    const cwd = makeTempDir('orc-s195-p1-concurrent-');
    const started = new Deferred<void>();
    const release = new Deferred<void>();
    let bridgeCalls = 0;

    const bridge = new FakeBridge(async (req) => {
      bridgeCalls += 1;
      if (req.input.includes('Concurrent guard task')) {
        await req.onEvent?.({ ...makeEventBase(1), type: 'text.delta', text: 'RUNNING_WORK' });
        started.resolve();
        await release.promise;
        return makeOkResponse('RUNNING_WORK\n## Summary\nGuard task done\n## Artifacts\n- guard.ts');
      }
      return makeOkResponse('FOLLOWUP_DIRECT_REPLY');
    });

    const app = createTestApp(bridge, cwd);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Concurrent guard session',
      goal: 'Guard concurrent worker chat',
      cwd,
    });
    const task = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'G1',
      title: 'Concurrent guard task',
      objective: 'Concurrent guard task',
    });

    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    const runPromise = app.sessionTasks.runTask(ws.code, task.id, { permissionMode: 'auto' });
    await started.promise;

    navigateSidebarToTask(ctrl, term, task.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.getAttachedTask()?.id).toBe(task.id);
    expect(bridgeCalls).toBe(1);

    // 1) handleSubmit plain message while running -> blocked with warning, no concurrent bridge call
    await ctrl.handleSubmit('please do something else concurrently');
    expect(bridgeCalls).toBe(1);
    const warnNotice = ctrl.feed
      .getItems()
      .find((i) => i.kind === 'notice' && i.dedupKey === `hint:attached-task-running:${task.id}`);
    expect(warnNotice).toBeDefined();
    expect(warnNotice?.kind === 'notice' ? warnNotice.title : '').toContain('currently running');

    // 2) $done while running -> blocked with warning, task remains in_progress and attached
    await ctrl.handleSubmit('$done early finish');
    expect(app.store.getSessionTaskById(task.id)?.status).toBe('in_progress');
    expect(ctrl.getAttachedTask()?.id).toBe(task.id);
    const doneWarn = ctrl.feed
      .getItems()
      .find((i) => i.kind === 'notice' && i.dedupKey === `hint:attached-task-running:${task.id}`);
    expect(doneWarn?.kind === 'notice' ? doneWarn.title : '').toContain('$done');

    // 3) Direct SessionTaskService.chatWithTaskWorker conflict guard
    await expect(
      app.sessionTasks.chatWithTaskWorker(ws.code, task.id, 'direct concurrent message'),
    ).rejects.toThrow(/currently running|currently busy/iu);
    expect(bridgeCalls).toBe(1);

    // 4) $back still works while watching a running task
    await ctrl.handleSubmit('$back');
    expect(ctrl.getAttachedTask()).toBeUndefined();
    expect(ctrl.getActiveWorkSession()?.id).toBe(ws.id);

    // Finish background run, re-attach, and confirm direct chat now succeeds cleanly
    release.resolve();
    await runPromise;

    navigateSidebarToTask(ctrl, term, task.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    await ctrl.handleSubmit('follow-up after completion');
    expect(bridgeCalls).toBe(2);
    expect(feedText(ctrl)).toContain('FOLLOWUP_DIRECT_REPLY');
  });

  it('P1-2: prevents liveSource bleed across sibling tasks sharing a sticky workerSessionId and refreshes on completion', async () => {
    const cwd = makeTempDir('orc-s195-p1-sticky-');
    const s2Started = new Deferred<void>();
    const s2Release = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Sticky sibling one')) {
        return makeOkResponse('S1_DONE_REPLY\n## Summary\nS1 finished\n## Artifacts\n- s1.ts');
      }
      if (req.input.includes('Sticky sibling two')) {
        await req.onEvent?.({
          ...makeEventBase(1),
          type: 'text.delta',
          text: 'S2_LIVE_ONLY_DELTA',
        });
        s2Started.resolve();
        await s2Release.promise;
        return makeOkResponse(
          'S2_FINAL_PERSISTED_REPLY\n## Summary\nS2 finished\n## Artifacts\n- s2.ts',
        );
      }
      return makeOkResponse('ok');
    });

    const app = createTestApp(bridge, cwd);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Sticky sibling session',
      goal: 'Share workerSessionId between S1 and S2',
      cwd,
    });
    const s1 = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'S1',
      title: 'Sticky sibling one',
      objective: 'Sticky sibling one',
      roleId: 'fixer',
    });
    const s2 = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'S2',
      title: 'Sticky sibling two',
      objective: 'Sticky sibling two',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'S1',
    });

    const s1Result = await app.sessionTasks.runTask(ws.code, s1.id, {
      permissionMode: 'auto',
      stickyWorker: true,
      retainWorkerSession: true,
    });
    const sharedWorkerSid = s1Result.task.workerSessionId!;
    expect(sharedWorkerSid).toBeTruthy();

    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    const s2Promise = app.sessionTasks.runTask(ws.code, s2.id, {
      permissionMode: 'auto',
      stickyWorker: true,
    });
    await s2Started.promise;

    const s2Live = app.sessionTasks.getTaskLiveView(s2.id);
    expect(s2Live).toBeDefined();
    expect(s2Live!.workerSessionId).toBe(sharedWorkerSid);

    // 1) Enter running S2 -> mounts S2 liveView
    navigateSidebarToTask(ctrl, term, s2.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.getAttachedTask()?.id).toBe(s2.id);
    expect(ctrl.feed.hasAttachedLiveStream(s2Live!.stream)).toBe(true);
    expect(feedText(ctrl)).toContain('S2_LIVE_ONLY_DELTA');

    // 2) Direct switch from running S2 to sibling S1 (same workerSessionId) -> must NOT keep S2 liveSource
    navigateSidebarToTask(ctrl, term, s1.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.getAttachedTask()?.id).toBe(s1.id);
    expect(
      ctrl.feed.getItems().some((i) => i.kind === 'assistant' && Boolean(i.liveSource)),
    ).toBe(false);
    expect(feedText(ctrl)).toContain('S1_DONE_REPLY');
    expect(feedText(ctrl)).not.toContain('S2_LIVE_ONLY_DELTA');

    // 3) Indirect switch via feedCacheBySessionId: S2 (running) -> $back (caches S2 snapshot) -> S1
    navigateSidebarToTask(ctrl, term, s2.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.feed.hasAttachedLiveStream(s2Live!.stream)).toBe(true);

    await ctrl.handleSubmit('$back');
    expect(ctrl.getAttachedTask()).toBeUndefined();

    navigateSidebarToTask(ctrl, term, s1.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.getAttachedTask()?.id).toBe(s1.id);
    expect(
      ctrl.feed.getItems().some((i) => i.kind === 'assistant' && Boolean(i.liveSource)),
    ).toBe(false);
    expect(feedText(ctrl)).toContain('S1_DONE_REPLY');
    expect(feedText(ctrl)).not.toContain('S2_LIVE_ONLY_DELTA');

    // Shared workerSessionId busy guard on sibling S1 while S2 is running
    await expect(
      app.sessionTasks.chatWithTaskWorker(ws.code, s1.id, 'concurrent on sibling'),
    ).rejects.toThrow(/currently busy/iu);

    // 4) When S2 completes while viewing sibling S1, shared worker feed refreshes cleanly with persisted history
    s2Release.resolve();
    await s2Promise;
    await waitFor(() => feedText(ctrl).includes('S2_FINAL_PERSISTED_REPLY'));
    expect(
      ctrl.feed.getItems().some((i) => i.kind === 'assistant' && Boolean(i.liveSource)),
    ).toBe(false);
  });

  it('P1-3: preserves ChatService persisted interrupted progress when an attached running task is aborted', async () => {
    const cwd = makeTempDir('orc-s195-p1-abort-');
    const started = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Abortable progress task')) {
        let seq = 1;
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'tool.started',
          toolCallId: 'tc_abort',
          toolName: 'read_file',
          title: 'src/app/session-task-service.ts',
        });
        await req.onEvent?.({
          ...makeEventBase(seq++),
          type: 'text.delta',
          text: 'PARTIAL_WORK_BEFORE_ABORT',
        });
        started.resolve();
        return await new Promise<ExecuteAgentResponse>((_resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => {
              // Simulate async harness unwind before ChatService persists interrupted progress
              setTimeout(() => reject(new Error('Aborted by caller')), 20);
            },
            { once: true },
          );
        });
      }
      return makeOkResponse('ok');
    });

    const app = createTestApp(bridge, cwd);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Abort progress session',
      goal: 'Preserve partial progress on abort',
      cwd,
    });
    const task = app.sessionTasks.addExecutableTask(ws.code, {
      key: 'C1',
      title: 'Abortable progress task',
      objective: 'Abortable progress task',
    });

    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    const ac = new AbortController();
    const runPromise = app.sessionTasks.runTask(ws.code, task.id, {
      permissionMode: 'auto',
      signal: ac.signal,
    });
    await started.promise;

    navigateSidebarToTask(ctrl, term, task.id);
    ctrl.taskSidebar.handleInput('\r');
    flushRender(ctrl);
    expect(ctrl.getAttachedTask()?.id).toBe(task.id);
    expect(feedText(ctrl)).toContain('PARTIAL_WORK_BEFORE_ABORT');

    // Abort: before ChatService finishes unwinding, liveView stays intact (no premature empty reload)
    ac.abort(new Error('Aborted by caller'));
    expect(app.sessionTasks.getTaskLiveView(task.id)).toBeDefined();
    expect(feedText(ctrl)).toContain('PARTIAL_WORK_BEFORE_ABORT');

    // Once runPromise settles, ChatService has persisted '[中断前进度 · 本轮已取消]' and TUI reloads it cleanly
    await expect(runPromise).rejects.toThrow();
    await waitFor(() =>
      ctrl.feed
        .getItems()
        .some((i) => i.kind === 'notice' && i.dedupKey === `task-terminal:${task.id}`),
    );
    expect(app.sessionTasks.getTaskLiveView(task.id)).toBeUndefined();
    expect(
      ctrl.feed.getItems().some((i) => i.kind === 'assistant' && Boolean(i.liveSource)),
    ).toBe(false);
    const finalText = feedText(ctrl);
    expect(finalText).toContain('[中断前进度 · 本轮已取消]');
    expect(finalText).toContain('PARTIAL_WORK_BEFORE_ABORT');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessRunResult } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController, classifyBusySubmission } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import {
  hasExecutableTaskCreateOptions,
  parseManualTaskCreateArgs,
  parseTaskRunArgs,
} from '../src/domain/task-command.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

function makeTempDir(prefix = 'orc-s90-'): string {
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
    return {
      models: [],
      source: 'empty' as const,
      warnings: [],
    };
  }

  async closeSession() {}
  async shutdown() {}
}

function makeOkResponse(text: string): ExecuteAgentResponse {
  const result: HarnessRunResult = {
    text,
    toolCalls: [],
    usage: { inputTokens: 12, outputTokens: 24, totalTokens: 36, turns: 1 },
    stopReason: 'end_turn',
  };
  return {
    result,
    warnings: [],
    agentRef: 'native:mock',
    model: 'mock-1',
    harnessKind: 'native',
  };
}

function createTestApp(bridge: AgentExecutionPort, cwd: string): OrcApp {
  const stateDir = makeTempDir('orc-s90-state-');
  const app = createOrcApp({
    stateDir,
    defaultCwd: cwd,
    bridge,
    registerDefaultProvider: true,
  });
  app.agents.addProvider({
    id: 'mock',
    name: 'Mock Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://example.invalid/v1',
    defaultModel: 'mock-1',
    models: ['mock-1'],
    apiKey: 'mock-key',
    activate: true,
  });
  app.agents.setDefaultHarnessKind('native');
  app.worktrees.setPreferenceEnabled(false);
  openApps.push(app);
  return app;
}

afterEach(async () => {
  while (openControllers.length > 0) {
    const ctrl = openControllers.pop();
    try {
      await ctrl?.close();
    } catch {
      // ignore cleanup error
    }
  }
  while (openApps.length > 0) {
    const app = openApps.pop();
    try {
      await app?.close();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('S90: Manual subtask creation & execution in non-Main WorkSessions', () => {
  it('parses manual subtask creation flags, inline @role, :: objective, and run args', () => {
    const parsed = parseManualTaskCreateArgs(
      '--bg --role fixer --after T1,T2 --parent T0 修复超时 :: 检查 auth.ts 并补单测',
    );
    expect(parsed).toEqual({
      title: '修复超时',
      objective: '检查 auth.ts 并补单测',
      parentRef: 'T0',
      dependsOn: ['T1', 'T2'],
      roleId: 'fixer',
      checklist: false,
      run: true,
      bg: true,
    });
    expect(hasExecutableTaskCreateOptions(parsed)).toBe(true);

    const inlineRole = parseManualTaskCreateArgs('@explorer 摸排调用链', { defaultRun: true });
    expect(inlineRole.roleId).toBe('explorer');
    expect(inlineRole.title).toBe('摸排调用链');
    expect(inlineRole.run).toBe(true);
    expect(inlineRole.bg).toBe(false);

    const noRun = parseManualTaskCreateArgs('--no-run 先登记不执行', { defaultRun: true });
    expect(noRun.run).toBe(false);
    expect(noRun.title).toBe('先登记不执行');

    expect(() => parseManualTaskCreateArgs('--checklist --run 冲突')).toThrow(
      /Cannot combine --checklist/u,
    );
    expect(() => parseManualTaskCreateArgs('--role unknown-role 测试')).toThrow(
      /Unknown specialist role/u,
    );

    expect(parseTaskRunArgs('')).toEqual({ bg: false, concurrency: 1 });
    expect(parseTaskRunArgs('--bg 3')).toEqual({ bg: true, concurrency: 3 });
    expect(parseTaskRunArgs('T2 --bg')).toEqual({ taskRef: 'T2', bg: true, concurrency: 1 });
    expect(parseTaskRunArgs('T1')).toEqual({ taskRef: 'T1', bg: false, concurrency: 1 });
  });

  it('creates executable subtasks via $task add in WorkSession and runs a single subtask without auto-closing parent session', async () => {
    const cwd = makeTempDir('orc-s90-ws-');
    const executedInputs: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      executedInputs.push(req.input);
      return makeOkResponse('## Summary\nFixed token refresh timeout\n## Artifacts\n- src/auth.ts');
    });

    const app = createTestApp(bridge, cwd);
    const term = new MemoryTerminal(136, 30);
    const ctrl = new OrcTuiController(app, { cwd, terminal: term, autoSummaryOnFinish: false });
    openControllers.push(ctrl);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Auth hardening',
      goal: 'Harden auth session handling',
      cwd,
    });
    await ctrl.handleSubmit(`$session use ${ws.code}`);

    // 1. Plain `$task add` inside non-Main WorkSession creates an executable subtask (auto key T1 + objective + workerSessionId)
    await ctrl.handleSubmit(
      '$task add --role fixer 修复刷新超时 :: 排查 refreshToken 超时并补回归测试',
    );
    const tasksAfterAdd = app.sessionTasks.listTasks(ws.id);
    expect(tasksAfterAdd).toHaveLength(1);
    expect(tasksAfterAdd[0]!.key).toBe('T1');
    expect(tasksAfterAdd[0]!.title).toBe('修复刷新超时');
    expect(tasksAfterAdd[0]!.objective).toBe('排查 refreshToken 超时并补回归测试');
    expect(tasksAfterAdd[0]!.roleId).toBe('fixer');
    expect(tasksAfterAdd[0]!.origin).toBe('dynamic');
    expect(tasksAfterAdd[0]!.workerSessionId).toBeTruthy();
    expect(tasksAfterAdd[0]!.status).toBe('pending');

    // 2. `$task run T1` runs ONLY T1 directly (does NOT fall back to runDirectSession or mark parent WorkSession done)
    await ctrl.handleSubmit('$task run T1');
    const updatedTask = app.sessionTasks.listTasks(ws.id)[0]!;
    expect(updatedTask.status).toBe('done');
    expect(updatedTask.summary).toContain('Fixed token refresh timeout');
    expect(updatedTask.artifacts).toEqual(['src/auth.ts']);
    expect(executedInputs).toHaveLength(1);
    expect(executedInputs[0]).toContain('排查 refreshToken 超时并补回归测试');
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

    // 3. Unknown task key in `$task run` reports an error instead of running full session
    await ctrl.handleSubmit('$task run NO_SUCH_KEY');
    expect(executedInputs).toHaveLength(1);
    const notices = ctrl.feed
      .getItems()
      .filter((i) => i.kind === 'notice')
      .map((i) => i.title);
    expect(notices.some((n) => n.includes("Task 'NO_SUCH_KEY' not found"))).toBe(true);
  });

  it('supports one-step create-and-run ($subtask / $task start / $task add --bg) concurrently in background & nested --parent', async () => {
    const cwd = makeTempDir('orc-s90-bg-');
    const t1Started = new Deferred<void>();
    const t2Started = new Deferred<void>();
    const releaseT1 = new Deferred<void>();
    const releaseT2 = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('扫描接口')) {
        t1Started.resolve();
        await releaseT1.promise;
        return makeOkResponse('## Summary\nAPI scan complete\n## Artifacts\n- api.md');
      }
      if (req.input.includes('验证边界')) {
        t2Started.resolve();
        await releaseT2.promise;
        return makeOkResponse('## Summary\nEdge cases verified\n## Artifacts\n- edge.test.ts');
      }
      return makeOkResponse('## Summary\nDone');
    });

    const app = createTestApp(bridge, cwd);
    const term = new MemoryTerminal(136, 30);
    const ctrl = new OrcTuiController(app, { cwd, terminal: term, autoSummaryOnFinish: false });
    openControllers.push(ctrl);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Parallel subtasks session',
      goal: 'Run manual subtasks concurrently',
      cwd,
    });
    await ctrl.handleSubmit(`$session use ${ws.code}`);

    // Launch T1 in background via `$subtask --bg`
    await ctrl.handleSubmit('$subtask --bg 扫描接口');
    await t1Started.promise;

    // Without waiting for T1, launch a nested child subtask T2 in background via `$task add --bg --parent T1`
    await ctrl.handleSubmit('$task add --bg --parent T1 验证边界');
    await t2Started.promise;

    expect(app.workSessionRunner.getRunningSingleTaskCount()).toBe(2);
    expect(ctrl.getTotalRunningCount()).toBeGreaterThanOrEqual(2);

    const tasksMid = app.sessionTasks.listTasks(ws.id);
    expect(tasksMid).toHaveLength(2);
    expect(tasksMid[0]!.key).toBe('T1');
    expect(tasksMid[1]!.key).toBe('T2');
    expect(tasksMid[1]!.parentId).toBe(tasksMid[0]!.id);
    expect(tasksMid[1]!.taskKind).toBe('subtask');

    // Sidebar renders live spinning icons for both background subtasks (with dynamic `+` marker)
    await waitFor(() => {
      const rendered = ctrl.taskSidebar.render(48, 24).map(stripAnsi).join('\n');
      return /T1\s+(?:\+\s+)?扫描接口/u.test(rendered) && /T2\s+(?:\+\s+)?验证边界/u.test(rendered);
    });

    releaseT1.resolve();
    releaseT2.resolve();

    await waitFor(() => {
      const latest = app.sessionTasks.listTasks(ws.id);
      return latest.every((t) => t.status === 'done') && app.workSessionRunner.getRunningSingleTaskCount() === 0;
    });

    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');
    const feedTitles = ctrl.feed
      .getItems()
      .filter((i) => i.kind === 'notice')
      .map((i) => i.title);
    expect(feedTitles.some((t) => t.includes('✓ [T1] 扫描接口'))).toBe(true);
    expect(feedTitles.some((t) => t.includes('✓ [T2] 验证边界'))).toBe(true);
  });

  it('guards Main session from executable subtask commands while keeping Main lightweight checklist intact', async () => {
    const cwd = makeTempDir('orc-s90-main-');
    let bridgeCalls = 0;
    const bridge = new FakeBridge(async () => {
      bridgeCalls += 1;
      return makeOkResponse('ok');
    });

    const app = createTestApp(bridge, cwd);
    const term = new MemoryTerminal(136, 30);
    const ctrl = new OrcTuiController(app, { cwd, terminal: term, autoSummaryOnFinish: false });
    openControllers.push(ctrl);

    // Main session still accepts lightweight checklist `$task add`
    await ctrl.handleSubmit('$task add Main checklist item');
    const mainTree = app.sessionTasks.getTree('main', app.chat.getOrCreateMainSession(app.domains.getActive(), cwd).id);
    expect(mainTree.flat).toHaveLength(1);
    expect(mainTree.flat[0]!.key).toBeUndefined();

    // Main session rejects `$subtask` and `$task add --run` and `$task run`
    await ctrl.handleSubmit('$subtask Should fail in Main');
    await ctrl.handleSubmit('$task add --run Should also fail in Main');
    await ctrl.handleSubmit('$task run');
    expect(bridgeCalls).toBe(0);

    const warnNotices = ctrl.feed
      .getItems()
      .filter((i) => i.kind === 'notice' && i.tone === 'warn')
      .map((i) => i.title);
    expect(warnNotices.some((t) => t.includes('非主会话'))).toBe(true);
  });

  it('runs selected pending subtask from right sidebar via `r` key and exposes contextual $subtask completions only in WorkSession', async () => {
    const cwd = makeTempDir('orc-s90-sidebar-');
    const bridge = new FakeBridge(async (req) => {
      return makeOkResponse(`## Summary\nRan: ${req.input.slice(0, 40)}`);
    });

    const app = createTestApp(bridge, cwd);
    const term = new MemoryTerminal(136, 30);
    const ctrl = new OrcTuiController(app, { cwd, terminal: term, autoSummaryOnFinish: false });
    openControllers.push(ctrl);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Sidebar run test',
      goal: 'Run task from sidebar',
      cwd,
    });
    await ctrl.handleSubmit(`$session use ${ws.code}`);
    await ctrl.handleSubmit('$task add 侧边栏快捷运行');
    const created = app.sessionTasks.listTasks(ws.id)[0]!;
    expect(created.key).toBe('T1');
    expect(created.status).toBe('pending');

    // Focus sidebar, move to session then down to subtask row T1, press `r` to run it in background
    ctrl.taskSidebar.focused = true;
    ctrl.taskSidebar.handleInput('u'); // Main
    ctrl.taskSidebar.handleInput('j'); // S-1
    ctrl.taskSidebar.handleInput('j'); // T1 subtask row
    ctrl.taskSidebar.handleInput('r');

    await waitFor(() => app.sessionTasks.listTasks(ws.id)[0]!.status === 'done');

    // Autocomplete exposes `$subtask` only in work_session mode, and completes task keys after `$task run `
    const mainProvider = new OrcAutocompleteProvider({
      cwd,
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['personal'],
      sessionCodes: [ws.code],
      taskKeys: [],
      providerIds: ['mock'],
    });
    const mainCmds = await mainProvider.getSuggestions(['$sub'], 0, 4, new AbortController().signal);
    expect(mainCmds?.items.some((i) => i.value === '$subtask ')).toBeFalsy();

    const wsProvider = new OrcAutocompleteProvider({
      cwd,
      activeMode: 'work_session',
      activeWorkSession: { code: ws.code, title: ws.title, status: ws.status },
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['personal'],
      sessionCodes: [ws.code],
      taskKeys: ['T1'],
      providerIds: ['mock'],
    });
    const wsCmds = await wsProvider.getSuggestions(['$sub'], 0, 4, new AbortController().signal);
    expect(wsCmds?.items.some((i) => i.label === '$subtask' || i.value === 'subtask')).toBe(true);

    const runKeySug = await wsProvider.getSuggestions(['$task run '], 0, 10, new AbortController().signal);
    expect(runKeySug?.items.some((i) => i.value === 'run T1')).toBe(true);

    // Busy submission guard blocks `$subtask` during synchronous busy turn
    expect(
      classifyBusySubmission('$subtask test', {
        acpCommandNames: new Set(),
        configuredAcpIds: new Set(),
        presetIds: new Set(),
        hasActiveWorkSession: true,
        activeSessionCode: ws.code,
      }).kind,
    ).toBe('blocked');
  });
});

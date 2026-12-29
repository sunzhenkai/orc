import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import type {
  WorkSessionLiveStream,
  WorkSessionLiveView,
} from '../src/app/work-session-runner.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { formatHumanToolAction, humanizeLivenessNote } from '../src/cli/tui/theme.js';
import { setActiveLocale } from '../src/domain/i18n.js';
import { ORC_DECISION_MARKER } from '../src/domain/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setActiveLocale('en-US');
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class FakeBridge implements AgentExecutionPort {
  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
    ) => Promise<{ text: string; thinking?: string }> | { text: string; thinking?: string },
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const out = await this.handler(request);
    return {
      result: {
        text: out.text,
        thinking: out.thinking ?? '',
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 },
      },
      warnings: [],
    };
  }

  async closeSession(): Promise<void> {}
  async closeAll(): Promise<void> {}
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 130, rows = 36) {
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
  write(_data: string): void {}
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}

  sendInput(data: string): void {
    this.onInput?.(data);
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (err: unknown) => void;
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

function feedText(ctrl: OrcTuiController, width = 120): string {
  return ctrl.feed
    .render(width)
    .map((line) => stripAnsi(line).trimEnd())
    .join('\n');
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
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

describe('S-157: WorkSession follow-up feed display, liveSource caching, and default tool-log hiding', () => {
  it('unwraps MCP wrapper tools and maps orchestration actions cleanly in formatHumanToolAction and humanizeLivenessNote', () => {
    expect(formatHumanToolAction('task_dispatch')).toBe('正在派发子任务波次');
    expect(formatHumanToolAction('task_wait')).toBe('正在等待子任务完成');
    expect(formatHumanToolAction('update_steps')).toBe('正在更新执行步骤');
    expect(formatHumanToolAction('default_api:update_steps')).toBe('正在更新执行步骤');

    // Generic MCP wrappers with title or inline detail
    expect(formatHumanToolAction('call_mcp_tool', 'MCP Tool task_wait')).toBe('正在等待子任务完成');
    expect(formatHumanToolAction('call_mcp_tool(MCP Tool task_wait)')).toBe('正在等待子任务完成');
    expect(formatHumanToolAction('call_mcp_tool(MCP Tool task_dispatch)')).toBe('正在派发子任务波次');
    expect(formatHumanToolAction('mcp_call', 'orc-session:task_dispatch')).toBe('正在派发子任务波次');
    expect(formatHumanToolAction('use_mcp_tool', 'mcp__orc__orch_consult_role')).toBe('正在咨询专家角色');
    expect(formatHumanToolAction('default_api:call_mcp_tool', '{"ToolName":"task_wait"}')).toBe(
      '正在等待子任务完成',
    );
    expect(formatHumanToolAction('call_mcp_tool(MCP Tool task_set_tree)')).toBe('正在规划子任务');

    // Liveness notes humanize wrapper and inline detail without leaking raw names or commands
    expect(humanizeLivenessNote('Waiting on call_mcp_tool(MCP Tool task_wait) (silent 15s)')).toBe(
      '正在等待子任务完成 (silent 15s)',
    );
    expect(humanizeLivenessNote('Waiting on call_mcp_tool(MCP Tool task_dispatch)')).toBe(
      '正在派发子任务波次',
    );
    expect(humanizeLivenessNote('Waiting on run_command(pnpm test) (silent 1m0s)')).toBe(
      '正在运行检查 (silent 1m0s)',
    );
    expect(humanizeLivenessNote('Waiting on update_steps (silent 10s)')).toBe(
      '正在更新执行步骤 (silent 10s)',
    );
    expect(humanizeLivenessNote('Waiting on MCP Tool task_wait (silent 20s)')).toBe(
      '正在等待子任务完成 (silent 20s)',
    );
    expect(humanizeLivenessNote('整理人话汇报中…')).toBe('整理人话汇报中…');
  });

  it('tracks liveSource fields accurately in MessageFeedComponent streaming status and render cache', () => {
    const feed = new MessageFeedComponent();
    const stream: WorkSessionLiveStream = {
      agentLabel: 'native:openai@gpt-4o',
      thinking: '',
      text: 'streaming reply',
      tools: [],
      transitionNotes: [],
      planEntries: [],
      warnings: [],
      status: 'streaming',
    };
    const liveView: WorkSessionLiveView = {
      workSessionId: 'ws_cache',
      sessionCode: 'S-1',
      sessionTitle: 'Cache test',
      transcriptSessionId: 'ses_cache',
      mode: 'turn',
      userInput: 'check cache',
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      waitingApproval: false,
      distilling: false,
      suspectedStuck: false,
      queuedFollowUps: [],
      stream,
    };

    const ast = feed.attachBackgroundLiveView(liveView, 'task');
    // Shallow item.status stays 'streaming' while liveSource mutates
    expect(ast.status).toBe('streaming');
    expect(feed.hasActiveStreamingItem()).toBe(true);
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('streaming reply');

    // Finalize liveSource in-place -> hasActiveStreamingItem flips false even though ast.status is still 'streaming'
    stream.status = 'done';
    stream.text = 'final reply v1';
    stream.durationMs = 1200;
    expect(feed.hasActiveStreamingItem()).toBe(false);
    const doneRender1 = stripAnsi(feed.render(100).join('\n'));
    expect(doneRender1).toContain('final reply v1');
    expect(doneRender1).toContain('1.2s');
    expect(doneRender1).not.toContain('streaming');

    // Subsequent mutations on liveSource (text, tools, warnings, usage, error, transitionNotes) MUST invalidate cache!
    stream.text = 'final reply v2';
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('final reply v2');

    stream.tools.push({
      id: 'tc_1',
      name: 'call_mcp_tool',
      title: 'MCP Tool task_wait',
      status: 'running',
      startedAt: Date.now(),
    });
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('MCP Tool task_wait');

    stream.tools[0]!.status = 'error';
    stream.tools[0]!.output = 'boom error';
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('boom error');

    stream.transitionNotes = [{ afterToolCount: 1, message: '自动续跑测试提示' }];
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('自动续跑测试提示');

    stream.warnings.push('cache-warning-1');
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('cache-warning-1');

    stream.usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('150 tok');

    stream.errorMessage = 'late error detail';
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('late error detail');

    stream.status = 'streaming';
    stream.livenessNote = 'Waiting on call_mcp_tool(MCP Tool task_wait) (silent 12s)';
    expect(feed.hasActiveStreamingItem()).toBe(true);
    feed.setHideToolLogs(true);
    expect(stripAnsi(feed.render(100).join('\n'))).toContain('正在等待子任务完成 (silent 12s)');
  });

  it('displays queued follow-up previews, recalls cleanly, creates fresh live streams per turn, and preserves all turns across Main/WorkSession switches', async () => {
    const dir = await makeTempDir('orc-s157-followup-');
    const turn1Gate = new Deferred<string>();
    const turn2Gate = new Deferred<string>();
    const turn3Gate = new Deferred<string>();
    let turn1Started = false;
    let turn2Started = false;
    let turn3Started = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('第一轮任务')) {
        turn1Started = true;
        await req.onEvent?.({
          type: 'text.delta',
          runId: 'r_t1',
          timestamp: new Date().toISOString(),
          text: '第一轮正在执行中…',
        });
        const text = await turn1Gate.promise;
        return { text };
      }
      if (req.input.includes('第二轮追加')) {
        turn2Started = true;
        await req.onEvent?.({
          type: 'text.delta',
          runId: 'r_t2',
          timestamp: new Date().toISOString(),
          text: '第二轮流式输出…',
        });
        const text = await turn2Gate.promise;
        return { text };
      }
      if (req.input.includes('第三轮确认')) {
        turn3Started = true;
        const text = await turn3Gate.promise;
        return { text };
      }
      return { text: `echo:${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Follow-up coherence',
        goal: 'Verify follow-up turns in WorkSession feed',
        cwd: dir,
      });

      const term = new MemoryTerminal(130, 36);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        workSessionRef: ws.code,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();

        const observedStreams: WorkSessionLiveStream[] = [];
        const unsub = app.workSessionRunner.subscribe((ev) => {
          if ((ev.kind === 'started' || ev.kind === 'updated') && ev.view.workSessionId === ws.id) {
            if (!observedStreams.includes(ev.view.stream)) {
              observedStreams.push(ev.view.stream);
            }
          }
        });

        // 1. Start Turn 1 inside S-1
        await ctrl.handleSubmit('第一轮任务');
        await waitFor(() => turn1Started);
        const stream1 = app.workSessionRunner.getLiveView(ws.id)!.stream;
        expect(feedText(ctrl)).toContain('第一轮任务');
        expect(feedText(ctrl)).toContain('第一轮正在执行中…');

        // 2. Queue two follow-ups while Turn 1 is still running -> BOTH previews visible above composer
        await ctrl.handleSubmit('第二轮追加');
        await ctrl.handleSubmit('第三轮临时稿');
        const queuedFeed = feedText(ctrl);
        expect(queuedFeed).toContain('Queued 2 follow-ups for S-1');
        expect(queuedFeed).toContain('1. 第二轮追加');
        expect(queuedFeed).toContain('2. 第三轮临时稿');

        // 3. Recall latest queued follow-up with Up arrow -> restores '第三轮临时稿', updates notice to only '第二轮追加'
        term.sendInput('\x1b[A');
        expect(ctrl.composer.editor.getText()).toBe('第三轮临时稿');
        const afterRecallFeed = feedText(ctrl);
        expect(afterRecallFeed).toContain('Queued follow-up for S-1');
        expect(afterRecallFeed).toContain('第二轮追加');
        expect(afterRecallFeed).not.toContain('第三轮临时稿');

        // Clear editor and queue final Turn 3 message
        ctrl.composer.editor.setText('');
        await ctrl.handleSubmit('第三轮确认');
        expect(feedText(ctrl)).toContain('1. 第二轮追加');
        expect(feedText(ctrl)).toContain('2. 第三轮确认');

        // 4. Complete Turn 1 -> Turn 1 stream finalized intact, Turn 2 gets a brand-new stream & user bubble, Turn 3 stays queued
        turn1Gate.resolve('第一轮回复已完成');
        await waitFor(() => turn2Started);

        const stream2 = app.workSessionRunner.getLiveView(ws.id)!.stream;
        expect(stream2).not.toBe(stream1);
        expect(stream1.status).toBe('done');
        expect(stream1.durationMs).toBeGreaterThanOrEqual(0);
        expect(stream1.livenessNote).toBeUndefined();
        expect(stream1.suspectedStuck).toBe(false);

        const duringTurn2Feed = feedText(ctrl);
        expect(duringTurn2Feed).toContain('第一轮任务');
        expect(duringTurn2Feed).toContain('第一轮正在执行中…');
        expect(duringTurn2Feed).toContain('第二轮追加');
        expect(duringTurn2Feed).toContain('第二轮流式输出…');
        expect(duringTurn2Feed).toContain('Queued follow-up for S-1');
        expect(duringTurn2Feed).toContain('第三轮确认');
        expect(duringTurn2Feed.indexOf('第二轮追加')).toBeGreaterThan(
          duringTurn2Feed.indexOf('第一轮任务'),
        );

        // 5. Switch to Main while Turn 2 is running, finish Turn 2 & Turn 3, then switch back to S-1
        term.sendInput('\x18'); // Ctrl+X -> Main
        expect(ctrl.getActiveWorkSession()).toBeUndefined();

        turn2Gate.resolve('第二轮回复已完成');
        await waitFor(() => turn3Started);
        turn3Gate.resolve('第三轮回复已完成');
        await app.workSessionRunner.waitForSessions([ws.id]);
        unsub();

        expect(observedStreams).toHaveLength(3);

        await ctrl.handleSubmit(`$session use ${ws.code}`);
        const finalFeed = feedText(ctrl);
        expect(finalFeed).not.toContain('Queued follow-up');
        expect(finalFeed).not.toContain('Queued 2 follow-ups');

        // Each user turn appears ONCE in order, with all three assistant replies preserved
        expect(finalFeed.match(/第一轮任务/gu) ?? []).toHaveLength(1);
        expect(finalFeed.match(/第二轮追加/gu) ?? []).toHaveLength(1);
        expect(finalFeed.match(/第三轮确认/gu) ?? []).toHaveLength(1);
        expect(finalFeed).toContain('第二轮流式输出…');
        expect(finalFeed).toContain('第三轮回复已完成');
        expect(finalFeed.indexOf('第二轮追加')).toBeGreaterThan(finalFeed.indexOf('第一轮任务'));
        expect(finalFeed.indexOf('第三轮确认')).toBeGreaterThan(finalFeed.indexOf('第二轮追加'));
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('auto-attaches a turn started directly on WorkSessionRunner when viewing the idle target WorkSession', async () => {
    const dir = await makeTempDir('orc-s157-started-attach-');
    const gate = new Deferred<string>();
    let started = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      started = true;
      await req.onEvent?.({
        type: 'text.delta',
        runId: 'r_ext',
        timestamp: new Date().toISOString(),
        text: '外部触发回合输出中',
      });
      return { text: await gate.promise };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Direct started event attach',
        goal: 'Verify started event attaches feed',
        cwd: dir,
      });

      const term = new MemoryTerminal(120, 34);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        workSessionRef: ws.code,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();

        // Dispatch directly via WorkSessionRunner (simulating MCP / post-run-tasks dispatch)
        app.workSessionRunner.dispatchTurn({
          sessionRef: ws.id,
          input: '外部触发追问内容',
          emitHandoff: false,
        });
        await waitFor(() => started);

        const plain = feedText(ctrl);
        expect(plain).toContain('外部触发追问内容');
        expect(plain).toContain('外部触发回合输出中');

        gate.resolve('外部触发回合已完成');
        await app.workSessionRunner.waitForSessions([ws.id]);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('hides raw tool call lists in WorkSession by default, humanizes composer active tool & liveness, expands via Ctrl+O, and keeps $attach raw tool cards visible', async () => {
    const dir = await makeTempDir('orc-s157-tool-hiding-');
    const gate = new Deferred<string>();
    let toolsEmitted = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('执行多步编排')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_tools',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_1',
          toolName: 'run_command',
          title: 'git status',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_tools',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_1',
          toolName: 'run_command',
          content: 'clean',
          isError: false,
        });
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_tools',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_2',
          toolName: 'update_steps',
          title: 'step 1 done',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_tools',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_2',
          toolName: 'update_steps',
          content: 'ok',
          isError: false,
        });
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_tools',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_3',
          toolName: 'call_mcp_tool',
          title: 'MCP Tool task_wait',
        });
        toolsEmitted = true;
        const text = await gate.promise;
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_tools',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_3',
          toolName: 'call_mcp_tool',
          content: 'done',
          isError: false,
        });
        return { text };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Tool hiding verification',
        goal: 'Hide verbose raw tools in WorkSession by default',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Worker task',
        objective: 'Inspect raw tool logs when attached',
      });

      const term = new MemoryTerminal(130, 36);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        workSessionRef: ws.code,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();

        expect(ctrl.feed.getHideToolLogs()).toBe(true);
        await ctrl.handleSubmit('执行多步编排');
        await waitFor(() => toolsEmitted);

        // Attach a liveness note referencing the MCP wrapper to verify humanizeLivenessNote in feed
        const live = app.workSessionRunner.getLiveView(ws.id)!;
        live.stream.livenessNote = 'Waiting on call_mcp_tool(MCP Tool task_wait) (silent 15s)';

        const compactFeed = feedText(ctrl);
        expect(compactFeed).toContain('处理中 · 已完成 2/3 步（正在等待子任务完成）');
        expect(compactFeed).toContain('Ctrl+O 展开明细');
        expect(compactFeed).toContain('正在等待子任务完成 (silent 15s)');
        expect(compactFeed).not.toContain('call_mcp_tool');
        expect(compactFeed).not.toContain('update_steps');
        expect(compactFeed).not.toContain('run_command');
        expect(compactFeed).not.toContain('git status');

        const compactComposer = stripAnsi(ctrl.composer.render(120).join('\n'));
        expect(compactComposer).toContain(`${ws.code} · 正在等待子任务完成`);
        expect(compactComposer).not.toContain('call_mcp_tool');

        // Ctrl+O expands raw tool cards & composer raw tool label
        term.sendInput('\x0f');
        const expandedFeed = feedText(ctrl);
        expect(expandedFeed).toContain('run_command');
        expect(expandedFeed).toContain('git status');
        expect(expandedFeed).toContain('update_steps');
        expect(expandedFeed).toContain('call_mcp_tool');
        expect(expandedFeed).toContain('MCP Tool task_wait');

        const expandedComposer = stripAnsi(ctrl.composer.render(120).join('\n'));
        expect(expandedComposer).toContain(`${ws.code} · call_mcp_tool`);

        // Ctrl+O toggles back to compact mode
        term.sendInput('\x0f');
        expect(feedText(ctrl)).not.toContain('call_mcp_tool');

        gate.resolve('多步编排执行完毕');
        await app.workSessionRunner.waitForSessions([ws.id]);

        const doneCompactFeed = feedText(ctrl);
        expect(doneCompactFeed).toContain('已完成 3 步操作 · Ctrl+O 展开明细');
        expect(doneCompactFeed).toContain('多步编排执行完毕');
        expect(doneCompactFeed).not.toContain('call_mcp_tool');

        // Direct $attach onto T1 keeps raw tool cards visible by default
        await ctrl.handleSubmit('$attach T1');
        expect(ctrl.feed.getHideToolLogs()).toBe(false);
        const attachedAst = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
        attachedAst.tools.push({
          id: 'tc_attach',
          name: 'run_command',
          title: 'pnpm test',
          status: 'ok',
          startedAt: Date.now(),
        });
        attachedAst.status = 'done';
        const attachFeed = feedText(ctrl);
        expect(attachFeed).toContain('run_command');
        expect(attachFeed).toContain('pnpm test');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});

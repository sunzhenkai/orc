import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import type { BackgroundTaskLiveView } from '../src/app/background-task-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import { setActiveLocale } from '../src/domain/i18n.js';
import { assessOrchestratorInput } from '../src/domain/task-intake.js';
import type { Task } from '../src/domain/types.js';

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
        usage: { inputTokens: 16, outputTokens: 16, totalTokens: 32 },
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

  stop(): void {}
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
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '');
}

function feedText(ctrl: OrcTuiController, width = 130): string {
  return ctrl.feed
    .render(width)
    .map((line) => stripAnsi(line).trimEnd())
    .join('\n');
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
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
}

function makeLiveView(userInput: string, taskCode = 'P-28'): BackgroundTaskLiveView {
  return {
    taskId: 'tsk_test',
    taskCode,
    sessionId: 'ses_test',
    mode: 'turn',
    userInput,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    waitingApproval: false,
    waitingSlot: false,
    suspectedStuck: false,
    queuedFollowUps: [],
    stream: {
      agentLabel: 'acp:antigravity',
      thinking: 'Initial assessment of the multi-file fix request',
      text: '',
      tools: [],
      transitionNotes: [],
      planEntries: [],
      warnings: [],
      status: 'streaming',
    },
  };
}

const RAW_P28_QUOTED_PROMPT = [
  '看下这个问题：‘ ◎ P-26 orc : 支持中英文 [本轮结束·待处置]  已总结  (verifying · 28.1s)  [简报] 完整回复 任务上下文 (Ctrl+O/e) · 6 行',
  '',
  ' ▌ 结论',
  '   已将 orc (file:///home/wii/code/repos/github/sunzhenkai/orc) 的 main 分支推送至 origin/main（7719edb..4f26747，含功能提交 4eb6a26 与合并提交 4f26747），本地与远端已完全同步且工作区干净。',
  '',
  ' ▌ 待确认 / 下一步',
  '   本轮对话已结束（任务尚未完结）：可在主会话用 $do 快捷处置，或按 Ctrl+N 直接对话继续。’ 有哪些不合理的地方？',
].join('\n');

describe('Slice 50: Task Window Feed Coherence, Cross-Task Dispatch Isolation & MissionStrip Polish', () => {
  it('never swallows a new task user turn when a prior cross-task bubble or non-nav notice has identical text', () => {
    const feed = new MessageFeedComponent();
    feed.addUserMessage('看下这个问题', 'task');
    feed.addUserMessage(
      '修复这三点',
      'task',
      undefined,
      undefined,
      [{ code: 'P-30', title: '修复这三点' }],
      { foreignTaskDispatch: true },
    );
    feed.addNotice('info', 'Dispatched $ship task P-30: 修复这三点');
    feed.addNotice('ok', 'Entered task P-28: 看下这个问题', undefined, {
      dedupKey: 'nav:enter-task',
      transient: true,
    });

    // Even WITHOUT forceUserMessage, attachBackgroundLiveView must not match across Dispatched notice or foreignTaskDispatch
    const live1 = makeLiveView('修复这三点');
    feed.attachBackgroundLiveView(live1, 'task');
    const itemsAfterAttach = feed.getItems();
    const userItems = itemsAfterAttach.filter((i) => i.kind === 'user');
    expect(userItems).toHaveLength(3);
    expect(itemsAfterAttach[itemsAfterAttach.length - 2]?.kind).toBe('user');
    expect(itemsAfterAttach[itemsAfterAttach.length - 1]?.kind).toBe('assistant');

    // Consecutive identical user turns with forceUserMessage (e.g. retrying after cancelled empty turn)
    const feed2 = new MessageFeedComponent();
    feed2.addUserMessage('继续', 'task');
    const live2 = makeLiveView('继续');
    feed2.attachBackgroundLiveView(live2, 'task', { forceUserMessage: true });
    expect(feed2.getItems().filter((i) => i.kind === 'user')).toHaveLength(2);

    // Entering an already-running task where DB just loaded the user row followed by nav:enter-task still deduplicates cleanly
    const feed3 = new MessageFeedComponent();
    feed3.addUserMessage('排查超时', 'task');
    feed3.addNotice('ok', 'Entered task P-1: 排查超时', undefined, {
      dedupKey: 'nav:enter-task',
      transient: true,
    });
    const live3 = makeLiveView('排查超时', 'P-1');
    feed3.attachBackgroundLiveView(live3, 'task');
    expect(feed3.getItems().filter((i) => i.kind === 'user')).toHaveLength(1);

    // appendHistoryMessages must not skip a persisted session user turn due to a foreign cross-task bubble
    const feed4 = new MessageFeedComponent();
    feed4.addUserMessage(
      '修复这三点',
      'task',
      undefined,
      undefined,
      [{ code: 'P-30', title: '修复这三点' }],
      { foreignTaskDispatch: true },
    );
    feed4.addNotice('info', 'Dispatched $ship task P-30: 修复这三点');
    feed4.appendHistoryMessages(
      [
        {
          id: 'm_real',
          sessionId: 'ses_p28',
          role: 'user',
          content: '修复这三点',
          createdAt: new Date().toISOString(),
        },
      ],
      'task',
    );
    expect(feed4.getItems().filter((i) => i.kind === 'user')).toHaveLength(2);
  });

  it('isolates cross-task $ship dispatches inside a task window, prunes Entered task on new turn, and keeps Turn 2 You bubble paired with its live stream', async () => {
    const dir = await makeTempDir('orc-s50-p28-p30-');
    const turn2Gate = new Deferred<string>();
    const p2Gate = new Deferred<string>();
    let p1TurnCount = 0;
    let p1Turn2Started = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('有哪些不合理的地方')) {
        p1TurnCount += 1;
        return { text: '核心问题是 3 处。需要我直接按这 3 点在 orc 里做一版收敛修改吗？' };
      }
      if (req.input.trim() === '修复这三点' && p1TurnCount === 1 && !p1Turn2Started) {
        // Check if this is P-2 ($ship) vs P-1 Turn 2 via systemPrompt preset marker
        if (req.systemPrompt?.includes('Task Launch Preset: $ship')) {
          return { text: await p2Gate.promise };
        }
        p1Turn2Started = true;
        req.onEvent?.({
          type: 'thought.delta',
          text: 'Initial assessment of the multi-file fix request',
        });
        return { text: await turn2Gate.promise };
      }
      return { text: 'done' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 36);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$switch orchestrator');

        // 1. Launch P-1 via `$task bg <multiline pasted prompt>` -> clean single-line title & not complex
        await ctrl.handleSubmit(`$task bg ${RAW_P28_QUOTED_PROMPT}`);
        await app.backgroundTasks.waitForTasks(['P-1']);
        const p1 = app.planner.getTask('P-1');
        expect(p1.title).not.toContain('\n');
        expect(p1.title.length).toBeLessThanOrEqual(60);
        expect(p1.tier).toBe('simple');

        // 2. Enter P-1 and confirm Turn 1 reply + Entered task notice
        await ctrl.handleSubmit('$task use P-1');
        const enteredPlain = feedText(ctrl);
        expect(enteredPlain).toContain('核心问题是 3 处');
        expect(enteredPlain).toContain('Entered task P-1:');

        // 3. Inside P-1, run `$ship 修复这三点` (spawns P-2)
        await ctrl.handleSubmit('$ship 修复这三点');
        const p1AfterShip = feedText(ctrl);
        // Must NOT stamp a permanent foreign `You [P-2 · 修复这三点]` bubble into P-1's conversation
        expect(p1AfterShip).not.toContain('You [P-2');
        // Must show transient receipt with raw command & accurate staying-in-P-1 context
        expect(p1AfterShip).toContain('Dispatched $ship task P-2');
        expect(p1AfterShip).toContain('Command: $ship 修复这三点');
        expect(p1AfterShip).toContain('staying in P-1');
        expect(p1AfterShip).not.toContain('main window stays ready');

        // 4. Switch to Main Session (Ctrl+X) -> Main Session HAS the mirrored P-2 dispatch record
        term.sendInput('\x18');
        const mainPlain = feedText(ctrl);
        expect(mainPlain).toContain('You [P-2 · 修复这三点]');
        expect(mainPlain).toContain('Dispatched $ship task P-2');

        // 5. Cancel & archive P-2, then re-enter P-1 -> P-1 feed is completely free of P-2 pollution!
        app.backgroundTasks.pauseOrCancelTask(app.planner.getTask('P-2').id, 'Cancelled via Esc');
        p2Gate.resolve('cancelled');
        await app.backgroundTasks.waitForTasks(['P-2']);
        app.planner.archiveTask('P-2');

        await ctrl.handleSubmit('$task use P-1');
        const p1Reentered = feedText(ctrl);
        expect(p1Reentered).not.toContain('Dispatched $ship task P-2');
        expect(p1Reentered).not.toContain('You [P-2');
        expect(p1Reentered).not.toContain('修复这三点');
        expect(p1Reentered).toContain('Entered task P-1:');

        // 6. Send plain follow-up `修复这三点` inside P-1
        await ctrl.handleSubmit('修复这三点');
        await waitFor(() => p1Turn2Started);

        const p1LivePlain = feedText(ctrl);
        // Stale Entered task banner must be pruned once conversation continues
        expect(p1LivePlain).not.toContain('Entered task P-1:');
        // Turn 2's You bubble MUST sit cleanly between Turn 1 assistant output and Turn 2 live stream
        const turn1Idx = p1LivePlain.indexOf('核心问题是 3 处');
        const user2Idx = p1LivePlain.indexOf('┃ 修复这三点');
        const stream2Idx = p1LivePlain.indexOf('Initial assessment of the multi-file fix request');
        expect(turn1Idx).toBeGreaterThan(-1);
        expect(user2Idx).toBeGreaterThan(turn1Idx);
        expect(stream2Idx).toBeGreaterThan(user2Idx);

        // 7. While P-1 is live running, MissionStrip shows live running hint (NOT Formal plan required)
        const liveStrip = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
        expect(liveStrip).toContain('Running (bg');
        expect(liveStrip).toContain('Esc pause');
        expect(liveStrip).not.toContain('Formal plan required');

        turn2Gate.resolve('已修复这三点。');
        await app.backgroundTasks.waitForTasks(['P-1']);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('sanitizes multiline long titles in MissionStrip, preserves the stage rail, and switches between live running hint and idle policy hint in en-US and zh-CN', () => {
    const now = new Date().toISOString();
    const dirtyComplexTask: Task = {
      id: 'tsk_dirty',
      domainId: 'dom_personal',
      code: 'P-28',
      title: RAW_P28_QUOTED_PROMPT,
      problem: RAW_P28_QUOTED_PROMPT,
      status: 'exploring',
      tier: 'complex',
      policy: {
        planMode: 'formal',
        executionMode: 'dag',
        verificationMode: 'strict',
        requireExplore: true,
      },
      orchestratorSessionId: 'ses_dirty',
      createdAt: now,
      updatedAt: now,
    };

    // Running state (en-US): stage rail stays visible on 120 cols, hint shows live running state
    setActiveLocale('en-US');
    const runningStrip = new MissionStripComponent({
      task: dirtyComplexTask,
      subtasks: [],
      runningSinceBySubtaskKey: new Map(),
      activeToolBySubtaskKey: new Map(),
      liveMeta: {
        startedAt: Date.now() - 4_000,
        activeToolName: 'read_file',
        waitingApproval: false,
        queuedCount: 0,
        source: 'background',
      },
    });
    for (const width of [84, 120]) {
      const lines = runningStrip.render(width);
      for (const l of lines) {
        expect(l).not.toContain('\n');
        expect(visibleWidth(l)).toBeLessThanOrEqual(width);
      }
    }
    const runningPlain120 = stripAnsi(runningStrip.render(120).join('\n'));
    expect(runningPlain120).toContain('● Explore');
    expect(runningPlain120).toContain('Running (bg');
    expect(runningPlain120).toContain('read_file');
    expect(runningPlain120).not.toContain('Formal plan required');

    // Running state (zh-CN)
    setActiveLocale('zh-CN');
    const runningZh = stripAnsi(runningStrip.render(120).join('\n'));
    expect(runningZh).toContain('运行中 (bg');
    expect(runningZh).not.toContain('需先产出正式方案');

    // Idle state (en-US): restores Formal plan required hint
    setActiveLocale('en-US');
    const idleStrip = new MissionStripComponent({
      task: dirtyComplexTask,
      subtasks: [],
      runningSinceBySubtaskKey: new Map(),
      activeToolBySubtaskKey: new Map(),
    });
    const idlePlain = stripAnsi(idleStrip.render(120).join('\n'));
    expect(idlePlain).toContain('Formal plan required');
  });

  it('prevents quoted pasted transcripts from inflating outer critique questions into complex tasks while keeping genuine specs intact', () => {
    // 1. Exact P-28 critique prompt with long quoted P-26 UI text -> pure conversation / simple
    const p28 = assessOrchestratorInput(RAW_P28_QUOTED_PROMPT);
    expect(p28.classification).toBe('conversation');
    expect(p28.shouldDispatchBackground).toBe(false);
    expect(p28.recommendedTier).toBe('simple');
    expect(p28.suggestedTitle).not.toContain('\n');

    // 2. Analyze + fix with a long pasted session transcript -> medium (NOT complex DAG)
    const analyzeAndFix = assessOrchestratorInput(
      `先分析这个case的问题，然后修复：“${RAW_P28_QUOTED_PROMPT}\n\n1. 状态机迁移与全链路架构设计\n2. 多模块重构与部署” 我的感受：太乱了`,
    );
    expect(analyzeAndFix.shouldDispatchBackground).toBe(true);
    expect(analyzeAndFix.recommendedTier).toBe('medium');

    // 3. Pure quoted engineering spec with NO outer framing -> still scores full content as complex
    const pureQuotedSpec = assessOrchestratorInput(
      '“1. 实现新的任务状态机和 SQLite 迁移\n2. 接入 TUI 看板和 CLI 验收测试”',
    );
    expect(pureQuotedSpec.shouldDispatchBackground).toBe(true);
    expect(pureQuotedSpec.recommendedTier).toBe('complex');

    // 4. Short inline quote in delivery prompt stays intact
    const shortQuotedFix = assessOrchestratorInput('修复按钮文案为“保存”');
    expect(shortQuotedFix.shouldDispatchBackground).toBe(true);
    expect(shortQuotedFix.recommendedTier).toBe('simple');
  });
});

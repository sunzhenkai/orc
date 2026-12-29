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
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { ORC_USER_MESSAGE_SUMMARIZER_MARKER } from '../src/app/user-message-summarizer.js';
import type { WorkSessionLiveView } from '../src/app/work-session-runner.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import { setActiveLocale } from '../src/domain/i18n.js';
import { extractSuggestedSessionTitle, ORC_DECISION_MARKER, type WorkSession } from '../src/domain/types.js';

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

function makeLiveView(userInput: string, sessionCode = 'S-28'): WorkSessionLiveView {
  return {
    workSessionId: 'ws_test',
    sessionCode,
    sessionTitle: 'Test Session',
    transcriptSessionId: 'ses_test',
    mode: 'turn',
    userInput,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    waitingApproval: false,
    distilling: false,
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
  '   已将 orc (file:///home/dev/projects/orc) 的 main 分支推送至 origin/main（7719edb..4f26747，含功能提交 4eb6a26 与合并提交 4f26747），本地与远端已完全同步且工作区干净。',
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

  it('isolates cross-session $ship dispatches inside a WorkSession window, prunes Entered session on new turn, and keeps Turn 2 You bubble paired with its live stream', async () => {
    const dir = await makeTempDir('orc-s50-p28-p30-');
    const turn2Gate = new Deferred<string>();
    const s2Gate = new Deferred<string>();
    let s1TurnCount = 0;
    let s1Turn2Started = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.systemPrompt?.includes(ORC_USER_MESSAGE_SUMMARIZER_MARKER)) {
        return { text: JSON.stringify({ summary: '分析 orc 交互输出中的不合理点并给出收敛建议。' }) };
      }
      if (req.input.includes('有哪些不合理的地方')) {
        s1TurnCount += 1;
        return { text: '核心问题是 3 处。需要我直接按这 3 点在 orc 里做一版收敛修改吗？' };
      }
      if (req.input.trim() === '修复这三点' && s1TurnCount === 1 && !s1Turn2Started) {
        // Check if this is S-2 ($ship) vs S-1 Turn 2 via systemPrompt preset marker
        if (req.systemPrompt?.includes('Work Session Preset: $ship')) {
          return { text: await s2Gate.promise };
        }
        s1Turn2Started = true;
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
        await ctrl.handleSubmit('$main style orchestrator');

        // 1. Launch S-1 via plain default background input (`<multiline pasted prompt>`) -> clean single-line title & not plan-gated
        await ctrl.handleSubmit(RAW_P28_QUOTED_PROMPT);
        await app.workSessionRunner.waitForSessions(['S-1']);
        const s1 = app.workSessions.getWorkSession('S-1');
        expect(s1.title).not.toContain('\n');
        expect(s1.title.length).toBeLessThanOrEqual(64);
        expect(s1.policy.phaseGate).toBe('none');

        // 2. Enter S-1 and confirm Turn 1 reply without noisy Entered session notice
        await ctrl.handleSubmit('$session use S-1');
        const enteredPlain = feedText(ctrl);
        expect(enteredPlain).toContain('核心问题是 3 处');
        expect(enteredPlain).not.toContain('Entered session S-1:');

        // 3. Inside S-1, run `$ship 修复这三点` (spawns S-2)
        await ctrl.handleSubmit('$ship 修复这三点');
        const s1AfterShip = feedText(ctrl);
        // Must NOT stamp a permanent foreign `You [S-2 · 修复这三点]` bubble into S-1's conversation
        expect(s1AfterShip).not.toContain('You [S-2');
        // Must show transient receipt with raw command & accurate staying-in-S-1 context
        expect(s1AfterShip).toContain('Dispatched $ship session S-2');
        expect(s1AfterShip).toContain('Command: $ship 修复这三点');
        expect(s1AfterShip).toContain('staying in S-1');
        expect(s1AfterShip).not.toContain('Main stays ready');

        // 4. Switch to Main Session (Ctrl+X) -> Main Session HAS the mirrored S-2 dispatch record
        term.sendInput('\x18');
        const mainPlain = feedText(ctrl);
        expect(mainPlain).toContain('You [S-2 · 修复这三点]');
        expect(mainPlain).toContain('Dispatched $ship session S-2');

        // 5. Cancel & archive S-2, then re-enter S-1 -> S-1 feed is completely free of S-2 pollution!
        app.workSessionRunner.pauseOrCancelSession(
          app.workSessions.getWorkSession('S-2').id,
          'cancel',
          'Cancelled via Esc',
        );
        s2Gate.resolve('cancelled');
        await app.workSessionRunner.waitForSessions(['S-2']);
        app.workSessions.archiveWorkSession('S-2');

        await ctrl.handleSubmit('$session use S-1');
        const s1Reentered = feedText(ctrl);
        expect(s1Reentered).not.toContain('Dispatched $ship session S-2');
        expect(s1Reentered).not.toContain('You [S-2');
        expect(s1Reentered).not.toContain('修复这三点');
        expect(s1Reentered).not.toContain('Entered session S-1:');

        // 6. Send plain follow-up `修复这三点` inside S-1
        await ctrl.handleSubmit('修复这三点');
        await waitFor(() => s1Turn2Started);

        const s1LivePlain = feedText(ctrl);
        // Stale Entered session banner must be pruned once conversation continues
        expect(s1LivePlain).not.toContain('Entered session S-1:');
        // Turn 2's You bubble MUST sit cleanly between Turn 1 assistant output and Turn 2 live stream
        const turn1Idx = s1LivePlain.indexOf('核心问题是 3 处');
        const user2Idx = s1LivePlain.indexOf('┃ 修复这三点');
        const stream2Idx = s1LivePlain.indexOf('Initial assessment of the multi-file fix request');
        expect(turn1Idx).toBeGreaterThan(-1);
        expect(user2Idx).toBeGreaterThan(turn1Idx);
        expect(stream2Idx).toBeGreaterThan(user2Idx);

        // 7. While S-1 is live running, MissionStrip shows live running hint (NOT Exploring for plan)
        const liveStrip = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
        expect(liveStrip).toContain('Running (bg');
        expect(liveStrip).toContain('Esc pause');
        expect(liveStrip).not.toContain('Exploring for plan');

        turn2Gate.resolve('已修复这三点。');
        await app.workSessionRunner.waitForSessions(['S-1']);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('sanitizes multiline long titles in MissionStrip, preserves the stage rail, and switches between live running hint and idle policy hint in en-US and zh-CN', () => {
    const now = new Date().toISOString();
    const dirtyEpicSession: WorkSession = {
      id: 'ws_dirty',
      domainId: 'dom_personal',
      code: 'S-28',
      title: RAW_P28_QUOTED_PROMPT,
      goal: RAW_P28_QUOTED_PROMPT,
      status: 'active',
      policy: {
        style: 'orchestrator',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
      cwd: '/tmp/orc',
      transcriptSessionId: 'ses_dirty',
      activePlanVersion: null,
      autoCreated: false,
      createdAt: now,
      updatedAt: now,
    };

    // Running state (en-US): stage rail stays visible on 120 cols, hint shows live running state
    setActiveLocale('en-US');
    const runningStrip = new MissionStripComponent({
      session: dirtyEpicSession,
      tasks: [],
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
      liveMeta: {
        startedAt: Date.now() - 4_000,
        activeToolName: 'read_file',
        waitingApproval: false,
        queuedCount: 0,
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
    expect(runningPlain120).toContain('● plan');
    expect(runningPlain120).toContain('Running (bg');
    expect(runningPlain120).toContain('read_file');
    expect(runningPlain120).not.toContain('Exploring for plan');

    // Running state (zh-CN)
    setActiveLocale('zh-CN');
    const runningZh = stripAnsi(runningStrip.render(120).join('\n'));
    expect(runningZh).toContain('运行中 (bg');
    expect(runningZh).not.toContain('方案探查中');

    // Idle state (en-US): restores plan-approval gate hint
    setActiveLocale('en-US');
    const idleStrip = new MissionStripComponent({
      session: dirtyEpicSession,
      tasks: [],
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
    });
    const idlePlain = stripAnsi(idleStrip.render(120).join('\n'));
    expect(idlePlain).toContain('Exploring for plan');
  });

  it('sanitizes quoted multiline transcripts cleanly and keeps readonly critique turns inside Main without inflating policy or spawning spurious WorkSessions', async () => {
    // 1. Multiline quoted P-28 prompt produces a clean single-line title <= 64 chars
    const p28Title = extractSuggestedSessionTitle(RAW_P28_QUOTED_PROMPT);
    expect(p28Title).not.toContain('\n');
    expect(p28Title.length).toBeLessThanOrEqual(64);
    expect(p28Title).toContain('看下这个问题');

    // 2. Strips polite prefixes, fenced code blocks, and /tmp/ paths cleanly
    const prefixedTitle = extractSuggestedSessionTitle('请帮我修复按钮文案为“保存”\n```ts\nconst x = 1;\n```');
    expect(prefixedTitle).toBe('修复按钮文案为“保存”');

    // 3. Running the P-28 critique turn in Main handles it directly without auto-offloading a WorkSession
    const dir = await makeTempDir('orc-s50-p28-main-');
    const bridge = new FakeBridge(async () => ({
      text: '这三个点确实不够直观，建议精简摘要结构。',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const mainSession = app.chat.getOrCreateMainSession('personal', dir);
      const handle = app.mainRunner.dispatchTurn({
        domainSlug: 'personal',
        sessionId: mainSession.id,
        input: RAW_P28_QUOTED_PROMPT,
      });
      const res = await handle.promise;
      expect(res.outcome).toBe('completed');
      expect(res.offloadedWorkSession).toBeUndefined();
      expect(app.workSessions.listWorkSessions('personal')).toHaveLength(0);

      // Creating a standard WorkSession from the prompt never inflates phaseGate or verificationMode
      const ws = app.workSessions.createWorkSession({
        goal: RAW_P28_QUOTED_PROMPT,
        cwd: dir,
      });
      expect(ws.title).not.toContain('\n');
      expect(ws.title.length).toBeLessThanOrEqual(64);
      expect(ws.policy.phaseGate).toBe('none');
      expect(ws.policy.verificationMode).toBe('quick');
    } finally {
      await app.close();
    }
  });

  it('upgrades a persisted finished (user, assistant) pair in-place when attaching a non-streaming liveView without duplicating turns, while never overwriting prior turns during streaming', () => {
    const feed = new MessageFeedComponent();
    feed.addNotice('ok', '已选择处置 [1] 把 259c5ac 也推到 main → S-32');
    feed.appendHistoryMessages(
      [
        {
          id: 'm_u1',
          sessionId: 'ses_s32',
          role: 'user',
          content: '把 259c5ac 也推送到 origin/main',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'm_a1',
          sessionId: 'ses_s32',
          role: 'assistant',
          content: '已核对并同步：259c5ac 已在 origin/main 上，会话 S-32 已完结。',
          thinking: 'Target commit is already present upstream',
          createdAt: new Date().toISOString(),
        },
      ],
      'task',
    );
    feed.addNotice('ok', 'Entered session S-32: demo', undefined, {
      dedupKey: 'nav:enter-session',
      transient: true,
    });

    const finishedLive: WorkSessionLiveView = {
      ...makeLiveView('把 259c5ac 也推送到 origin/main', 'S-32'),
      distilling: true,
      stream: {
        agentLabel: 'acp:antigravity@gemini-4-neon',
        thinking: 'Target commit is already present upstream',
        text: '已核对并同步：259c5ac 已在 origin/main 上，会话 S-32 已完结。',
        tools: [
          {
            id: 'tc_1',
            name: 'run_command',
            title: 'git push origin 259c5ac:refs/heads/main',
            status: 'ok',
            startedAt: Date.now() - 1000,
            durationMs: 120,
          },
        ],
        transitionNotes: [],
        planEntries: [],
        warnings: [],
        livenessNote: '整理人话汇报中…',
        durationMs: 28_800,
        status: 'done',
      },
    };

    const attached = feed.attachBackgroundLiveView(finishedLive, 'task');
    expect(attached.liveSource).toBe(finishedLive.stream);
    expect(attached.agentLabel).toBe('acp:antigravity@gemini-4-neon');
    expect(attached.tools).toHaveLength(1);
    expect(attached.durationMs).toBe(28_800);
    expect(feed.getItems().filter((i) => i.kind === 'user')).toHaveLength(1);
    expect(feed.getItems().filter((i) => i.kind === 'assistant')).toHaveLength(1);

    // Contrast: when the user sends identical prompt text on Turn 2 while still streaming,
    // attachBackgroundLiveView MUST append a new Turn 2 instead of clobbering Turn 1.
    const feed2 = new MessageFeedComponent();
    feed2.appendHistoryMessages(
      [
        {
          id: 'm_u_old',
          sessionId: 'ses_same',
          role: 'user',
          content: '继续',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'm_a_old',
          sessionId: 'ses_same',
          role: 'assistant',
          content: '好的，第一步已完成。',
          createdAt: new Date().toISOString(),
        },
      ],
      'task',
    );
    const streamingTurn2 = makeLiveView('继续', 'S-33');
    streamingTurn2.stream.text = '好的，第一步已完成。';
    feed2.attachBackgroundLiveView(streamingTurn2, 'task');
    expect(feed2.getItems().filter((i) => i.kind === 'user')).toHaveLength(2);
    expect(feed2.getItems().filter((i) => i.kind === 'assistant')).toHaveLength(2);
  });

  it('never duplicates a finished turn or shows misleading Esc-pause banner when entering a session during post-turn handoff distillation (P-32 regression)', async () => {
    const dir = await makeTempDir('orc-s50-p32-post-turn-');
    const distillGate = new Deferred<string>();
    let distillStarted = false;

    // Make reply > 260 chars so SessionHandoffService triggers LLM distillation
    const turn2Reply = [
      '已核对并同步：259c5ac（Merge branch task/orc-task-feed-coherence）已在 origin/main 上（git push origin 259c5ac:refs/heads/main 返回 Everything up-to-date）。',
      '当前 orc 主仓的 main 与 origin/main 完全同步且工作区干净，所有验证（typecheck、全量单测与构建）与清理步骤均已闭环完成，无剩余未提交或未推送改动，会话 S-1 已完结。',
      '补充核对：本地临时分支 fix/delivery-gate-git-handoff 与对应 worktree 目录均已安全清理完毕，无残留未跟踪文件，可直接放手结束本会话。',
    ].join('\n');

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        distillStarted = true;
        return { text: await distillGate.promise };
      }
      if (req.input.includes('259c5ac')) {
        req.onEvent?.({
          type: 'tool.started',
          runId: 'run_s32',
          sessionId: req.sessionId,
          sequence: 1,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_push',
          toolName: 'run_command',
          title: 'git push origin 259c5ac:refs/heads/main',
        });
        req.onEvent?.({
          type: 'tool.completed',
          runId: 'run_s32',
          sessionId: req.sessionId,
          sequence: 2,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_push',
          toolName: 'run_command',
          content: 'Everything up-to-date',
          isError: false,
        });
        return {
          text: turn2Reply,
          thinking: 'Target commit is already present upstream via concurrent updates',
        };
      }
      return { text: '首轮提交与合入已完成，如需推送请确认。' };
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
        await ctrl.handleSubmit('$main style orchestrator');

        // 1. Launch S-1 in background from Main Session and let Turn 1 complete
        await ctrl.handleSubmit('$ship 修复交付门禁');
        await app.workSessionRunner.waitForSessions(['S-1']);

        // 2. Visit S-1 once so feedCacheBySessionId holds Turn 1, then return to Main Session
        await ctrl.handleSubmit('$session use S-1');
        term.sendInput('\x18');

        // 3. Dispatch follow-up from Main Session; Turn 2 persists to SQLite, then pauses inside LLM distillation
        await ctrl.handleSubmit('$session reply S-1 把 259c5ac 也推送到 origin/main');
        await waitFor(() => distillStarted);

        const s1 = app.workSessions.getWorkSession('S-1');
        // Verify SQLite already has the Turn 2 assistant reply while activeRuns STILL holds the finished run
        const storedMsgs = app.chat.listMessages(s1.transcriptSessionId);
        expect(storedMsgs.some((m) => m.role === 'assistant' && m.content.includes('已核对并同步'))).toBe(
          true,
        );
        const liveView = app.workSessionRunner.getLiveView(s1.id);
        expect(liveView).toBeDefined();
        expect(liveView!.stream.status).toBe('done');

        // 4. Enter S-1 right inside the post-turn distillation window (the exact P-32 case!)
        await ctrl.handleSubmit('$session use S-1');
        const enteredPlain = feedText(ctrl);

        // User prompt and assistant reply must each appear ONCE — never duplicated!
        const userMatches = enteredPlain.match(/把 259c5ac 也推送到 origin\/main/gu) ?? [];
        const replyMatches = enteredPlain.match(/已核对并同步：259c5ac/gu) ?? [];
        expect(userMatches).toHaveLength(1);
        expect(replyMatches).toHaveLength(1);
        // Upgraded in-place with richer live stream metadata (compact tool summary + real agent label, not plain assistant)
        expect(enteredPlain).toContain('已完成 1 步操作 · Ctrl+O 展开明细');
        expect(enteredPlain).not.toContain('run_command');
        expect(enteredPlain).toContain('native:openai@gpt-4o');
        // Expanding via Ctrl+O reveals the raw tool card from the upgraded live stream
        term.sendInput('\x0f');
        expect(feedText(ctrl)).toContain('run_command');
        term.sendInput('\x0f');
        // Feed must NOT claim an active streaming Esc-pausable stream below; MissionStrip shows distillation note
        expect(enteredPlain).not.toContain('Live background stream attached below (Esc pauses');
        expect(enteredPlain).not.toContain('Entered session S-1:');
        const stripDuringDistill = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
        expect(stripDuringDistill).toContain('整理人话汇报中…');

        // 5. Complete distillation, round-trip to Main Session and back -> still single copy
        distillGate.resolve(
          JSON.stringify({
            headline: '259c5ac 已在远端同步，S-1 已完结',
            conclusion: '远端已同步，会话完结。',
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        );
        await app.workSessionRunner.waitForSessions(['S-1']);
        term.sendInput('\x18');
        await ctrl.handleSubmit('$session use S-1');
        const reenteredPlain = feedText(ctrl);
        expect(reenteredPlain.match(/把 259c5ac 也推送到 origin\/main/gu) ?? []).toHaveLength(1);
        expect(reenteredPlain.match(/已核对并同步：259c5ac/gu) ?? []).toHaveLength(1);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});

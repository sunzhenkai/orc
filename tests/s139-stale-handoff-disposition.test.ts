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
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { ORC_DECISION_MARKER, type SessionHandoffView } from '../src/domain/types.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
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
        runId: `run_${Date.now()}`,
        sessionId: request.sessionId,
        text: out.text,
        thinking: out.thinking ?? '',
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0, inputTokens: 16, outputTokens: 16, totalTokens: 32 },
      },
      warnings: [],
    };
  }

  listDescriptors() {
    return [];
  }
  async discoverLocalAcpAgents() {
    return [];
  }
  async probe() {
    return { ok: true, kind: 'native' as const, message: 'ok' };
  }
  async probeAcpModels() {
    return { availableModels: [], source: 'none' as const };
  }
  async closeSession(): Promise<void> {}
  async closeAll(): Promise<void> {}
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 132, rows = 36) {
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
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function seedProvider(app: OrcApp): void {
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

function makeHandoffFixture(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2026-12-29T08:00:00.000Z';
  return {
    id: 'hof_v1',
    domainId: 'dom_1',
    workSessionId: 'wses_s139',
    sessionCode: 'S-139',
    sessionTitle: '验证陈旧 handoff 替换重置',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '第一轮完成：请二选一',
    summaryMarkdown: [
      '**结论**：第一轮分析已完成。',
      '',
      '**关键产出**：',
      ...Array.from({ length: 28 }, (_, i) => `- 第一轮详细条目 ${i + 1}：用于支撑滚动偏移测试`),
    ].join('\n'),
    artifacts: [],
    followUpHint: '请选择第一轮选项',
    quickActions: [
      { id: '1', label: '第一轮选项 A', kind: 'reply', prompt: '执行第一轮选项 A', recommended: true },
      { id: '2', label: '第一轮选项 B', kind: 'reply', prompt: '执行第一轮选项 B' },
      { id: 'open', label: '进会话', kind: 'inspect' },
      { id: 'ack', label: '标已读', kind: 'dismiss' },
    ],
    summarySource: 'llm',
    deliveryState: 'pending',
    durationMs: 1200,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('S-139: Stale handoff dismissal, fresh multi-turn summary & inbox overlay reset', () => {
  it('dismisses stale pending handoff immediately on TUI task-session direct input (including during run & distill window), dispatchRunTasks, and MCP session_dispatch', async () => {
    const dir = await makeTempDir('orc-s139-e2e-dismiss-');
    const turn2RunGate = new Deferred<string>();
    const turn2DistillGate = new Deferred<string>();
    const runTasksGate = new Deferred<string>();
    const mcpDispatchGate = new Deferred<string>();

    let turn2RunStarted = false;
    let turn2DistillStarted = false;
    let runTasksStarted = false;
    let mcpDispatchStarted = false;

    const turn1Reply = [
      '第一轮分析已完成，已全面排查现有架构边界、历史依赖、接口兼容性以及跨模块回归风险，目前存在两个互斥方案需要您拍板确认：',
      '- [1] (推荐) 选项 A：仅修复后端逻辑并补充回归测试，改动面小、风险低，能够快速收敛并在本轮完成全量单测与类型检查验证后直接交付。',
      '- [2] 选项 B：前后端一并重构状态管理、数据流订阅与展示层组件，改动范围覆盖多个子模块，需要更长的联调周期与全链路端到端回归测试。',
      '补充核对：当前工作区保持干净，暂未写入任何代码变更或新增外部依赖，已核查所有调用方与历史单测基线，两种方案的回滚路径均明确可控。',
      '以上背景、改动面与影响范围均已核对完毕，请回复 1 或 2 以决定后续落地方向，或直接补充新的约束条件以便进入下一阶段实施。',
    ].join('\n');

    const turn2Reply = [
      '已按第二轮新方向完成纯文档收敛更新：补充了接口契约说明、删除了过时章节、统一了错误码与状态迁移描述，并逐一核对了全部引用链接、字段定义、参数约束与示例代码，确保文档与当前代码实现完全对齐且无任何歧义。',
      '本轮严格遵守范围限制，未改动任何业务代码、测试配置或运行时依赖，现有单元测试、集成测试与 TypeScript 类型检查均不受任何影响，同时已清理临时检查产物，文档侧内容已全部就绪并可随时对外发布生效。',
      '请确认是否直接发布新版文档，或者需要我再补充一节从旧版本升级的迁移指引、灰度切换步骤与常见问题排查清单，以便外部读者与上下游调用方更顺畅地完成接入、联调与切换验收。',
    ].join('\n');

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        if (req.input.includes('第一轮分析已完成')) {
          return {
            text: JSON.stringify({
              headline: '第一轮分析完成，待在选项 A/B 间拍板',
              conclusion: '已完成初步分析，请在选项 A 与选项 B 间决策。',
              dispositions: [
                { target: '方案选择', tag: '待二选一', action: '① 选项 A 仅修后端；② 选项 B 全栈重构' },
              ],
              outputs: [],
              nextStep: '请确认选择选项 A 还是选项 B。',
              quickActions: [
                { label: '选选项 A（仅修后端）', prompt: '选择选项 A，仅修复后端', recommended: true },
                { label: '选选项 B（前后端重构）', prompt: '选择选项 B，前后端一并重构' },
              ],
            }),
          };
        }
        if (req.input.includes('纯文档收敛更新')) {
          turn2DistillStarted = true;
          return { text: await turn2DistillGate.promise };
        }
        return {
          text: JSON.stringify({
            headline: '后续轮次完成',
            conclusion: '最新一轮执行已完成。',
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '' };
      }

      if (req.input.includes('子任务 T-EXEC')) {
        runTasksStarted = true;
        return { text: await runTasksGate.promise };
      }
      if (req.input.includes('首轮诊断请求')) {
        return { text: turn1Reply };
      }
      if (req.input.includes('第二轮只改文档')) {
        turn2RunStarted = true;
        return { text: await turn2RunGate.promise };
      }
      if (req.input.includes('MCP 第三轮追问')) {
        mcpDispatchStarted = true;
        return { text: await mcpDispatchGate.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvider(app);

    const term = new MemoryTerminal(132, 36);
    const ctrl = new OrcTuiController(app, {
      cwd: dir,
      terminal: term,
      autoSummaryOnFinish: false,
    });
    try {
      void ctrl.run();
      await ctrl.handleSubmit('$main style orchestrator');

      // 1. Turn 1 finishes and creates pending handoff with Option A/B
      await ctrl.handleSubmit('首轮诊断请求：帮我评估方案');
      await app.workSessionRunner.waitForSessions(['S-1']);
      await waitFor(() => app.handoffs.listPending('personal').length === 1);

      const hof1 = app.handoffs.listPending('personal')[0]!;
      expect(hof1.headline).toContain('选项 A/B');
      expect(hof1.quickActions.map((a) => a.label).join(' ')).toContain('选项 A');
      expect(hof1.quickActions.map((a) => a.label).join(' ')).toContain('选项 B');

      // 2. Enter S-1 task session and directly type Turn 2 prompt
      await ctrl.handleSubmit('$session use S-1');
      await ctrl.handleSubmit('第二轮只改文档，不走旧方案');
      await waitFor(() => turn2RunStarted);

      // Immediately after dispatch (during Turn 2 execution): stale pending handoff MUST be gone
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      expect(ctrl.getPendingHandoffCount()).toBe(0);
      term.sendInput('\x0e'); // Ctrl+N
      if (ctrl.isInboxOverlayOpen()) {
        const rendered = stripAnsi(ctrl.getInboxOverlay()!.render(124).join('\n'));
        expect(rendered).not.toContain('选项 A');
        expect(rendered).not.toContain('选项 B');
      } else {
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
      }

      // 3. Finish Turn 2 execution, hold inside LLM distillation delay window
      turn2RunGate.resolve(turn2Reply);
      await waitFor(() => turn2DistillStarted);

      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      expect(ctrl.getPendingHandoffCount()).toBe(0);
      term.sendInput('\x0e'); // Ctrl+N during distill window must NOT display old Option A/B
      if (ctrl.isInboxOverlayOpen()) {
        const rendered = stripAnsi(ctrl.getInboxOverlay()!.render(124).join('\n'));
        expect(rendered).not.toContain('选项 A');
        expect(rendered).not.toContain('选项 B');
      } else {
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
      }

      // 4. Release Turn 2 distillation -> only the new Turn 2 handoff appears
      turn2DistillGate.resolve(
        JSON.stringify({
          headline: '第二轮文档已收敛，待确认发布',
          conclusion: '已按新方向完成文档更新，未改动业务代码。',
          outputs: [],
          nextStep: '请确认是否发布文档。',
          quickActions: [
            { label: '发布新版文档', prompt: '发布新版文档', recommended: true },
          ],
        }),
      );
      await app.workSessionRunner.waitForSessions(['S-1']);

      const pendingAfterTurn2 = app.handoffs.listPending('personal');
      expect(pendingAfterTurn2).toHaveLength(1);
      const hof2 = pendingAfterTurn2[0]!;
      expect(hof2.id).not.toBe(hof1.id);
      expect(hof2.headline).toContain('第二轮文档已收敛');
      expect(hof2.summaryMarkdown).not.toContain('选项 A');
      expect(hof2.quickActions.map((a) => a.label)).toContain('发布新版文档');

      // 5. dispatchRunTasks entry point also immediately dismisses pending handoff
      const s1 = app.workSessions.getWorkSession('S-1');
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: s1.id,
        key: 'T-EXEC',
        title: '子任务 T-EXEC',
        objective: '执行子任务 T-EXEC 验收',
      });
      const runTasksHandle = app.workSessionRunner.dispatchRunTasks({ sessionRef: s1.code });
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      await waitFor(() => runTasksStarted);
      runTasksGate.resolve('子任务 T-EXEC 已执行完毕。');
      await runTasksHandle.promise;
      expect(app.handoffs.listPending('personal')).toHaveLength(1);

      // 6. MCP session_dispatch entry point also immediately dismisses pending handoff
      const plugin = createWorkSessionsPlugin(app);
      const personalDomain = app.domains.resolve('personal');
      const mainSession = app.chat.getOrCreateMainSession('personal');
      const tools = plugin.createTools({
        mode: 'main',
        domainId: personalDomain.id,
        domainSlug: 'personal',
        cwd: dir,
        sessionId: mainSession.id,
        permissionMode: 'auto',
        outputMode: 'standard',
        getActiveWorkSessionId: () => undefined,
      });
      const dispatchTool = tools.find((tool) => tool.name === 'session_dispatch')!;
      const res = await dispatchTool.execute({
        sessionRef: s1.code,
        prompt: 'MCP 第三轮追问：补充巡检项',
      });
      expect(res.isError).toBe(false);
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      await waitFor(() => mcpDispatchStarted);
      mcpDispatchGate.resolve('MCP 第三轮追问已完成。');
      await app.workSessionRunner.waitForSessions([s1.code]);
      expect(app.handoffs.listPending('personal')).toHaveLength(1);
    } finally {
      ctrl.stop();
    }
  });

  it('clears stale verificationSummary on done->active reopen, prioritizes latest replyText in heuristic & LLM distill even when keyedTasks exist, and strips Usage without duplication', async () => {
    const dir = await makeTempDir('orc-s139-keyed-tasks-');
    let capturedPromptBody = '';
    let capturedSystemPrompt = '';

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        capturedPromptBody = req.input;
        capturedSystemPrompt = req.systemPrompt;
        throw new Error('Simulated handoff_distill timeout to force heuristic fallback');
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: '多轮历史任务会话',
      goal: '多轮会话验证',
      cwd: dir,
    });

    // Seed historical completed keyedTasks
    const t1 = app.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: ws.id,
      key: 'T1',
      title: '历史步骤一：扫描依赖',
      objective: '扫描项目依赖',
    });
    const t2 = app.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: ws.id,
      key: 'T2',
      title: '历史步骤二：生成旧报告',
      objective: '生成第一轮报告',
    });
    app.store.updateSessionTask(t1.id, { status: 'done', summary: '旧任务 T1 已扫描完成' });
    app.store.updateSessionTask(t2.id, { status: 'done', summary: '旧任务 T2 已输出旧方案甲/乙' });

    // Complete session with an old verificationSummary
    const completed = app.workSessions.transitionWorkSession(ws.id, 'done', {
      verificationSummary: '旧验收结论：历史阶段全部通过，采用旧方案甲。',
      actor: 'user',
    }).session;
    expect(completed.verificationSummary).toBe('旧验收结论：历史阶段全部通过，采用旧方案甲。');

    // Reopen session (done -> active without explicit verificationSummary) MUST clear stale verificationSummary
    const reopened = app.workSessions.transitionWorkSession(ws.id, 'active', {
      reason: 'Follow-up turn on completed session',
      actor: 'user',
    }).session;
    expect(reopened.status).toBe('active');
    expect(reopened.verificationSummary).toBeUndefined();
    expect(app.workSessions.getWorkSession(ws.id).verificationSummary).toBeUndefined();

    // Move to waiting for new follow-up turn reply (> 260 chars so LLM distill runs then falls back to heuristic)
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'Turn 2 finished awaiting user decision',
      actor: 'agent',
    });

    const latestReply = [
      '第二轮全新核查结果：已定位到连接池泄漏根因位于 `src/pool.ts` 的 `releaseIdle()` 未清理超时计时器，并补充了复现脚本。',
      '与历史第一轮的依赖扫描无关，现在需要您选择本次修复范围以便继续落地：',
      '- [1] (推荐) 仅最小修复 releaseIdle 计时器清理并补单测',
      '- [2] 同步增加连接池指标上报与告警阈值配置',
      '补充说明：当前工作区干净，两种方案均可在 10 分钟内完成验证并交付。',
    ].join('\n');

    const hof = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: latestReply,
      durationMs: 1500,
    });

    expect(hof).toBeDefined();
    expect(hof!.summarySource).toBe('heuristic');

    // Verify tryDistillWithLlm prompt puts latest reply BEFORE historical keyedTasks and states rule
    expect(capturedPromptBody).toContain('本轮最新回复原文节选');
    expect(capturedPromptBody).toContain('会话内任务列表（仅作背景参考');
    expect(capturedPromptBody.indexOf('本轮最新回复原文节选')).toBeLessThan(
      capturedPromptBody.indexOf('会话内任务列表（仅作背景参考'),
    );
    expect(capturedSystemPrompt).toContain('本轮最新回复原文');

    // Heuristic summary MUST reflect latest replyText, NOT old verificationSummary or "已完成 2/2 个子任务"
    expect(hof!.headline).toContain('连接池泄漏根因');
    expect(hof!.headline).not.toContain('旧验收结论');
    expect(hof!.headline).not.toContain('已完成 2/2 个子任务');
    expect(hof!.summaryMarkdown).toContain('releaseIdle()');
    expect(hof!.summaryMarkdown).not.toContain('旧验收结论');
    expect(hof!.summaryMarkdown).not.toContain('已完成 2/2 个子任务');
    // Historical keyedTasks remain in outputs as supplement
    expect(hof!.summaryMarkdown).toContain('[T1] 历史步骤一：扫描依赖');
    expect(hof!.summaryMarkdown).toContain('[T2] 历史步骤二：生成旧报告');
    // Quick actions extracted from latest replyText
    const replyLabels = hof!.quickActions.filter((a) => a.kind === 'reply').map((a) => a.label);
    expect(replyLabels.some((l) => l.includes('releaseIdle'))).toBe(true);
    expect(replyLabels.some((l) => l.includes('连接池指标'))).toBe(true);

    // Also verify outcome === 'done' with keyedTasks strips Usage from **结论** to avoid duplication
    app.workSessions.transitionWorkSession(ws.id, 'done', {
      verificationSummary: '第二轮修复已验证通过',
      actor: 'agent',
    });
    const doneReplyWithUsage = [
      '已完成 `releaseIdle()` 计时器清理修复，并新增环境变量开关支持调试输出，全部回归测试均已通过，无残留未提交改动，可以放心交付使用。',
      '其余历史模块保持不变，仅补充了新开关的 CLI 使用方式与默认回退行为，方便后续在线排查连接池状态与定位泄漏。',
      '',
      '## Usage',
      '- 启动时设置 `ORC_POOL_DEBUG=1` 可输出空闲连接回收日志',
      '- 执行 `orc doctor --pool` 查看当前连接池统计信息',
    ].join('\n');

    const doneHof = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: doneReplyWithUsage,
      durationMs: 900,
    });
    expect(doneHof).toBeDefined();
    expect(doneHof!.summarySource).toBe('heuristic');
    expect(doneHof!.summaryMarkdown).toContain('**Usage**：');
    const conclusionPart = doneHof!.summaryMarkdown.split('**Usage**：')[0]!;
    const usagePart = doneHof!.summaryMarkdown.split('**Usage**：')[1]!;
    expect(conclusionPart).toContain('releaseIdle()');
    expect(conclusionPart).not.toContain('ORC_POOL_DEBUG=1');
    expect(usagePart).toContain('ORC_POOL_DEBUG=1');
    expect(usagePart).toContain('orc doctor --pool');
  });

  it('resets detail scroll, viewMode, multiselect replies, feedback & recommended action and fires onSelectionChanged while preserving draft when updateData replaces handoff.id for the same session', () => {
    const hofV1 = makeHandoffFixture({ id: 'hof_v1' });
    const selectionChanges: Array<string | undefined> = [];
    const actions: TaskInboxAction[] = [];

    const fullReplyV1 = [
      '第一轮完整回复正文：包含与简报不同的补充细节。',
      ...Array.from({ length: 28 }, (_, i) => `- 完整回复行 ${i + 1}`),
    ].join('\n');

    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        busy: false,
        handoffs: [hofV1],
        fullReplyByWorkSessionId: new Map([[hofV1.workSessionId, fullReplyV1]]),
      },
      (action) => actions.push(action),
      () => {},
      {
        onSelectionChanged: (selected) => selectionChanges.push(selected?.id),
      },
    );
    overlay.focused = true;
    overlay.setMaxHeightProvider(() => 24);
    overlay.render(120);

    // 1. Accumulate UI state on hof_v1: draft, scroll offset, full viewMode, feedback, multiselect & non-recommended action index
    overlay.getComposerEditor().setText('未提交的追问草稿');
    overlay.setFeedback({ level: 'info', message: '旧反馈提示' });
    // Scroll detail down using PgDn (\x1b[6~)
    overlay.handleInput('\x1b[6~');
    expect(overlay.getDetailScrollOffset()).toBeGreaterThan(0);
    // Switch viewMode to 'full' using Ctrl+O (\x0f)
    overlay.handleInput('\x0f');
    expect(overlay.getViewMode()).toBe('full');
    // Switch focus to actions via Shift+Tab (\x1b[Z) since composer has draft; recommended option '1' is pre-selected.
    // Move right to index 1 ('2') and check it via Space (' ') so user has custom multi-select state ['1', '2'].
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);
    overlay.handleInput('\x1b[Z');
    overlay.handleInput('\x1b[C');
    overlay.handleInput(' ');
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '2']);
    expect(overlay.getSelectedActionIndex()).toBe(1);

    selectionChanges.length = 0;

    // 2. Same workSessionId receives a brand new handoff.id (hof_v2) whose recommended action is at index 1 ('2')
    const hofV2 = makeHandoffFixture({
      id: 'hof_v2',
      headline: '第二轮完成：请按新选项继续',
      summaryMarkdown: '**结论**：第二轮已完成。',
      quickActions: [
        { id: '1', label: '第二轮选项 X', kind: 'reply', prompt: '执行第二轮选项 X' },
        { id: '2', label: '第二轮选项 Y', kind: 'reply', prompt: '执行第二轮选项 Y', recommended: true },
        { id: 'open', label: '进会话', kind: 'inspect' },
      ],
    });
    const fullReplyV2 = '第二轮完整回复内容：与第二轮简报不同的详细补充。';

    overlay.updateData({
      domainSlug: 'personal',
      busy: false,
      handoffs: [hofV2],
      fullReplyByWorkSessionId: new Map([[hofV2.workSessionId, fullReplyV2]]),
    });

    expect(overlay.getSelectedHandoff()?.id).toBe('hof_v2');
    expect(overlay.getDetailScrollOffset()).toBe(0);
    expect(overlay.getViewMode()).toBe('summary');
    expect(overlay.getSelectedReplyIds()).toEqual(['2']);
    expect(overlay.getFeedback()).toBeUndefined();
    expect(overlay.getSelectedActionIndex()).toBe(1);
    expect(selectionChanges).toEqual(['hof_v2']);
    // Uncommitted draft for the same session MUST be preserved
    expect(overlay.getComposerEditor().getText()).toBe('未提交的追问草稿');

    // 3. Same handoff.id refreshed (metadata update only) keeps scroll/viewMode & user-edited selectedReplyIds and does not re-trigger onSelectionChanged
    selectionChanges.length = 0;
    overlay.render(120);
    overlay.handleInput('\x0f'); // switch to full
    overlay.handleInput('\x1b[D'); // move left to '1'
    overlay.handleInput(' '); // user toggles '1' on -> ['2', '1']
    expect(overlay.getViewMode()).toBe('full');
    expect(overlay.getSelectedReplyIds()).toEqual(['2', '1']);
    overlay.updateData({
      domainSlug: 'personal',
      busy: false,
      handoffs: [{ ...hofV2, digestedSessionId: 'ses_main_1' }],
      fullReplyByWorkSessionId: new Map([[hofV2.workSessionId, fullReplyV2]]),
    });
    expect(overlay.getViewMode()).toBe('full');
    expect(overlay.getSelectedReplyIds()).toEqual(['2', '1']);
    expect(selectionChanges).toEqual([]);
    expect(actions).toHaveLength(0);
  });
});

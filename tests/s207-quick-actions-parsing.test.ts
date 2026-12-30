import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  classifyHandoffInterruptLevel,
  extractReplyQuickActionsFromDispositionSection,
  extractReplyQuickActionsFromDispositions,
  extractReplyQuickActionsFromText,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import type { SessionHandoffView } from '../src/domain/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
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

function makeWaitingHandoff(overrides: Partial<SessionHandoffView>): SessionHandoffView {
  const now = '2026-12-31T03:00:00.000Z';
  return {
    id: 'hof_s207_fixture',
    domainId: 'dom_personal',
    workSessionId: 'wses_s207',
    sessionCode: 'S-206',
    sessionTitle: 'DemoApp #373',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '待选择处理方式',
    summaryMarkdown: '**结论**：已完成排查，请确认处理方式。',
    artifacts: [],
    quickActions: [
      { id: 'done', label: '验收完成', kind: 'complete', recommended: true },
      { id: 'open', label: '进会话', kind: 'inspect' },
      { id: 'ack', label: '标已读', kind: 'dismiss' },
      { id: 'cancel', label: '取消', kind: 'cancel' },
    ],
    summarySource: 'llm',
    deliveryState: 'pending',
    durationMs: 1200,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('S-207: Quick Actions parsing, circled-number splitting, and priority guards', () => {
  it('Case 1a: normalizes backtick-wrapped and bold-wrapped numbered markers in standalone and inline lists', () => {
    const backtickGrouped = [
      '请确认下一步处理方式：',
      '- `[1] (推荐)` 立即处理',
      '- `[2]` 补充调研后再决定',
      '- `[3]` 先输出改动影响清单',
    ].join('\n');
    const extractedA = extractReplyQuickActionsFromText(backtickGrouped);
    expect(extractedA).toHaveLength(3);
    expect(extractedA.map((a) => ({ id: a.id, label: a.label, recommended: a.recommended }))).toEqual([
      { id: '1', label: '立即处理', recommended: true },
      { id: '2', label: '补充调研后再决定', recommended: undefined },
      { id: '3', label: '先输出改动影响清单', recommended: undefined },
    ]);

    const backtickSeparateRec = [
      '- `[1]` (推荐) 立即处理',
      '- `[2]` 先跑一次全量回归',
      '- `[3]` 输出最小修复方案',
    ].join('\n');
    const extractedB = extractReplyQuickActionsFromText(backtickSeparateRec);
    expect(extractedB).toHaveLength(3);
    expect(extractedB[0]).toMatchObject({ id: '1', label: '立即处理', recommended: true });

    const boldWrapped = [
      '**[1] (推荐)** 立即处理',
      '**[2]** 补充调研后再决定',
      '**[3]** 先输出改动影响清单',
    ].join('\n');
    const extractedC = extractReplyQuickActionsFromText(boldWrapped);
    expect(extractedC).toHaveLength(3);
    expect(extractedC[0]).toMatchObject({ id: '1', label: '立即处理', recommended: true });

    // Inline backtick-wrapped `[1] (推荐)` / `① (推荐)`
    const inlineBacktick =
      '请选择 `[1] (推荐)` 立即处理、`[2]` 补充调研或 `[3]` 先看改动清单。';
    const extractedInline = extractReplyQuickActionsFromText(inlineBacktick);
    expect(extractedInline.map((a) => ({ id: a.id, label: a.label, recommended: a.recommended }))).toEqual([
      { id: '1', label: '立即处理', recommended: true },
      { id: '2', label: '补充调研', recommended: undefined },
      { id: '3', label: '先看改动清单', recommended: undefined },
    ]);

    // Standalone circled numerals (one per line)
    const standaloneCircled = [
      '① 立即处理（推荐）',
      '② 补充调研后再决定',
      '③ 先输出改动清单',
    ].join('\n');
    const extractedCircled = extractReplyQuickActionsFromText(standaloneCircled);
    expect(extractedCircled.map((a) => ({ id: a.id, label: a.label, recommended: a.recommended }))).toEqual([
      { id: '1', label: '立即处理', recommended: true },
      { id: '2', label: '补充调研后再决定', recommended: undefined },
      { id: '3', label: '先输出改动清单', recommended: undefined },
    ]);
  });

  it('Case 1b: splits single-item ①②③ dispositions in structured array, rendered section, and read-time recovery without falling back to 验收完成', () => {
    // 1. All 3 options actionable
    const threeActionable = extractReplyQuickActionsFromDispositions([
      {
        target: '处理方式',
        tag: '待选择',
        action: '① 立即处理（推荐） ② 补充调研后再决定 ③ 先输出改动影响清单',
      },
    ]);
    expect(threeActionable.map((a) => ({ id: a.id, label: a.label, recommended: a.recommended }))).toEqual([
      { id: '1', label: '立即处理', recommended: true },
      { id: '2', label: '补充调研后再决定', recommended: undefined },
      { id: '3', label: '先输出改动影响清单', recommended: undefined },
    ]);

    // 2. Literal S-206 Case 1b shape (`暂不处理` is filtered by placeholder guard while actionable options survive)
    const literalStructured = extractReplyQuickActionsFromDispositions([
      {
        target: '处理方式',
        tag: '待选择',
        action: '① 立即处理（推荐） ② 稍后处理 ③ 暂不处理',
      },
    ]);
    expect(literalStructured.map((a) => ({ id: a.id, label: a.label, recommended: a.recommended }))).toEqual([
      { id: '1', label: '立即处理', recommended: true },
      { id: '2', label: '稍后处理', recommended: undefined },
    ]);

    // 3. Rendered markdown Dispositions section
    const renderedSummary = [
      '**结论**：已完成问题定位，请选择处理方式。',
      '',
      '**处置方案**：',
      '- **处理方式** [待选择]：① 立即处理（推荐） ② 稍后处理 ③ 暂不处理',
    ].join('\n');
    const fromSection = extractReplyQuickActionsFromDispositionSection(renderedSummary);
    expect(fromSection.map((a) => ({ id: a.id, label: a.label, recommended: a.recommended }))).toEqual([
      { id: '1', label: '立即处理', recommended: true },
      { id: '2', label: '稍后处理', recommended: undefined },
    ]);

    // 4. Read-time recovery on persisted waiting handoff that previously fell back to `验收完成`
    const persisted = makeWaitingHandoff({ summaryMarkdown: renderedSummary });
    const effective = resolveEffectiveQuickActions(persisted);
    expect(effective[0]).toMatchObject({ id: '1', kind: 'reply', label: '立即处理', recommended: true });
    expect(effective[1]).toMatchObject({ id: '2', kind: 'reply', label: '稍后处理' });
    expect(effective.find((a) => a.id === 'done')?.recommended).toBeUndefined();

    // 5. Missing tag and leading prefix `选择：` / `选项：` / `方案：`
    const missingTag = extractReplyQuickActionsFromDispositions([
      { action: '选择：① 仅修后端（推荐） ② 全栈重构' },
    ]);
    expect(missingTag.map((a) => ({ id: a.id, label: a.label, recommended: a.recommended }))).toEqual([
      { id: '1', label: '仅修后端', recommended: true },
      { id: '2', label: '全栈重构', recommended: undefined },
    ]);
  });

  it('Case 2: prevents 4-item numbered plan from overriding [1]/[2]/[3] and ①②③ choices across text, disposition, and full distillation pipelines', async () => {
    const s206RawReply = [
      '已完成 orc 现状调研，形成 4 个改动面的实施方案：',
      '1. 角色模型与服务：扩展 role fallbacks 数组并支持有序回退配置',
      '2. 会话粘滞运行态：记录当前会话生效 provider/model，避免轮次抖动',
      '3. Failover 与 Auto-Pause：配额耗尽按序切换，全耗尽时自动暂停等待恢复',
      '4. CLI / TUI / Settings Hub / Control：同步透出粘滞状态与降级轨迹',
      '',
      '当前仅完成调研与方案设计，未修改代码。',
      '请选择 [1] 批准开工、[2] 调整方案细节或 [3] 暂缓实施',
    ].join('\n');

    // 1. Raw reply extraction picks inline [1]/[2]/[3], NEVER the 4 numbered plan items
    const fromRaw = extractReplyQuickActionsFromText(s206RawReply);
    expect(fromRaw.map((a) => a.label)).toEqual(['批准开工', '调整方案细节']);
    for (const action of fromRaw) {
      expect(action.label).not.toContain('角色模型');
      expect(action.label).not.toContain('会话粘滞');
      expect(action.label).not.toContain('Failover');
      expect(action.label).not.toContain('Settings Hub');
    }

    // 2. When 3rd choice is actionable, all 3 real choices are preserved (never the 4 plan items)
    const s206ThreeActionable = s206RawReply.replace(
      '或 [3] 暂缓实施',
      '或 [3] 先输出最小 PoC 验证',
    );
    expect(extractReplyQuickActionsFromText(s206ThreeActionable).map((a) => a.label)).toEqual([
      '批准开工',
      '调整方案细节',
      '先输出最小 PoC 验证',
    ]);

    // 3. Even WITHOUT inline [1]/[2]/[3], a 4-item numbered plan + `实施方案`/`请确认` must NOT become Quick Actions
    const planOnlyReply = [
      '已完成 orc 现状调研，形成 4 个改动面的实施方案：',
      '1. 角色模型与服务：扩展 role fallbacks 数组',
      '2. 会话粘滞运行态：记录当前会话生效模型',
      '3. Failover 与 Auto-Pause：配额耗尽按序切换',
      '4. CLI / TUI / Settings Hub / Control：同步展示状态',
      '',
      '请确认是否同意按该方案推进。',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(planOnlyReply)).toEqual([]);

    // 4. Structured & rendered single `待拍板` disposition with `方案：① ... ② ... ③ ...`
    const s206Disposition = {
      target: '方案',
      tag: '待拍板',
      action: '方案：① 批准方案并开工 ② 调整方案细节 ③ 暂缓实施（保持 planning）',
    };
    expect(extractReplyQuickActionsFromDispositions([s206Disposition]).map((a) => a.label)).toEqual([
      '批准方案并开工',
      '调整方案细节',
    ]);

    const s206Rendered = [
      '**结论**：已完成 orc 现状调研，形成 4 个改动面的实施方案。',
      '',
      '**处置方案**：',
      '- **方案** [待拍板]：方案：① 批准方案并开工 ② 调整方案细节 ③ 暂缓实施（保持 planning）',
      '',
      '**需关注与下一步**：请选择 [1] 批准开工、[2] 调整方案细节或 [3] 暂缓实施',
    ].join('\n');
    expect(extractReplyQuickActionsFromDispositionSection(s206Rendered).map((a) => a.label)).toEqual([
      '批准方案并开工',
      '调整方案细节',
    ]);

    // 5. End-to-end tryDistillWithLlm: when LLM returns quickActions: [] and empty nextStep,
    //    cleanDispositions takes precedence over raw prose numbered lists
    const dir = await makeTempDir('orc-s207-distill-');
    let capturedSystemPrompt = '';
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        capturedSystemPrompt = req.systemPrompt;
        return {
          text: JSON.stringify({
            headline: '已完成 orc 现状调研，4 个改动面方案待拍板',
            conclusion: '形成 4 个改动面的实施方案，等待确认开工。',
            dispositions: [
              {
                target: '方案',
                tag: '待拍板',
                action: '方案：① 批准方案并开工 ② 调整方案细节 ③ 先输出最小 PoC 验证',
              },
            ],
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S-206 role fallback 方案',
        goal: '调研 orc 现状并给出实施方案',
        cwd: dir,
      });
      const longS206Reply = [
        '## 现状调研',
        '已完成 orc 现状调研（覆盖 role 调度、session 粘滞状态、provider failover 与 TUI 透出），形成 4 个改动面的实施方案：',
        '',
        '## 实施方案',
        '1. 角色模型与服务：扩展 role fallbacks 数组并支持有序回退配置',
        '2. 会话粘滞运行态：记录当前会话生效 provider/model，避免轮次抖动',
        '3. Failover 与 Auto-Pause：配额耗尽按序切换，全耗尽时自动暂停等待恢复',
        '4. CLI / TUI / Settings Hub / Control：同步透出粘滞状态与降级轨迹',
        '',
        '请确认是否同意按该方案推进。',
      ].join('\n');
      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        toolCallCount: 6,
        replyText: longS206Reply,
        durationMs: 1500,
      });

      expect(handoff).toBeDefined();
      expect(handoff!.summarySource).toBe('llm');
      expect(capturedSystemPrompt).toContain('① ② ③');
      expect(capturedSystemPrompt).toContain('待拍板');
      const replyLabels = (handoff!.quickActions ?? [])
        .filter((a) => a.kind === 'reply')
        .map((a) => a.label);
      expect(replyLabels).toEqual(['批准方案并开工', '调整方案细节', '先输出最小 PoC 验证']);
    } finally {
      await app.close();
    }
  });

  it('preserves legitimate plain numbered choices with immediate choice cues while rejecting distant cues and circled-range false positives', () => {
    // Legitimate plain numbered choices with immediate `请选择` cue
    const genuinePlain = [
      '请选择以下修复策略：',
      '1. 最小修复解析器边界条件',
      '2. 统一重构全部 handoff 提取管道',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(genuinePlain).map((a) => a.label)).toEqual([
      '最小修复解析器边界条件',
      '统一重构全部 handoff 提取管道',
    ]);

    // Legitimate plain numbered choices with explicit `(推荐)` on an item
    const recommendedPlain = [
      '1. (推荐) 立即应用热修复',
      '2. 先在测试环境验证后再合并',
    ].join('\n');
    const extractedRec = extractReplyQuickActionsFromText(recommendedPlain);
    expect(extractedRec.map((a) => ({ label: a.label, recommended: a.recommended }))).toEqual([
      { label: '立即应用热修复', recommended: true },
      { label: '先在测试环境验证后再合并', recommended: undefined },
    ]);

    // Distant `请选择` far below an implementation list must NOT promote the earlier list
    const distantCue = [
      '改动概要：',
      '1. 更新 domain 类型定义',
      '2. 调整 service 调度逻辑',
      '3. 补齐集成测试',
      '',
      '以上 3 步均已完成本地验证。',
      '测试覆盖率保持在 90% 以上。',
      '构建产物校验无告警。',
      '后续如需继续，请选择新的任务目标。',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(distantCue)).toEqual([]);

    // Range / connector references with circled numbers must NOT produce bogus actions
    expect(extractReplyQuickActionsFromText('合入后按第 ① 至 ⑤ 项推进。')).toEqual([]);
    expect(extractReplyQuickActionsFromText('请确认 demo-app 选 ① 还是 ②。')).toEqual([]);

    // P1: free-text ①②③ prose or standalone bullets WITHOUT choice cue / `(推荐)` must NOT become choices
    expect(
      extractReplyQuickActionsFromText('已完成两项修复：① 修复了登录超时；② 补充了单测。'),
    ).toEqual([]);
    expect(extractReplyQuickActionsFromText('- ① 根因一\n- ② 根因二')).toEqual([]);

    // P3: Markdown reference-style link definitions must NOT be misparsed as `[1]/[2]` choices
    expect(
      extractReplyQuickActionsFromText('[1]: https://example.com\n[2]: https://example.org'),
    ).toEqual([]);
    expect(
      extractReplyQuickActionsFromText(
        '[1]: https://example.com "Docs"\n[2]: https://example.org "Spec"',
      ),
    ).toEqual([]);
  });

  it('P1/P2/P3 remediation: protects done sessions with ①② prose from L2 escalation, prioritizes trailing choices cleanly, and recovers waiting followUpHint choices', async () => {
    // 1. P2 Priority: earlier standalone ①② root causes + trailing inline [1]/[2] picks [1]/[2]
    const earlierCircledWithTrailingBracket = [
      '- ① 根因一',
      '- ② 根因二',
      '',
      '请选择 [1] 立即修复 或 [2] 先出影响清单',
    ].join('\n');
    expect(
      extractReplyQuickActionsFromText(earlierCircledWithTrailingBracket).map((a) => a.label),
    ).toEqual(['立即修复', '先出影响清单']);

    // 2. P2 Priority: earlier `1)/2)` prose mentioning `原方案` + trailing cued `1./2.` picks trailing `1./2.`
    const earlierInlineWithTrailingStandalone = [
      '原方案存在两处缺陷：1) 配置缺失；2) 缓存过期。',
      '',
      '请选择以下修复策略：',
      '1. 最小修复配置校验',
      '2. 统一重构缓存刷新',
    ].join('\n');
    expect(
      extractReplyQuickActionsFromText(earlierInlineWithTrailingStandalone).map((a) => a.label),
    ).toEqual(['最小修复配置校验', '统一重构缓存刷新']);

    // 3. P2 Read-time recovery: waiting handoff WITHOUT **处置方案**, only followUpHint with backtick/inline choices
    const waitingHintOnly = makeWaitingHandoff({
      summaryMarkdown: '**结论**：排查已完成，等待你选择后续动作。',
      followUpHint: '请选择 `[1] (推荐)` 立即修复 或 `[2]` 先输出影响清单。',
    });
    const recoveredWaiting = resolveEffectiveQuickActions(waitingHintOnly);
    expect(
      recoveredWaiting
        .filter((a) => a.kind === 'reply')
        .map((a) => ({ id: a.id, label: a.label, recommended: a.recommended })),
    ).toEqual([
      { id: '1', label: '立即修复', recommended: true },
      { id: '2', label: '先输出影响清单', recommended: undefined },
    ]);
    expect(recoveredWaiting.find((a) => a.id === 'done')?.recommended).toBeUndefined();

    // 4. P1 E2E Negative: done session whose rawReply contains ① ... ② ... summary points
    //    must NOT attach $1/$2, steal `ack` recommended, or escalate interrupt tier to L2
    const dir = await makeTempDir('orc-s207-done-circled-prose-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '已完成两项登录与单测修复',
            conclusion: '已完成登录超时修复并补齐单测，全部检查通过。',
            dispositions: [],
            outputs: ['修复登录超时', '补充单元测试'],
            nextStep: '',
            quickActions: [],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: '修复登录超时并补单测',
        goal: '修复登录超时并补齐单测',
        cwd: dir,
      });
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'All checks passed',
        actor: 'agent',
      });

      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        toolCallCount: 5,
        replyText: [
          '## 修复总结',
          '已完成两项修复：① 修复了登录超时；② 补充了单测。',
          '',
          '## 根因说明',
          '- ① 根因一：会话续期超时阈值过短',
          '- ② 根因二：边界分支缺少回归测试覆盖',
        ].join('\n'),
        durationMs: 1200,
      });

      expect(handoff).toBeDefined();
      expect(handoff!.outcome).toBe('done');
      expect(handoff!.summarySource).toBe('llm');
      expect((handoff!.quickActions ?? []).filter((a) => a.kind === 'reply')).toEqual([]);
      expect(handoff!.quickActions?.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap']);
      expect(handoff!.quickActions?.find((a) => a.id === 'ack')?.recommended).toBe(true);
      expect(classifyHandoffInterruptLevel(handoff!)).toBe('L1');
    } finally {
      await app.close();
    }
  });

  it('buildHeuristicSummary consults structured dispositions cleanly without losing explicit choices', async () => {
    const dir = await makeTempDir('orc-s207-heuristic-');
    const failingBridge = new FakeBridge(async () => {
      throw new Error('Force heuristic summary fallback');
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: failingBridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Heuristic disposition recovery',
        goal: '盘点异常仓并给出处置方案',
        cwd: dir,
      });

      const structuredText = [
        '**结论**：扫描 20 个仓库，发现 2 个 dirty 仓库需要处置。',
        '',
        '**处置方案**：',
        '- **solo-skills (dirty 2)** [建议保留提交]：先 `git stash -u` 拉取后提交推送',
        '- **demo-invest (dirty 1)** [建议丢弃]：直接清理 `uv.lock` 并 `git pull --ff-only`',
      ].join('\n');

      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        toolCallCount: 4,
        replyText: structuredText,
        durationMs: 900,
      });

      expect(handoff).toBeDefined();
      expect(handoff!.summarySource).toBe('heuristic');
      const replies = (handoff!.quickActions ?? []).filter((a) => a.kind === 'reply');
      expect(replies).toHaveLength(2);
      expect(replies[0]!.label).toContain('solo-skills');
      expect(replies[1]!.label).toContain('demo-invest');
    } finally {
      await app.close();
    }
  });
});

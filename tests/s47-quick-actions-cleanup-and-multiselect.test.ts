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
import { t } from '../src/i18n/index.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  buildQuickActionsForHandoff,
  composeQuickReplySubmission,
  extractReplyQuickActionsFromText,
  isPlaceholderQuickReplyAction,
  parseQuickActionSelectionSpec,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import type { SessionHandoffView, SessionQuickAction } from '../src/domain/types.js';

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

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 140, rows = 38) {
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  describeState?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      const detail = describeState ? `: ${describeState()}` : '';
      throw new Error(`Timed out waiting for condition${detail}`);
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
}

function feedText(ctrl: OrcTuiController, width = 128): string {
  return ctrl.feed.render(width).map(stripAnsi).join('\n');
}

describe('Slice 47: Quick Actions Placeholder Cleanup & Multi-Select Dispositions', () => {
  it('filters useless no-op, deferral, user-self, duplicate-system, and fill-in-the-blank placeholder reply actions while preserving real actions with negation clauses', () => {
    const uselessSamples: ReadonlyArray<{ label: string; prompt: string }> = [
      { label: '暂不推送', prompt: '先不推送，保留本地提交，我稍后再决定' },
      { label: '暂不推送', prompt: '选 2：暂不推送，仅保留本地 main 与已构建生效状态' },
      { label: '先不提交', prompt: '暂时不要提交，保留工作区改动，我先验证一下' },
      { label: '保留现状不提交', prompt: '暂时不做提交，保留工作区改动' },
      { label: '保持现状', prompt: '保持现状即可，不需要调整侧边栏的复杂度标签。' },
      { label: '两处都先不动', prompt: '这两处并发改动都先保留在工作区，不要提交，本任务结束。' },
      { label: '先只保留不动', prompt: '剩余两个 worktree 先保留不清理，直接结束本任务并给出最终报告。' },
      { label: '保留分支', prompt: '分支先保留，不用再处理，任务结束。' },
      { label: '我先本地预览再说', prompt: '我先本地预览两个站点，暂不提交，等我反馈。' },
      { label: '调整标签样式或文案', prompt: '我想调整侧边栏复杂度标签的样式，具体期望是：…' },
      { label: '我提供截图路径', prompt: '$policy gate=none，Mela 截图路径如下（浅/深色），请按实图接入：' },
      { label: '指定目标路径', prompt: '请把产物输出到 <请填写路径>' },
      { label: '确认并结束本轮', prompt: '确认 68 仓结果无误，本轮关闭，无需额外操作。' },
      { label: '确认结果', prompt: '已确认安装脚本与文档无误，本轮任务结束。' },
      { label: '暂不补压测', prompt: '暂不补压测，直接验收完成' },
      { label: '其他', prompt: '其他自定义处理方式' },
      { label: '选项 1', prompt: '选 1：选项 1' },
    ];
    for (const sample of uselessSamples) {
      expect(isPlaceholderQuickReplyAction(sample), `Expected placeholder: ${sample.label} => ${sample.prompt}`).toBe(true);
    }

    const genuineSamples: ReadonlyArray<{ label: string; prompt: string }> = [
      { label: '仅批量 commit', prompt: '确认 diff 无误，请对 68 个仓库执行批量 commit，暂不 push' },
      { label: '先仅输出诊断报告', prompt: '先仅输出诊断报告暂不修改代码' },
      { label: '暂缓，说明风险', prompt: '暂缓发版，请先说明本次镜像构建与三节点回滚的具体风险点。' },
      { label: '先看改动清单', prompt: '先给我看各仓库改动文件清单（diff 摘要），我再决定是否提交' },
      { label: '先落位占位图', prompt: '$policy gate=none 后先落位 Mela 预览组件与占位槽位，截图我稍后给。' },
      { label: '选方案 1', prompt: '选方案 1：新增「桌面应用」分类 + 标准器物志完整入簿。' },
      { label: '清理剩下两个 worktree', prompt: '把剩余两个已合入的 worktree 清理掉，本地分支保留。' },
      { label: '只提交不推送', prompt: '请只做本地 commit，暂不 push' },
      { label: '评估排除仓', prompt: '请评估那 13 个排除仓是否也需要切换为 MITNC 1.1，并给出建议。' },
      { label: '授权提交推送两仓', prompt: '确认效果，请对 orc 与 demo-site 的本次改动执行 commit 并 push。' },
      { label: '暂不解锁', prompt: '先不解锁写权限，仅基于只读信息给出中英文支持的实施方案与 Phase 拆分' },
    ];
    for (const sample of genuineSamples) {
      expect(isPlaceholderQuickReplyAction(sample), `Expected genuine action: ${sample.label} => ${sample.prompt}`).toBe(false);
    }

    // Structured quick-actions extraction drops placeholder [2] while preserving real [1] and supports up to 5 options
    const pushChoiceReply = [
      '本地 main 含提交 4907745，是否连带推送？',
      '```orc-quick-actions',
      JSON.stringify([
        { label: '连带推送 main 到 origin/main', prompt: '连带推送 main 到 origin/main', recommended: true },
        { label: '暂不推送，仅保留本地 main', prompt: '暂不推送，仅保留本地 main' },
      ]),
      '```',
    ].join('\n');
    const extractedPush = extractReplyQuickActionsFromText(pushChoiceReply);
    expect(extractedPush).toHaveLength(1);
    expect(extractedPush[0]).toMatchObject({ id: '1', recommended: true });
    expect(extractedPush[0]!.label).toContain('连带推送 main');

    const multiChoiceReply = [
      '请选择需要一并执行的模块：',
      '```orc-quick-actions',
      JSON.stringify([
        { label: '官网 site 双语', prompt: '落地官网 site 双语', recommended: true },
        { label: '保持现状', prompt: '保持现状' },
        { label: '补齐 README.zh-CN.md', prompt: '补齐 README.zh-CN.md' },
        { label: 'CLI/TUI i18n 内核', prompt: '落地 CLI/TUI i18n 内核' },
        { label: '补充双语测试基线', prompt: '补充双语测试基线' },
        { label: '更新部署脚本', prompt: '更新部署脚本' },
      ]),
      '```',
    ].join('\n');
    const extractedMulti = extractReplyQuickActionsFromText(multiChoiceReply);
    expect(extractedMulti.map((a) => a.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(extractedMulti.some((a) => a.label.includes('保持现状'))).toBe(false);
    expect(extractedMulti[1]!.label).toContain('README');

    // Legacy persisted handoff rows transparently strip placeholders, re-index, and restore baseline recommendation when empty
    const legacyMixed: SessionHandoffView = {
      id: 'hof_legacy_mixed',
      domainId: 'dom_1',
      workSessionId: 'ws_1',
      sessionCode: 'S-10',
      sessionTitle: '发布与清理',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: '待选择',
      summaryMarkdown: '**结论**：待选择',
      artifacts: [],
      quickActions: [
        { id: '1', label: '提交并推送', kind: 'reply', prompt: '提交并推送到 origin/main', recommended: true },
        { id: '2', label: '暂不推送', kind: 'reply', prompt: '先不推送，保留本地提交，我稍后再决定' },
        { id: '3', label: '先看改动清单', kind: 'reply', prompt: '先给我看 diff 摘要再决定' },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
      summarySource: 'llm',
      deliveryState: 'pending',
      durationMs: 1000,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const healedMixed = resolveEffectiveQuickActions(legacyMixed);
    expect(healedMixed.filter((a) => a.kind === 'reply').map((a) => `${a.id}:${a.label}`)).toEqual([
      '1:提交并推送',
      '2:先看改动清单',
    ]);
    expect(healedMixed.map((a) => a.id)).toEqual(['1', '2', 'done', 'open', 'ack', 'cancel']);

    const legacyAllPlaceholders: SessionHandoffView = {
      ...legacyMixed,
      id: 'hof_legacy_all_ph',
      quickActions: [
        { id: '1', label: '保持现状', kind: 'reply', prompt: '保持现状即可，不需要调整' },
        { id: '2', label: '调整标签样式', kind: 'reply', prompt: '我想调整样式，具体期望是：…' },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    };
    const healedAllPh = resolveEffectiveQuickActions(legacyAllPlaceholders);
    expect(healedAllPh.filter((a) => a.kind === 'reply')).toEqual([]);
    expect(healedAllPh.map((a) => a.id)).toEqual(['done', 'open', 'ack', 'cancel']);
    expect(healedAllPh[0]!.recommended).toBe(true);
  });

  it('parses and composes single and multi-select quick-action specs cleanly while rejecting invalid mixes and preserving freeform text', () => {
    const actions: SessionQuickAction[] = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: [
        { id: '1', label: '官网 site 双语', kind: 'reply', prompt: '选 1：官网 site 双语', recommended: true },
        { id: '2', label: 'README 中英', kind: 'reply', prompt: '选 2：补齐 README.zh-CN.md' },
        { id: '3', label: 'CLI/TUI i18n', kind: 'reply', prompt: '选 3：CLI/TUI 建立 i18n' },
      ],
    });

    // Multi-select formats: comma, plus, Chinese顿号, spaced comma, whitespace, dedup, trailing note
    for (const expr of ['1,2', '1+2', '1、2', '1, 2', '1 2', '1,1,2']) {
      const res = parseQuickActionSelectionSpec(actions, expr);
      expect(res.kind, expr).toBe('multi_reply');
      if (res.kind === 'multi_reply') {
        expect(res.actions.map((a) => a.id)).toEqual(['1', '2']);
        expect(res.extraNote).toBe('');
      }
    }

    const withNote = parseQuickActionSelectionSpec(actions, '1,3 先保持默认中文');
    expect(withNote.kind).toBe('multi_reply');
    if (withNote.kind === 'multi_reply') {
      expect(withNote.actions.map((a) => a.id)).toEqual(['1', '3']);
      expect(withNote.extraNote).toBe('先保持默认中文');
      const composed = composeQuickReplySubmission(withNote.actions, withNote.extraNote)!;
      expect(composed.actionId).toBe('1+3');
      expect(composed.actionLabel).toBe('官网 site 双语 + CLI/TUI i18n');
      expect(composed.prompt).toContain('合并执行以下 2 项快捷处置');
      expect(composed.prompt).toContain('[1] 官网 site 双语');
      expect(composed.prompt).toContain('[3] CLI/TUI i18n');
      expect(composed.prompt).toContain('补充要求：先保持默认中文');
    }

    // Invalid mixes and out-of-range IDs produce explicit errors
    const mixSystem = parseQuickActionSelectionSpec(actions, '1,done');
    expect(mixSystem.kind).toBe('error');
    if (mixSystem.kind === 'error') {
      expect(mixSystem.message).toContain('done');
    }

    const twoSystems = parseQuickActionSelectionSpec(actions, 'done,ack');
    expect(twoSystems.kind).toBe('error');

    const badIdDelim = parseQuickActionSelectionSpec(actions, '1,9');
    expect(badIdDelim.kind).toBe('error');
    if (badIdDelim.kind === 'error') {
      expect(badIdDelim.message).toContain('9');
      expect(badIdDelim.message).toContain('1/2/3');
    }

    const badIdSpace = parseQuickActionSelectionSpec(actions, '1 9');
    expect(badIdSpace.kind).toBe('error');

    // Freeform inputs stay `none` (never misparsed as multi-select)
    expect(parseQuickActionSelectionSpec(actions, '先不推，改下文案').kind).toBe('none');
    expect(parseQuickActionSelectionSpec(actions, '100个文件都要查').kind).toBe('none');

    // `allowAliases: false` (used inside Inbox composer) does not hijack `$view`
    expect(parseQuickActionSelectionSpec(actions, 'view', { allowAliases: false }).kind).toBe('none');
    expect(parseQuickActionSelectionSpec(actions, 'view', { allowAliases: true }).kind).toBe('single');
  });

  it('supports LLM placeholder filtering plus Task Inbox Action Bar and composer multi-select with narrow layout safety and combined disposition printing', async () => {
    const dir = await makeTempDir('orc-s46-inbox-multi-');
    const capturedSummarizerPrompts: string[] = [];
    const followUpPrompts: string[] = [];
    let taskTurns = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        capturedSummarizerPrompts.push(req.systemPrompt);
        return {
          text: JSON.stringify({
            headline: 'orc 中英文支持范围待拍板（可组合选择）',
            conclusion: '三个候选模块可单独或组合实施。',
            outputs: [],
            nextStep: '请选择一个或多个模块开始实施。',
            quickActions: [
              { label: '官网 site 双语', prompt: '选 1：为产品官网 site/ 增加中英文切换', recommended: true },
              { label: '保持现状', prompt: '保持现状即可，不需要调整' },
              { label: 'README 中英', prompt: '选 2：补齐 README.zh-CN.md 并加双向链接' },
              { label: '我提供文案路径', prompt: '请按我提供的文案路径接入：' },
              { label: 'CLI/TUI i18n', prompt: '选 3：为 orc CLI/TUI 本体建立 i18n 方案' },
            ],
          }),
        };
      }
      taskTurns += 1;
      if (taskTurns === 1) {
        return {
          text: [
            '## 中英文支持候选范围',
            '共整理三个独立可组合模块，请确认本次需要哪些范围并告知优先级：'.repeat(10),
            '- [1] (Recommended) 官网 site 双语',
            '- [2] 补齐 README.zh-CN.md',
            '- [3] CLI/TUI i18n 方案',
          ].join('\n'),
        };
      }
      followUpPrompts.push(req.input);
      return {
        text: [
          '## 已收到第一批组合并完成初稿',
          '继续等待确认是否叠加后续模块与收尾验证方案：'.repeat(12),
          '- [1] (Recommended) 官网 site 双语',
          '- [2] 补齐 README.zh-CN.md',
          '- [3] CLI/TUI i18n 方案',
        ].join('\n'),
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(136, 36);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$main style orchestrator');
        await ctrl.handleSubmit('$ship orc 支持中英文 :: 评估中英文支持方案');
        await app.workSessionRunner.waitForSessions(['S-1']);
        await waitFor(() => ctrl.getPendingHandoffCount() === 1);

        // Verify summarizer prompt forbids placeholders AND persisted quickActions dropped both placeholders
        expect(capturedSummarizerPrompts[0]).toContain('严格禁止输出无用占位项');
        const hof = app.handoffs.getLatestForSession('S-1')!;
        expect(hof.quickActions.filter((a) => a.kind === 'reply').map((a) => `${a.id}:${a.label}`)).toEqual([
          '1:官网 site 双语',
          '2:README 中英',
          '3:CLI/TUI i18n',
        ]);

        // Open Ctrl+N Task Inbox -> summary shows multi-select hint
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;
        const initialPlain = stripAnsi(overlay.render(124).join('\n'));
        expect(initialPlain).toContain('[☑ 1:官网 site 双语]');
        expect(initialPlain).toContain('[🤖 2:README 中英]');
        expect(initialPlain).toContain('[🤖 3:CLI/TUI i18n]');
        expect(initialPlain).not.toContain('保持现状');
        expect(initialPlain).not.toContain('我提供文案路径');

        // Focus Quick Action Bar (Shift+Tab): recommended [1] is pre-checked; Space toggles [1] off/on, digit '3' toggles [3]!
        expect(overlay.getSelectedReplyIds()).toEqual(['1']);
        term.sendInput('\x1b[Z');
        expect(overlay.getFocusArea()).toBe('actions');
        term.sendInput(' '); // unchecks pre-selected 1
        expect(overlay.getSelectedReplyIds()).toEqual([]);
        term.sendInput(' '); // re-checks 1
        expect(overlay.getSelectedReplyIds()).toEqual(['1']);
        term.sendInput('3'); // in multi-select mode, digit moves focus to 3 and toggles 3 instead of single-firing!
        expect(overlay.getSelectedActionIndex()).toBe(2);
        expect(overlay.getSelectedReplyIds()).toEqual(['1', '3']);
        expect(followUpPrompts).toHaveLength(0);

        // Narrow & wide layout safety while 2 options are checked!
        for (const [cols, rows] of [
          [72, 24],
          [110, 32],
          [140, 38],
        ] as const) {
          const maxH = Math.max(16, Math.floor(rows * 0.88));
          const panelW = Math.max(64, Math.floor(cols * 0.92));
          overlay.setMaxHeightProvider(() => maxH);
          const rendered = overlay.render(panelW);
          expect(rendered.length).toBeLessThanOrEqual(maxH);
          for (const line of rendered) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(panelW);
          }
          const plain = stripAnsi(rendered.join('\n'));
          expect(plain).toContain(t('tui.inbox.quickBarSelectedIdle', { count: 2 }).trim());
        }

        // Pressing hotkey `d` focuses the separate System Action (`done`) & clears inferred multi-select (mutual exclusivity)
        term.sendInput('d');
        expect(overlay.getFocusedQuickAction()?.kind).toBe('complete');
        expect(overlay.getSelectedReplyIds()).toEqual([]);

        // Move back to inferred reply [3], re-select [3] and [1], press Enter -> submits ONE merged background turn!
        term.sendInput('3');
        term.sendInput('1');
        expect(overlay.getSelectedReplyIds().sort()).toEqual(['1', '3']);
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
        term.sendInput('\r');
        await waitFor(() => followUpPrompts.length === 1);
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(followUpPrompts[0]).toContain('合并执行以下 2 项快捷处置');
        expect(followUpPrompts[0]).toContain('官网 site 双语');
        expect(followUpPrompts[0]).toContain('CLI/TUI i18n');

        // Both Main Session and S-1 WorkSession Window print the combined disposition `[1+3]`
        const mainPlain = feedText(ctrl);
        expect(mainPlain).toContain('已选择处置 [1+3] 官网 site 双语 + CLI/TUI i18n → S-1: orc 支持中英文');
        await ctrl.handleSubmit('$session use S-1');
        expect(feedText(ctrl)).toContain('已选择处置 [1+3] 官网 site 双语 + CLI/TUI i18n → S-1: orc 支持中英文');
        term.sendInput('\x18'); // return to Main

        // Turn 2 produced a new pending handoff -> test Inbox Composer `$1,done` error & `$1,2 附带说明`!
        await waitFor(() => ctrl.getPendingHandoffCount() === 1);
        term.sendInput('\x0e');
        const overlay2 = ctrl.getInboxOverlay()!;
        for (const ch of '$1,done') term.sendInput(ch);
        term.sendInput('\r');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(overlay2.getFeedback()?.level).toBe('warn');
        expect(overlay2.getFeedback()?.message).toContain('done');

        for (const ch of '$1,2 保留原有中文默认') term.sendInput(ch);
        term.sendInput('\r');
        expect(overlay2.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
        term.sendInput('\r');
        await waitFor(() => followUpPrompts.length === 2);
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(followUpPrompts[1]).toContain('合并执行以下 2 项快捷处置');
        expect(followUpPrompts[1]).toContain('官网 site 双语');
        expect(followUpPrompts[1]).toContain('README 中英');
        expect(followUpPrompts[1]).toContain('补充要求：保留原有中文默认');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('supports Main-Session $do CLI multi-select, $do FuzzyPickerModal multi-select with system/cross-task guards, and single-select zero regression', async () => {
    const dir = await makeTempDir('orc-s46-do-multi-');
    const dispatchedPrompts: Array<{ taskHint: string; input: string }> = [];
    let p1Turns = 0;
    let p2Turns = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        if (req.input.includes('任务甲')) {
          return {
            text: JSON.stringify({
              headline: '任务甲方案就绪',
              conclusion: '三个可选动作就绪。',
              outputs: [],
              nextStep: '请选择动作。',
              quickActions: [
                { label: '改官网双语', prompt: '选 1：改官网双语', recommended: true },
                { label: '补 README', prompt: '选 2：补 README' },
                { label: '建 CLI i18n', prompt: '选 3：建 CLI i18n' },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            headline: '任务乙方案就绪',
            conclusion: '两个可选动作就绪。',
            outputs: [],
            nextStep: '请选择动作。',
            quickActions: [
              { label: '清理缓存', prompt: '选 1：清理缓存', recommended: true },
              { label: '刷新索引', prompt: '选 2：刷新索引' },
            ],
          }),
        };
      }
      if (req.input.includes('任务甲初始化')) {
        p1Turns += 1;
        return { text: '任务甲初始化完成，请确认后续动作与组合范围。'.repeat(16) };
      }
      if (req.input.includes('任务乙初始化')) {
        p2Turns += 1;
        return { text: '任务乙初始化完成，请确认后续动作与组合范围。'.repeat(16) };
      }
      dispatchedPrompts.push({
        taskHint: req.sessionId,
        input: req.input,
      });
      return { text: '后续组合动作已完成，请确认下一步处理。'.repeat(16) };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(136, 36);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$main style orchestrator');
        await ctrl.handleSubmit('$ship 任务甲 :: 任务甲初始化');
        await ctrl.handleSubmit('$ship 任务乙 :: 任务乙初始化');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);
        expect(p1Turns).toBe(1);
        expect(p2Turns).toBe(1);
        await waitFor(() => ctrl.getPendingHandoffCount() === 2);

        // 1. `$do S-1 1,done` warns and does NOT dispatch
        await ctrl.handleSubmit('$do S-1 1,done');
        expect(dispatchedPrompts).toHaveLength(0);
        expect(feedText(ctrl)).toContain('多选仅支持业务回复选项');

        // 2. `$do S-1 1,3 先只改本地` merges options 1 & 3 + note in one turn and prints `[1+3]`
        await ctrl.handleSubmit('$do S-1 1,3 先只改本地');
        await waitFor(() => dispatchedPrompts.length === 1);
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(dispatchedPrompts[0]!.input).toContain('改官网双语');
        expect(dispatchedPrompts[0]!.input).toContain('建 CLI i18n');
        expect(dispatchedPrompts[0]!.input).toContain('补充要求：先只改本地');
        expect(feedText(ctrl)).toContain('已选择处置 [1+3] 改官网双语 + 建 CLI i18n → S-1: 任务甲');

        // 3. Bare `$do` opens multi-select FuzzyPickerModal across pending S-1 and S-2!
        await waitFor(() => ctrl.getPendingHandoffCount() === 2);
        let capturedPicker: FuzzyPickerModal<unknown> | undefined;
        const origOpenOverlay = (ctrl as unknown as { openOverlay: (...args: unknown[]) => void }).openOverlay.bind(ctrl);
        (ctrl as unknown as { openOverlay: (...args: unknown[]) => void }).openOverlay = (
          comp: unknown,
          ...rest: unknown[]
        ) => {
          if (comp instanceof FuzzyPickerModal) {
            capturedPicker = comp as FuzzyPickerModal<unknown>;
          }
          origOpenOverlay(comp, ...rest);
        };

        await ctrl.handleSubmit('$do');
        expect(capturedPicker).toBeInstanceOf(FuzzyPickerModal);
        const picker = capturedPicker!;

        // List order starts with newest pending handoff (S-1 has 3 replies + 4 system = 7 items; then S-2)
        // Recommended item 0 (reply 1) is pre-checked; Space toggles it off/on, move down to item 1 (reply 2) and toggle via Tab
        expect(picker.getSelectedIds()).toHaveLength(1);
        picker.handleInput(' ');
        expect(picker.getSelectedIds()).toHaveLength(0);
        picker.handleInput(' ');
        expect(picker.getSelectedIds()).toHaveLength(1);
        picker.handleInput('\x1b[B'); // down -> reply 2
        picker.handleInput('\t');
        expect(picker.getSelectedIds()).toHaveLength(2);

        // Move down to a system action (reply 3 -> done) and press Tab -> blocked with inline warning!
        picker.handleInput('\x1b[B'); // reply 3
        picker.handleInput('\x1b[B'); // done (system action)
        picker.handleInput('\t');
        expect(picker.getSelectedIds()).toHaveLength(2);
        const withSysWarn = stripAnsi(picker.render(92).join('\n'));
        expect(withSysWarn).toContain('系统动作不可混入多选');

        // Move down to second session's first reply and press Tab -> blocked with cross-session warning!
        picker.handleInput('\x1b[B'); // open
        picker.handleInput('\x1b[B'); // ack
        picker.handleInput('\x1b[B'); // cancel
        picker.handleInput('\x1b[B'); // other session's reply 1
        picker.handleInput('\t');
        expect(picker.getSelectedIds()).toHaveLength(2);
        const withCrossWarn = stripAnsi(picker.render(92).join('\n'));
        expect(withCrossWarn).toContain('多选仅支持同一工作会话');

        // Narrow render safety with notice + checked rows
        picker.setMaxHeightProvider(() => 14);
        const narrowLines = picker.render(72);
        expect(narrowLines.length).toBeLessThanOrEqual(14);
        for (const line of narrowLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(72);
        }

        // Press Enter -> closes picker and dispatches ONE merged turn for the 2 checked replies!
        picker.handleInput('\r');
        await waitFor(() => dispatchedPrompts.length === 2);
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(dispatchedPrompts[1]!.input).toContain('合并执行以下 2 项快捷处置');
        expect(dispatchedPrompts[1]!.input).toContain('改官网双语');
        expect(dispatchedPrompts[1]!.input).toContain('补 README');

        // 4. Dismiss S-1 so only S-2 remains -> single-pending shorthand `$do 1 2` works!
        app.handoffs.dismissForSession(app.workSessions.getWorkSession('S-1').id);
        await waitFor(() => ctrl.getPendingHandoffCount() === 1);
        await ctrl.handleSubmit('$do 1 2');
        await waitFor(() => dispatchedPrompts.length === 3);
        await app.workSessionRunner.waitForSessions(['S-2']);
        expect(dispatchedPrompts[2]!.input).toContain('清理缓存');
        expect(dispatchedPrompts[2]!.input).toContain('刷新索引');
        expect(feedText(ctrl)).toContain('已选择处置 [1+2] 清理缓存 + 刷新索引 → S-2: 任务乙');

        // 5. Freeform text starting with digits (`$do S-2 100个文件都要查`) routes as freeform reply
        await waitFor(() => ctrl.getPendingHandoffCount() === 1);
        await ctrl.handleSubmit('$do S-2 100个文件都要查');
        await waitFor(() => dispatchedPrompts.length === 4);
        await app.workSessionRunner.waitForSessions(['S-2']);
        expect(dispatchedPrompts[3]!.input).toBe('100个文件都要查');

        // 6. Single-select zero regression in `$do` picker: clearing pre-selected recommended item via Backspace
        //    and pressing Enter on non-recommended item 2 executes immediately in single-select mode
        await waitFor(() => ctrl.getPendingHandoffCount() === 1);
        capturedPicker = undefined;
        await ctrl.handleSubmit('$do');
        expect(capturedPicker).toBeInstanceOf(FuzzyPickerModal);
        expect(capturedPicker!.getSelectedIds()).toHaveLength(1);
        capturedPicker!.handleInput('\x7f'); // Backspace clears checked items
        expect(capturedPicker!.getSelectedIds()).toEqual([]);
        capturedPicker!.handleInput('\x1b[B'); // move down to non-recommended reply 2
        capturedPicker!.handleInput('\r');
        await waitFor(() => dispatchedPrompts.length === 5);
        await app.workSessionRunner.waitForSessions(['S-2']);
        expect(dispatchedPrompts[4]!.input).toContain('刷新索引');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});

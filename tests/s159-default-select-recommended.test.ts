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
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  extractReplyQuickActionsFromText,
  getQuickActionMultiSelectGroup,
  resolveDefaultRecommendedSelection,
} from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FuzzyPickerModal, type PickerItem } from '../src/cli/tui/components/pickers.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import type { SessionHandoffView, SessionQuickAction } from '../src/domain/types.js';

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

  constructor(columns = 136, rows = 36) {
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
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

function makeHandoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2026-12-29T12:00:00.000Z';
  return {
    id: 'hof_s159_1',
    domainId: 'dom_1',
    workSessionId: 'wses_s159_1',
    sessionCode: 'S-1',
    sessionTitle: '默认推荐处置测试',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '待选择处置方案',
    summaryMarkdown: '**结论**：请确认下一步。',
    artifacts: [],
    quickActions: [
      { id: '1', label: '更新后端接口', kind: 'reply', prompt: '选 1：更新后端接口', recommended: true },
      { id: '2', label: '补充文档说明', kind: 'reply', prompt: '选 2：补充文档说明' },
      { id: '3', label: '补齐集成测试', kind: 'reply', prompt: '选 3：补齐集成测试', recommended: true },
      { id: 'done', label: '验收完成', kind: 'complete' },
      { id: 'open', label: '进会话', kind: 'inspect' },
      { id: 'ack', label: '标已读', kind: 'dismiss' },
    ],
    summarySource: 'llm',
    deliveryState: 'pending',
    durationMs: 1000,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('S-159: Default selection of recommended dispositions (including multi-recommended)', () => {
  it('resolves multi-select groups and default recommended selection across empty, 0, single, multiple reply/post_completion, mixed, and system actions', () => {
    expect(resolveDefaultRecommendedSelection([])).toEqual({
      focusIndex: 0,
      checkedActionIds: [],
    });

    const noRec: SessionQuickAction[] = [
      { id: '1', label: '选项 A', kind: 'reply', prompt: '执行 A' },
      { id: '2', label: '选项 B', kind: 'reply', prompt: '执行 B' },
      { id: 'done', label: '验收完成', kind: 'complete' },
    ];
    expect(resolveDefaultRecommendedSelection(noRec)).toEqual({
      focusIndex: 0,
      checkedActionIds: [],
    });

    const singleRecReply: SessionQuickAction[] = [
      { id: '1', label: '选项 A', kind: 'reply', prompt: '执行 A' },
      { id: '2', label: '选项 B', kind: 'reply', prompt: '执行 B', recommended: true },
      { id: 'done', label: '验收完成', kind: 'complete' },
    ];
    expect(resolveDefaultRecommendedSelection(singleRecReply)).toEqual({
      focusIndex: 1,
      checkedActionIds: ['2'],
    });

    const multiRecReplies: SessionQuickAction[] = [
      { id: '1', label: '选项 A', kind: 'reply', prompt: '执行 A', recommended: true },
      { id: '2', label: '选项 B', kind: 'reply', prompt: '执行 B' },
      { id: '3', label: '选项 C', kind: 'reply', prompt: '执行 C', recommended: true },
      { id: 'done', label: '验收完成', kind: 'complete' },
    ];
    expect(resolveDefaultRecommendedSelection(multiRecReplies)).toEqual({
      focusIndex: 0,
      checkedActionIds: ['1', '3'],
    });

    const multiRecPost: SessionQuickAction[] = [
      { id: 'ack', label: '标已读', kind: 'dismiss' },
      { id: 'wrap', label: '会话收尾', kind: 'wrap', recommended: true },
      { id: 'memory', label: '记忆沉淀', kind: 'memory' },
      { id: 'better', label: '复盘改进', kind: 'better', recommended: true },
    ];
    expect(getQuickActionMultiSelectGroup(multiRecPost[0]!)).toBeUndefined();
    expect(getQuickActionMultiSelectGroup(multiRecPost[1]!)).toBe('post_completion');
    expect(getQuickActionMultiSelectGroup(multiRecReplies[0]!)).toBe('reply');
    expect(resolveDefaultRecommendedSelection(multiRecPost)).toEqual({
      focusIndex: 1,
      checkedActionIds: ['wrap', 'better'],
    });

    // Mixed groups: only collects items matching the first recommended action's group
    const mixedGroups: SessionQuickAction[] = [
      { id: '1', label: '选项 A', kind: 'reply', prompt: '执行 A', recommended: true },
      { id: '2', label: '选项 B', kind: 'reply', prompt: '执行 B', recommended: true },
      { id: 'memory', label: '记忆沉淀', kind: 'memory', recommended: true },
    ];
    expect(resolveDefaultRecommendedSelection(mixedGroups)).toEqual({
      focusIndex: 0,
      checkedActionIds: ['1', '2'],
    });

    // System actions (approve_plan / complete / dismiss / archive / resume / inspect / cancel) never check items
    const systemKinds: SessionQuickAction[] = [
      { id: 'approve', label: '批准方案并执行', kind: 'approve_plan', recommended: true },
      { id: 'done', label: '验收完成', kind: 'complete', recommended: true },
      { id: 'ack', label: '标已读', kind: 'dismiss', recommended: true },
      { id: 'archive', label: '归档', kind: 'archive', recommended: true },
      { id: 'retry', label: '重试续跑', kind: 'resume', recommended: true },
      { id: 'open', label: '进会话', kind: 'inspect', recommended: true },
      { id: 'cancel', label: '取消', kind: 'cancel', recommended: true },
    ];
    for (const sysAction of systemKinds) {
      expect(getQuickActionMultiSelectGroup(sysAction)).toBeUndefined();
      const list: SessionQuickAction[] = [
        { id: '1', label: '非推荐回复', kind: 'reply', prompt: '执行 1' },
        sysAction,
        { id: '2', label: '后续推荐回复', kind: 'reply', prompt: '执行 2', recommended: true },
      ];
      expect(resolveDefaultRecommendedSelection(list)).toEqual({
        focusIndex: 1,
        checkedActionIds: [],
      });
    }
  });

  it('extractReplyQuickActionsFromText preserves multiple recommended markers across bracketed and inline lists', () => {
    const bracketedText = [
      '建议同时执行以下两项改动：',
      '- [1] (Recommended) 更新 API 参数校验',
      '- [2] 同步清理历史日志',
      '- [3] (推荐) 补充回归单元测试',
    ].join('\n');
    const bracketed = extractReplyQuickActionsFromText(bracketedText);
    expect(bracketed.map((a) => ({ id: a.id, recommended: Boolean(a.recommended) }))).toEqual([
      { id: '1', recommended: true },
      { id: '2', recommended: false },
      { id: '3', recommended: true },
    ]);
    expect(resolveDefaultRecommendedSelection(bracketed)).toEqual({
      focusIndex: 0,
      checkedActionIds: ['1', '3'],
    });

    const structuredText = [
      '请确认以下修复项：',
      '```orc-quick-actions',
      JSON.stringify([
        { label: '修复配置解析', prompt: '修复配置解析', recommended: true },
        { label: '仅打印告警日志', prompt: '仅打印告警日志' },
        { label: '补齐单测覆盖', prompt: '补齐单测覆盖', recommended: true },
      ]),
      '```',
    ].join('\n');
    const structured = extractReplyQuickActionsFromText(structuredText);
    expect(structured.map((a) => ({ id: a.id, recommended: Boolean(a.recommended) }))).toEqual([
      { id: '1', recommended: true },
      { id: '2', recommended: false },
      { id: '3', recommended: true },
    ]);
    expect(resolveDefaultRecommendedSelection(structured)).toEqual({
      focusIndex: 0,
      checkedActionIds: ['1', '3'],
    });
  });

  it('TaskInboxOverlayComponent pre-selects single/multi recommended actions, preserves user toggles across focus & metadata refresh, resets on switch/replace, and clears on composer dispatch', () => {
    const hofMulti = makeHandoff({ id: 'hof_multi', workSessionId: 'ws_1', sessionCode: 'S-1' });
    const hofSystem = makeHandoff({
      id: 'hof_sys',
      workSessionId: 'ws_2',
      sessionCode: 'S-2',
      activePlanStatus: 'draft',
      quickActions: [
        { id: 'approve', label: '批准方案并执行', kind: 'approve_plan', recommended: true },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
      ],
    });
    const hofSingle = makeHandoff({
      id: 'hof_single',
      workSessionId: 'ws_3',
      sessionCode: 'S-3',
      quickActions: [
        { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一' },
        { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二', recommended: true },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });

    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'default',
        busy: false,
        handoffs: [hofMulti, hofSystem, hofSingle],
        fullReplyByWorkSessionId: new Map([
          ['ws_1', '完整回复内容：与简报不同的补充说明'],
        ]),
      },
      (action) => emitted.push(action),
      () => {},
    );
    overlay.focused = true;

    // 1. Initial open on multi-recommended handoff: pre-checks ['1', '3'] and focuses index 0
    expect(overlay.getSelectedActionIndex()).toBe(0);
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '3']);

    // Empty-composer Tab lands on first checked action without overwriting selection
    overlay.handleInput('\t');
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(0);
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '3']);

    // Uncheck '1' leaving only ['3'], return to composer via `i`, re-enter via Tab -> focuses '3' (index 2)
    overlay.handleInput(' ');
    expect(overlay.getSelectedReplyIds()).toEqual(['3']);
    overlay.handleInput('i'); // back to composer while preserving checked replies
    expect(overlay.getFocusArea()).toBe('composer');
    overlay.handleInput('\t'); // re-enter actions -> lands on checked index 2 without overwriting
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(2);
    expect(overlay.getSelectedReplyIds()).toEqual(['3']);

    // 2. Same-handoff metadata refresh preserves user-edited ['3'] and selectedActionIdx
    overlay.updateData({
      domainSlug: 'default',
      busy: false,
      handoffs: [{ ...hofMulti, digestedSessionId: 'ses_main_1' }, hofSystem, hofSingle],
      fullReplyByWorkSessionId: new Map([
        ['ws_1', '完整回复内容：与简报不同的补充说明'],
      ]),
    });
    expect(overlay.getSelectedReplyIds()).toEqual(['3']);
    expect(overlay.getSelectedActionIndex()).toBe(2);

    // 3. Switch to hofSystem (recommended approve_plan): clears checked replies and focuses index 0
    overlay.handleInput('\x1b[1;5B'); // Ctrl+Down -> S-2
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_sys');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.getSelectedActionIndex()).toBe(0);
    overlay.handleInput('\r'); // arms confirm for approve_plan
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('approve_plan');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r'); // executes approve_plan
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: 'approve_plan', sessionCode: 'S-2' });

    // 4. Switch to hofSingle (single recommended at index 1): pre-checks ['2'] and focuses index 1
    overlay.handleInput('\x1b[1;5B'); // Ctrl+Down -> S-3
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_single');
    expect(overlay.getSelectedReplyIds()).toEqual(['2']);
    expect(overlay.getSelectedActionIndex()).toBe(1);

    // Switch back to hofMulti (Alt+1): restores default multi-recommended ['1', '3'] and pressing Enter submits merged reply
    overlay.handleInput('\x1b1');
    expect(overlay.getSelectedHandoff()?.id).toBe('hof_multi');
    expect(overlay.getSelectedReplyIds()).toEqual(['1', '3']);
    expect(overlay.getSelectedActionIndex()).toBe(0);
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    expect(emitted).toHaveLength(1);
    overlay.handleInput('\r');
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({
      type: 'reply_session',
      sessionCode: 'S-1',
      actionId: '1+3',
    });
    expect((emitted[1] as Extract<TaskInboxAction, { type: 'reply_session' }>).prompt).toContain(
      '合并执行以下 2 项快捷处置',
    );
    expect(overlay.getSelectedReplyIds()).toEqual([]);

    // 5. Handoff replacement on same workSessionId re-applies default recommended selection
    const hofMultiV2 = makeHandoff({
      id: 'hof_multi_v2',
      workSessionId: 'ws_1',
      sessionCode: 'S-1',
      quickActions: [
        { id: '1', label: '清理缓存', kind: 'reply', prompt: '清理缓存' },
        { id: '2', label: '构建产物', kind: 'reply', prompt: '构建产物', recommended: true },
        { id: '3', label: '跑烟雾测试', kind: 'reply', prompt: '跑烟雾测试', recommended: true },
        { id: 'done', label: '验收完成', kind: 'complete' },
      ],
    });
    overlay.updateData({
      domainSlug: 'default',
      busy: false,
      handoffs: [hofMultiV2, hofSystem, hofSingle],
      fullReplyByWorkSessionId: new Map([
        ['ws_1', '完整回复内容：与简报不同的补充说明'],
      ]),
    });
    expect(overlay.getSelectedActionIndex()).toBe(1);
    expect(overlay.getSelectedReplyIds()).toEqual(['2', '3']);

    // 6. Composer view-switch command ($full) preserves selectedReplyIds, while disposition commands & freeform reply clear it
    overlay.handleInput('i'); // back to composer while preserving checked replies
    expect(overlay.getFocusArea()).toBe('composer');
    overlay.getComposerEditor().setText('$full');
    overlay.handleInput('\r');
    expect(overlay.getViewMode()).toBe('full');
    expect(overlay.getSelectedReplyIds()).toEqual(['2', '3']);

    const clearCases: ReadonlyArray<{ input: string; expectedType: TaskInboxAction['type'] }> = [
      { input: '自定义补充指令', expectedType: 'reply_session' },
      { input: '$done 验收通过', expectedType: 'complete_session' },
      { input: '$approve 同意执行', expectedType: 'approve_plan' },
      { input: '$archive 已归档', expectedType: 'archive_session' },
      { input: '$cancel 取消执行', expectedType: 'cancel_session' },
      { input: '$resume 继续执行', expectedType: 'resume_session' },
      { input: '$ack', expectedType: 'dismiss_one' },
      { input: '$open', expectedType: 'inspect_session' },
    ];
    for (const testCase of clearCases) {
      // Re-seed default selection via handoff replacement with fresh id
      overlay.updateData({
        domainSlug: 'default',
        busy: false,
        handoffs: [{ ...hofMultiV2, id: `hof_reset_${testCase.expectedType}` }],
      });
      expect(overlay.getSelectedReplyIds()).toEqual(['2', '3']);
      const beforeCount = emitted.length;
      overlay.getComposerEditor().setText(testCase.input);
      overlay.handleInput('\r');
      if (
        testCase.expectedType !== 'inspect_session' &&
        testCase.expectedType !== 'archive_session'
      ) {
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe(testCase.expectedType);
        expect(emitted).toHaveLength(beforeCount);
        overlay.handleInput('\r');
      }
      expect(emitted).toHaveLength(beforeCount + 1);
      expect(emitted[emitted.length - 1]!.type).toBe(testCase.expectedType);
      expect(overlay.getSelectedReplyIds()).toEqual([]);
    }
  });

  it('FuzzyPickerModal validates initialSelectedIds against existence, canToggle, deduplication, and getIncompatibleReason', () => {
    const items: PickerItem<{ group: 'reply' | 'post' | 'sys'; session: string }>[] = [
      { id: 's1:1', group: 'S-1', label: '1 回复一', value: { group: 'reply', session: 'S-1' } },
      { id: 's1:2', group: 'S-1', label: '2 回复二', value: { group: 'reply', session: 'S-1' } },
      { id: 's1:done', group: 'S-1', label: 'done 验收', value: { group: 'sys', session: 'S-1' } },
      { id: 's1:wrap', group: 'S-1', label: 'wrap 收尾', value: { group: 'post', session: 'S-1' } },
      { id: 's2:1', group: 'S-2', label: '1 跨会话回复', value: { group: 'reply', session: 'S-2' } },
    ];
    const submittedMultiple: string[][] = [];
    const modal = new FuzzyPickerModal(
      'Test Multi',
      items,
      () => {},
      () => {},
      () => {},
      undefined,
      undefined,
      undefined,
      's1:1',
      {
        initialSelectedIds: [
          'missing:id',
          's1:done', // fails canToggle
          's1:1',
          's1:1', // duplicate
          's1:wrap', // incompatible group with s1:1
          's2:1', // incompatible session with s1:1
          's1:2', // valid compatible second item
        ],
        canToggle: (it) => it.value.group !== 'sys',
        getIncompatibleReason: (candidate, selected) => {
          const first = selected[0];
          if (!first) return undefined;
          if (first.value.session !== candidate.value.session) return 'cross-session';
          if (first.value.group !== candidate.value.group) return 'mixed-group';
          return undefined;
        },
        onSubmitMultiple: (picked) => {
          submittedMultiple.push(picked.map((p) => p.id));
        },
      },
    );

    expect(modal.getSelectedIds()).toEqual(['s1:1', 's1:2']);
    modal.handleInput('\r');
    expect(submittedMultiple).toEqual([['s1:1', 's1:2']]);
  });

  it('$do FuzzyPickerModal defaults cursor & checked items to top session multi-recommended actions, handles system-recommended & non-recommended cleanly, and summarizer prompt allows multi-recommended', async () => {
    const dir = await makeTempDir('orc-s159-do-multi-rec-');
    const capturedSummarizerSystemPrompts: string[] = [];
    const dispatchedFollowUps: string[] = [];
    let mode: 'multi_rec' | 'no_rec' | 'done_sys' = 'multi_rec';

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        capturedSummarizerSystemPrompts.push(req.systemPrompt);
        if (mode === 'multi_rec') {
          return {
            text: JSON.stringify({
              headline: '建议同时执行两项修复',
              conclusion: '已定位接口与测试两处缺口，建议一并补齐。',
              outputs: [],
              nextStep: '确认后将同时执行推荐项。',
              quickActions: [
                { label: '修复接口校验', prompt: '选 1：修复接口校验', recommended: true },
                { label: '调整日志格式', prompt: '选 2：调整日志格式' },
                { label: '补齐回归测试', prompt: '选 3：补齐回归测试', recommended: true },
              ],
            }),
          };
        }
        if (mode === 'no_rec') {
          return {
            text: JSON.stringify({
              headline: '两个平级方案待选',
              conclusion: '两个方案各有取舍，无默认倾向。',
              outputs: [],
              nextStep: '请二选一。',
              quickActions: [
                { label: '保留旧格式', prompt: '选 1：保留旧格式' },
                { label: '切换新格式', prompt: '选 2：切换新格式' },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            headline: '检查全部完成',
            conclusion: '无待处理改动，可直接标已读。',
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }

      if (req.input.includes('触发首轮')) {
        return { text: '首轮排查已完成，请确认以下详细背景与可选处置建议。'.repeat(18) };
      }
      dispatchedFollowUps.push(req.input);
      return { text: '后续任务已完成。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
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

      let capturedPicker: FuzzyPickerModal<unknown> | undefined;
      const origOpenOverlay = (
        ctrl as unknown as { openOverlay: (...args: unknown[]) => void }
      ).openOverlay.bind(ctrl);
      (ctrl as unknown as { openOverlay: (...args: unknown[]) => void }).openOverlay = (
        comp: unknown,
        ...rest: unknown[]
      ) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedPicker = comp as FuzzyPickerModal<unknown>;
        }
        origOpenOverlay(comp, ...rest);
      };

      // 1. Multi-recommended top session: bare $do pre-checks 1 & 3 and Enter submits merged prompt immediately
      mode = 'multi_rec';
      await ctrl.handleSubmit('$ship 多推荐验证 :: 触发首轮多推荐任务');
      await app.workSessionRunner.waitForSessions(['S-1']);
      await waitFor(() => ctrl.getPendingHandoffCount() === 1);

      expect(capturedSummarizerSystemPrompts[0]).toContain('recommended: true');
      expect(capturedSummarizerSystemPrompts[0]).toContain('同时');

      const s1Hof = app.handoffs.getLatestForSession('S-1')!;
      capturedPicker = undefined;
      await ctrl.handleSubmit('$do');
      expect(capturedPicker).toBeInstanceOf(FuzzyPickerModal);
      expect(capturedPicker!.getSelectedIds()).toEqual([`${s1Hof.id}:1`, `${s1Hof.id}:3`]);

      capturedPicker!.handleInput('\r');
      await waitFor(() => dispatchedFollowUps.length === 1);
      await app.workSessionRunner.waitForSessions(['S-1']);
      expect(dispatchedFollowUps[0]).toContain('合并执行以下 2 项快捷处置');
      expect(dispatchedFollowUps[0]).toContain('修复接口校验');
      expect(dispatchedFollowUps[0]).toContain('补齐回归测试');

      // Dismiss S-1 follow-up handoff before next case
      app.handoffs.dismissForSession(app.workSessions.getWorkSession('S-1').id);
      await waitFor(() => ctrl.getPendingHandoffCount() === 0);

      // 2. Non-recommended replies: $do opens with 0 checked items and Enter dispatches option 1 directly
      mode = 'no_rec';
      await ctrl.handleSubmit('$ship 无推荐验证 :: 触发首轮无推荐任务');
      await app.workSessionRunner.waitForSessions(['S-2']);
      await waitFor(() => ctrl.getPendingHandoffCount() === 1);

      capturedPicker = undefined;
      await ctrl.handleSubmit('$do');
      expect(capturedPicker).toBeInstanceOf(FuzzyPickerModal);
      expect(capturedPicker!.getSelectedIds()).toEqual([]);
      capturedPicker!.handleInput('\r');
      await waitFor(() => dispatchedFollowUps.length === 2);
      await app.workSessionRunner.waitForSessions(['S-2']);
      expect(dispatchedFollowUps[1]).toBe('选 1：保留旧格式');

      app.handoffs.dismissForSession(app.workSessions.getWorkSession('S-2').id);
      await waitFor(() => ctrl.getPendingHandoffCount() === 0);

      // 3. Recommended system action (done session with no contextual replies -> `ack` recommended):
      //    $do opens with 0 checked items, cursor on `ack`, and Enter dismisses immediately
      mode = 'done_sys';
      const s3 = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: '系统推荐动作验证',
        goal: '验证 done 推荐 ack',
        cwd: dir,
      });
      app.workSessions.transitionWorkSession(s3.id, 'done', {
        verificationSummary: '已完成',
        actor: 'agent',
      });
      await app.handoffs.recordFromBackgroundFinish({
        workSessionId: s3.id,
        turnOutcome: 'completed',
        replyText: '全部检查已完成，无待处理改动，可直接标已读。'.repeat(12),
        durationMs: 600,
      });
      await waitFor(() => ctrl.getPendingHandoffCount() === 1);

      capturedPicker = undefined;
      await ctrl.handleSubmit('$do');
      expect(capturedPicker).toBeInstanceOf(FuzzyPickerModal);
      expect(capturedPicker!.getSelectedIds()).toEqual([]);
      capturedPicker!.handleInput('\r'); // executes recommended `ack`
      await waitFor(() => ctrl.getPendingHandoffCount() === 0);
    } finally {
      ctrl.stop();
    }
  });
});

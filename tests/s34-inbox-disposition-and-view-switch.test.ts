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
  extractReplyQuickActionsFromDispositionSection,
  extractReplyQuickActionsFromDispositions,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import {
  TaskInboxOverlayComponent,
  isFullReplyDistinctFromSummary,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { normalizeMarkdownForTerminal } from '../src/cli/tui/markdown-utils.js';
import {
  parseStructuredDispositionBullet,
  renderInboxSummaryLines,
  tryExtractLegacyDispositionBullet,
} from '../src/cli/tui/inbox-summary-formatter.js';
import { palette } from '../src/cli/tui/theme.js';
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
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
}

function makeHandoffFixture(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  return {
    id: 'hof_s34_1',
    domainId: 'dom_1',
    workSessionId: 'wses_s34_1',
    sessionCode: 'S-5',
    sessionTitle: '使用 grepom 检查 dirty 仓库，给出处理方案',
    workSessionStatus: 'done',
    currentSessionStatus: 'done',
    outcome: 'done',
    headline: '扫描 130 仓发现 4 个 dirty 仓并给出处理方案',
    summaryMarkdown: '**结论**：扫描完成。',
    artifacts: [],
    followUpHint: '',
    quickActions: [
      { id: 'ack', label: '标已读', kind: 'dismiss', recommended: true },
      { id: 'open', label: '进会话', kind: 'inspect' },
    ],
    summarySource: 'llm',
    deliveryState: 'pending',
    digestedSessionId: 'ses_main',
    durationMs: 155_000,
    createdAt: '2026-12-25T01:51:00.000Z',
    updatedAt: '2026-12-25T01:51:00.000Z',
    ...overrides,
  };
}

describe('Slice 34: Session Inbox Disposition Scannability & Explicit View Switching', () => {
  it('distills structured dispositions into **处置方案** while keeping backward compatibility and replacing stale `按 e` hints with Ctrl+O', async () => {
    const dir = await makeTempDir('orc-s34-distill-');
    const capturedPrompts: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        capturedPrompts.push(req.systemPrompt);
        if (req.input.includes('DIRTY_SCAN')) {
          return {
            text: JSON.stringify({
              headline: '130 仓扫描完成：4 个 dirty 仓已分类给方案',
              conclusion: '共扫描 130 仓（116 clean / 10 not cloned / 4 dirty），仅 1 仓需保留提交。',
              dispositions: [
                {
                  target: 'solo-skills (main behind 5, dirty 11)',
                  tag: '建议保留提交',
                  action: '先 `git stash -u` && `git pull --ff-only` && `git stash pop`，复跑单测后推送',
                  reason: '包含 skill-upgrader 8 处正式改动',
                },
                {
                  target: 'demo-invest (main behind 7, dirty 2)',
                  tag: '建议丢弃',
                  action: '`git checkout -- server/uv.lock && rm -rf tools/quote-relay/__pycache__ && git pull --ff-only`',
                  reason: '仅镜像域名改写与未忽略编译缓存',
                },
                {
                  target: 'demo-app (master behind 16, dirty 1)',
                  stance: '待二选一',
                  action: '① 丢弃并 `git pull --ff-only`；② 保留则 stash 后 pull 并提交',
                  reason: '仅单测抽取辅助函数',
                },
              ],
              outputs: ['本次为纯本地只读扫描，未请求远端 API'],
              nextStep: '请确认要执行哪些仓，尤其是 demo-app 选丢弃还是保留。',
              quickActions: [
                {
                  label: '先清理 demo-invest',
                  prompt: '执行 demo-invest 丢弃清理并 pull --ff-only',
                  description: '清理 demo-invest 的 uv.lock 与 __pycache__ 后快进拉取',
                  recommended: true,
                },
              ],
            }),
          };
        }
        // Trigger fallback on long code output
        throw new Error('Force heuristic fallback');
      }

      if (req.input.includes('DIRTY_SCAN')) {
        return {
          text: `## DIRTY_SCAN 扫描结果\n${'详细输出 '.repeat(80)}`,
        };
      }
      if (req.input.includes('LONG_CODE_FALLBACK')) {
        const longCode = Array.from({ length: 18 }, (_, i) => `echo line_${i + 1}`).join('\n');
        return {
          text: `## 长代码输出\n\`\`\`bash\n${longCode}\n\`\`\`\n${'长说明正文 '.repeat(600)}`,
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      const h1 = app.workSessionRunner.dispatchTurn({
        title: '检查 dirty 仓库',
        goal: 'DIRTY_SCAN',
        input: 'DIRTY_SCAN',
        style: 'sage',
      });
      await h1.promise;

      expect(capturedPrompts[0]).toContain('dispositions');
      const hof1 = app.handoffs.getLatestForSession(h1.session.id)!;
      expect(hof1.summarySource).toBe('llm');
      expect(hof1.summaryMarkdown).toContain('**结论**：');
      expect(hof1.summaryMarkdown).toContain('**处置方案**：');
      expect(hof1.summaryMarkdown).toContain('**solo-skills (main behind 5, dirty 11)** [建议保留提交]：');
      expect(hof1.summaryMarkdown).toContain('— 依据：包含 skill-upgrader 8 处正式改动');
      expect(hof1.summaryMarkdown).toContain('**demo-app (master behind 16, dirty 1)** [待二选一]：');
      expect(hof1.summaryMarkdown).toContain('**关键产出**：');
      expect(hof1.summaryMarkdown).toContain('**需关注与下一步**：');
      expect(hof1.summaryMarkdown.indexOf('**处置方案**：')).toBeLessThan(
        hof1.summaryMarkdown.indexOf('**关键产出**：'),
      );

      // Raw fallback preserves full output verbatim without legacy `按 e` hints or 2400-char code truncation
      const h2 = app.workSessionRunner.dispatchTurn({
        title: '长代码启发式截断',
        goal: 'LONG_CODE_FALLBACK',
        input: 'LONG_CODE_FALLBACK',
        style: 'sage',
      });
      await h2.promise;
      const hof2 = app.handoffs.getLatestForSession(h2.session.id)!;
      expect(hof2.summarySource).toBe('heuristic');
      expect(hof2.summaryMarkdown).toContain('echo line_1');
      expect(hof2.summaryMarkdown).not.toContain('按 e 展开完整回复');
      expect(hof2.summaryMarkdown).not.toContain('按 e 查看完整回复');
    } finally {
      await app.close();
    }
  });

  it('renders both structured **处置方案** and legacy S-5 inline-plan bullets into scannable cards without misclassifying factual bullets, and supports NO_COLOR', () => {
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';

    try {
      // 1. Unit parser checks
      const parsedStructured = parseStructuredDispositionBullet(
        '**solo-skills (main behind 5, dirty 11)** [建议保留提交]：先 `git stash -u` — 依据：正式改动',
      );
      expect(parsedStructured).toEqual({
        targetName: 'solo-skills',
        targetMeta: '(main behind 5, dirty 11)',
        tag: '建议保留提交',
        action: '先 `git stash -u`',
        reason: '正式改动',
      });

      // Plain factual bullet with no inline plan MUST NOT be misclassified
      expect(
        tryExtractLegacyDispositionBullet('**条目 1**：检查路径 `/var/data/item-1` 可释放 3GB'),
      ).toBeNull();
      expect(
        tryExtractLegacyDispositionBullet('[S1] 更新类型定义 (completed)：修改 src/domain/types.ts'),
      ).toBeNull();

      // 2. Real legacy summary (already persisted without **处置方案**)
      const legacySummary = [
        '**结论**：已用 grepom 扫描全部 130 仓：116 clean、10 not cloned、4 dirty。',
        '',
        '**关键产出**：',
        '- solo-skills (main behind 5, dirty 11) : 有正式改动，含 8 个修改文件；方案：先 git stash -u, 再 git pull --ff-only, 最后 git stash pop 后推送',
        '- demo-invest (main behind 7, dirty 2) : server/uv.lock 仅镜像域名被改写；方案：git checkout -- server/uv.lock && rm -rf tools/quote-relay/__pycache__ && git pull --ff-only',
        '- transit (main 已同步, dirty 1) : 未跟踪 uv.lock (今日 00:59 生成)；方案：直接 rm uv.lock, 勿入库',
        '- demo-app (master behind 16, dirty 1) : desktop/src/main/sb-install.test.ts 抽取辅助函数；方案二选一：① 丢弃并 pull --ff-only; ② 保留则 git stash && git pull --ff-only && git stash pop',
        '',
        '**需关注与下一步**：需要你确认要执行哪些仓，尤其是 demo-app 选丢弃还是保留。',
      ].join('\n');

      const rendered = renderInboxSummaryLines({
        summaryMarkdown: legacySummary,
        quickActions: [
          {
            id: '1',
            label: '清理 demo-invest 与 transit',
            kind: 'reply',
            prompt: '清理 demo-invest 和 transit',
            description: '先执行 demo-invest 和 transit 的工具副作用丢弃与拉取',
            recommended: true,
          },
          { id: 'ack', label: '标已读', kind: 'dismiss' },
        ],
        width: 112,
      });

      const plain = rendered.map(stripAnsi).join('\n');
      expect(plain).toContain(`▌ ${t('tui.inboxFmt.secConclusion')}`);
      expect(plain).toContain(`▌ ${t('tui.inboxFmt.secDispositions')} ${t('tui.inboxFmt.countItems', { count: 4 })}`);
      expect(plain).toContain('▸ solo-skills (main behind 5, dirty 11)');
      expect(plain).toContain('建议保留提交');
      expect(plain).toContain('▸ demo-invest (main behind 7, dirty 2)');
      expect(plain).toContain('建议丢弃');
      expect(plain).toContain('▸ demo-app (master behind 16, dirty 1)');
      expect(plain).toContain('待二选一');
      expect(plain).toContain('↳ 方案：① 丢弃并 pull --ff-only');
      expect(plain).toContain(`${t('tui.inboxFmt.reasonPrefix')}desktop/src/main/sb-install.test.ts`);
      expect(plain).toContain(
        `▌ ${t('tui.inboxFmt.secQuickActions')} ${t('tui.inboxFmt.secQuickActionsHint', { hint: '$1' })}`,
      );
      expect(plain).toContain('$1 ★ 清理 demo-invest 与 transit — 先执行 demo-invest 和 transit 的工具副作用丢弃与拉取');
      expect(plain).toContain(`▌ ${t('tui.inboxFmt.secNextStep')}`);
      // All 4 legacy bullets promoted -> no empty redundant 关键产出 heading
      expect(plain).not.toContain(`▌ ${t('tui.inboxFmt.secOutputs')}`);
      expect(plain).not.toContain('**结论**');
      for (const line of rendered) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(112);
      }

      // Color mode emits styled ANSI sequences (pills & bold)
      const joinedAnsi = rendered.join('\n');
      expect(joinedAnsi).toContain('\x1b[1m');
      expect(joinedAnsi).toContain('\x1b[48;2;');

      // 3. NO_COLOR=1 produces zero ANSI escapes and bracketed disposition tags
      process.env['NO_COLOR'] = '1';
      const noColorLines = renderInboxSummaryLines({
        summaryMarkdown: legacySummary,
        width: 96,
      });
      const noColorJoined = noColorLines.join('\n');
      expect(noColorJoined).not.toContain('\x1b[');
      expect(noColorJoined).toContain('[建议保留提交]');
      expect(noColorJoined).toContain('[待二选一]');
      expect(noColorJoined).not.toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
      for (const line of noColorLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(96);
      }
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });

  it('surfaces explicit view-switch shortcuts across wide & narrow screens, supports empty-composer ←/→ without hijacking typing, and handles $view/$summary/$full/$ctx/$context cleanly', async () => {
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';

    try {
      const actions: TaskInboxAction[] = [];
      const handoff = makeHandoffFixture({
        summaryMarkdown: [
          '**结论**：扫描 130 仓完成。',
          '',
          '**处置方案**：',
          '- **transit** [建议丢弃]：直接 `rm uv.lock` — 依据：未跟踪工具产物',
        ].join('\n'),
      });

      const overlay = new TaskInboxOverlayComponent(
        {
          domainSlug: 'personal',
          handoffs: [handoff],
          busy: false,
          fullReplyByWorkSessionId: new Map([['wses_s34_1', '## 完整原始回复\n包含所有仓库完整扫描日志。']]),
          contextMarkdownByWorkSessionId: new Map([['wses_s34_1', '### 任务概览\n- S-5 原始目标']]),
        },
        (action) => {
          actions.push(action);
        },
        () => {},
      );

      // 1. Wide (136x34) & Narrow (72x24 -> 66x21) BOTH keep tabs AND Ctrl+O hint visible within bounds!
      for (const [panelWidth, panelHeight] of [
        [128, 32],
        [100, 28],
        [66, 21],
      ] as const) {
        overlay.setMaxHeightProvider(() => panelHeight);
        const lines = overlay.render(panelWidth);
        expect(lines.length).toBeLessThanOrEqual(panelHeight);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(panelWidth);
          expect(line).toContain(palette.backdropBgCode);
          expect(line).not.toContain(palette.modalBgCode);
        }
        const plain = lines.map(stripAnsi).join('\n');
        expect(plain).toContain(`[${t('tui.inbox.tabSummary')}]`);
        expect(plain).toContain(t('tui.inbox.tabFull'));
        expect(plain).toContain(t('tui.inbox.tabContext'));
        expect(plain).toContain('Ctrl+O');
        expect(plain).toContain(`▌ ${t('tui.inboxFmt.secDispositions')}`);
        expect(plain).not.toContain('Ctrl+O 展开上下文');
      }

      // 2. Empty composer ← / → switch views forward and backward cleanly
      expect(overlay.getViewMode()).toBe('summary');
      overlay.handleInput('\x1b[C'); // Right -> full
      expect(overlay.getViewMode()).toBe('full');
      expect(overlay.render(118).map(stripAnsi).join('\n')).toContain(`[${t('tui.inbox.tabFull')}]`);
      overlay.handleInput('\x1b[C'); // Right -> context
      expect(overlay.getViewMode()).toBe('context');
      expect(overlay.render(118).map(stripAnsi).join('\n')).toContain(`[${t('tui.inbox.tabContext')}]`);
      overlay.handleInput('\x1b[D'); // Left -> full
      expect(overlay.getViewMode()).toBe('full');
      overlay.handleInput('\x1b[D'); // Left -> summary
      expect(overlay.getViewMode()).toBe('summary');

      // 3. Review Focus: when composer has text, ← / → MUST move cursor inside editor and NEVER switch view!
      overlay.handleInput('ab');
      expect(overlay.getComposerEditor().getText()).toBe('ab');
      overlay.handleInput('\x1b[D'); // Left moves cursor between 'a' and 'b'
      overlay.handleInput('X');
      expect(overlay.getComposerEditor().getText()).toBe('aXb');
      expect(overlay.getViewMode()).toBe('summary');

      // Ctrl+O STILL switches views even while typing (and keeps draft intact!)
      overlay.handleInput('\x0f');
      expect(overlay.getViewMode()).toBe('full');
      expect(overlay.getComposerEditor().getText()).toBe('aXb');

      // Clear draft via Ctrl+C
      overlay.handleInput('\x03');
      expect(overlay.getComposerEditor().getText()).toBe('');

      // 4. Composer commands: $summary / $full / $ctx / $context (bare) / $view [mode] / $context list passthrough
      const submit = (cmd: string) => {
        for (const ch of cmd) overlay.handleInput(ch);
        overlay.handleInput('\r');
      };

      submit('$summary');
      expect(overlay.getViewMode()).toBe('summary');

      submit('$view full');
      expect(overlay.getViewMode()).toBe('full');

      submit('$ctx');
      expect(overlay.getViewMode()).toBe('context');

      submit('$view');
      expect(overlay.getViewMode()).toBe('summary');

      submit('$context');
      expect(overlay.getViewMode()).toBe('context');

      submit('$view invalid_arg');
      expect(overlay.getFeedback()?.level).toBe('warn');
      expect(overlay.getFeedback()?.message).toContain('$view');

      // `$context list` MUST pass through as global command (`run_command`), NOT be swallowed by view switch!
      actions.length = 0;
      submit('$context list');
      expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      expect(actions).toHaveLength(0);
      overlay.handleInput('\r');
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ type: 'run_command', rawInput: '$context list' });

      // 5. Review Focus: `$full` when no distinct full reply exists gives clear inline info without crashing
      const noFullOverlay = new TaskInboxOverlayComponent(
        {
          domainSlug: 'personal',
          handoffs: [handoff],
          busy: false,
          contextMarkdownByWorkSessionId: new Map([['wses_s34_1', '### 任务概览\n- S-5']]),
        },
        () => {},
        () => {},
      );
      for (const ch of '$full') noFullOverlay.handleInput(ch);
      noFullOverlay.handleInput('\r');
      expect(noFullOverlay.getViewMode()).toBe('summary');
      expect(noFullOverlay.getFeedback()?.level).toBe('info');
      expect(noFullOverlay.getFeedback()?.message).toContain(t('tui.inbox.noDistinctFullReply'));

      // 6. Inbox `$` autocomplete surfaces view-switch commands alongside quick actions and converged `$setting`
      const ac = new OrcAutocompleteProvider({
        cwd: process.cwd(),
        scope: 'inbox',
        activeMode: 'main',
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['personal'],
        sessionCodes: ['S-5'],
        inboxSelectedHandoff: {
          handoffId: handoff.id,
          sessionCode: handoff.sessionCode,
          sessionTitle: handoff.sessionTitle,
          actions: handoff.quickActions ?? [],
        },
        taskKeys: [],
        providerIds: ['openai'],
      });
      const allInboxCmds = await ac.getSuggestions(['$'], 0, 1, {
        signal: new AbortController().signal,
      });
      const values = (allInboxCmds?.items ?? []).map((i) => i.value);
      expect(values).toContain('view');
      expect(values).toContain('full');
      expect(values).toContain('summary');
      expect(values).toContain('ctx');
      expect(values).toContain('setting');
      expect(values).not.toContain('context');
      // Quick actions stay pinned above view commands
      expect(values.indexOf('ack')).toBeLessThan(values.indexOf('view'));
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });

  it('integrates end-to-end inside OrcTuiController: opens Ctrl+N with scannable disposition cards and switches summary/full/context via ←/→ and $full', async () => {
    const dir = await makeTempDir('orc-s34-e2e-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '发现 2 个异常仓并生成处理方案',
            conclusion: '扫描 20 仓：18 clean，2 dirty。',
            dispositions: [
              {
                target: 'transit (dirty 1)',
                tag: '建议丢弃',
                action: '直接 `rm uv.lock`',
                reason: '工具生成的未跟踪文件',
              },
              {
                target: 'demo-app (dirty 1)',
                tag: '待二选一',
                action: '① 丢弃并 pull；② 保留提交',
                reason: '仅局部单测调整',
              },
            ],
            outputs: [],
            nextStep: '请确认 demo-app 选 ① 还是 ②。',
            quickActions: [
              { label: '丢弃 transit', prompt: '执行 rm uv.lock', recommended: true },
            ],
          }),
        };
      }
      return {
        text: `## 完整扫描结果\n${'完整仓库扫描细节输出行 '.repeat(35)}`,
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
        await ctrl.handleSubmit('使用 grepom 盘点 dirty 仓库并给出处理方案');
        await app.workSessionRunner.waitForSessions(['S-1']);
        await waitFor(() => ctrl.getPendingHandoffCount() === 1);

        // Open Ctrl+N
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;

        const summaryPlain = overlay.render(124).map(stripAnsi).join('\n');
        expect(summaryPlain).toContain(`▌ ${t('tui.inboxFmt.secDispositions')} ${t('tui.inboxFmt.countItems', { count: 2 })}`);
        expect(summaryPlain).toContain('▸ transit (dirty 1)');
        expect(summaryPlain).toContain('建议丢弃');
        expect(summaryPlain).toContain('待二选一');
        expect(summaryPlain).toContain(`[${t('tui.inbox.tabSummary')}]`);
        expect(summaryPlain).toContain('Ctrl+O/←→');

        // Empty-composer Right switches directly to full reply
        term.sendInput('\x1b[C');
        expect(overlay.getViewMode()).toBe('full');
        const fullPlain = overlay.render(124).map(stripAnsi).join('\n');
        expect(fullPlain).toContain(`[${t('tui.inbox.tabFull')}]`);
        expect(fullPlain).toContain('完整扫描结果');

        // `$summary` switches back cleanly
        for (const ch of '$summary') term.sendInput(ch);
        term.sendInput('\r');
        expect(overlay.getViewMode()).toBe('summary');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('eliminates inbox boilerplate nextStep, redundant header noise, duplicate Full Reply tab on short heuristic wraps, and raw file:/// URLs', async () => {
    // 1. Markdown file:// link simplification preserves https links, #L anchors, inline code, and fenced code
    expect(
      normalizeMarkdownForTerminal(
        '已将 [orc](file:///home/dev/projects/orc) 推送，详见 [app.ts](file:///tmp/app.ts#L10-L20) 与 [Docs](https://example.com)，代码 `[raw](file:///tmp/a)` 不变。',
      ),
    ).toBe(
      '已将 orc 推送，详见 app.ts#L10-L20 与 [Docs](https://example.com)，代码 `[raw](file:///tmp/a)` 不变。',
    );
    expect(
      normalizeMarkdownForTerminal('```md\n[in-fence](file:///tmp/x)\n```'),
    ).toBe('```md\n[in-fence](file:///tmp/x)\n```');

    // 2. Short heuristic summary vs full reply deduplication (both new and legacy persisted formats)
    const shortReply =
      '已将 [orc](file:///home/dev/projects/orc) 的 `main` 分支推送至 `origin/main`（`7719edb..4f26747`），本地与远端已完全同步且工作区干净。';
    const legacyWrapped = [
      `**结论**：${shortReply}`,
      '',
      '**需关注与下一步**：本轮对话已结束（工作会话尚未完结）：可在主会话用 $do 快捷处置，或按 Ctrl+N 直接对话继续。',
    ].join('\n');
    expect(isFullReplyDistinctFromSummary(shortReply, `**结论**：${shortReply}`)).toBe(false);
    expect(isFullReplyDistinctFromSummary(shortReply, legacyWrapped)).toBe(false);
    expect(
      isFullReplyDistinctFromSummary(`${shortReply}\n\n补充详细日志…`, `**结论**：${shortReply}`),
    ).toBe(true);

    // 3. TaskInboxOverlay suppresses boilerplate nextStep, duplicate raw status, non-scrollable line count, Ctrl+O/e, redundant Full tab, and raw file:/// URLs
    const legacyHandoff = makeHandoffFixture({
      sessionCode: 'S-26',
      sessionTitle: 'orc : 支持中英文',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      summarySource: 'heuristic',
      durationMs: 28_100,
      summaryMarkdown: legacyWrapped,
    });
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [legacyHandoff],
        busy: false,
        fullReplyByWorkSessionId: new Map([[legacyHandoff.workSessionId, shortReply]]),
        contextMarkdownByWorkSessionId: new Map([[legacyHandoff.workSessionId, '### 任务概览\n- S-26']]),
      },
      () => {},
      () => {},
    );
    overlay.setMaxHeightProvider(() => 28);
    // Even in actions focus, header must not advertise focus-dependent `Ctrl+O/e`
    overlay.handleInput('\x1b[Z');
    const rendered = overlay.render(126).map(stripAnsi).join('\n');
    expect(rendered).toContain(`[${t('task.outcome.awaiting')}]`);
    expect(rendered).toContain(t('tui.inbox.summarizedPill').trim());
    expect(rendered).toContain('28.1s');
    expect(rendered).not.toContain('(waiting');
    expect(rendered).not.toContain('Ctrl+O/e');
    expect(rendered).not.toContain(t('tui.inbox.tabFull'));
    expect(rendered).toContain(t('tui.inbox.tabContext'));
    expect(rendered).not.toContain('file:///');
    expect(rendered).not.toContain(`▌ ${t('tui.inboxFmt.secNextStep')}`);
    expect(rendered).not.toContain('可在主会话用 $do');
    expect(rendered).not.toMatch(/· \d+ (?:行|lines)/u);

    // 4. Fresh heuristic awaiting_action handoff omits generic boilerplate from summaryMarkdown
    const dir = await makeTempDir('orc-s34-short-heuristic-');
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '已完成推送',
            conclusion: '本地与远端已完全同步。',
            dispositions: [],
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }
      return { text: shortReply };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const h = app.workSessionRunner.dispatchTurn({
        title: '推送 main',
        goal: 'push main',
        input: 'push main',
        style: 'sage',
      });
      await h.promise;
      const hof = app.handoffs.getLatestForSession(h.session.id)!;
      expect(hof.outcome).toBe('awaiting_action');
      expect(hof.summarySource).toBe('heuristic');
      expect(hof.summaryMarkdown).not.toContain('**需关注与下一步**');
      expect(hof.summaryMarkdown).not.toContain('可在主会话用 $do');
      expect(hof.summaryMarkdown).not.toContain('Ctrl+N');
    } finally {
      await app.close();
    }
  });

  it('cycles quick dispositions on Tab and cancels quick disposition mode back to composer after the last action', () => {
    const actions: TaskInboxAction[] = [];
    const handoff = makeHandoffFixture({
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      quickActions: [
        { id: '1', label: '先看 diff', kind: 'reply', prompt: '选 1：先看 diff' },
        { id: '2', label: '提交并推送', kind: 'reply', prompt: '选 2：提交并推送', recommended: true },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    });

    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [handoff],
        busy: false,
      },
      (action) => {
        actions.push(action);
      },
      () => {},
    );
    overlay.focused = true;

    const quickActions = overlay.getSelectedQuickActions();
    expect(quickActions.map((a) => a.id)).toEqual(['1', '2', 'done', 'open', 'ack', 'cancel']);
    // Virtual `c:自定义输入` slot is appended after real actions when multi-select actions exist
    const totalSlots = quickActions.length + 1;
    expect(overlay.getFocusArea()).toBe('composer');

    // 1. Recommended option 2 (index 1) is pre-selected on open; empty composer Tab enters Quick Action Bar
    //    at recommended/checked index 1, and subsequent Tabs walk through remaining dispositions in order.
    expect(overlay.getSelectedReplyIds()).toEqual(['2']);
    overlay.handleInput('\t');
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(1);
    expect(overlay.getComposerEditor().focused).toBe(false);

    // Move left to option 1 and check it via Space, then Tab all the way to the last slot (virtual custom input)
    overlay.handleInput('\x1b[D');
    expect(overlay.getSelectedActionIndex()).toBe(0);
    overlay.handleInput(' ');
    expect(overlay.getSelectedReplyIds()).toEqual(['2', '1']);

    for (let idx = 1; idx < totalSlots; idx += 1) {
      overlay.handleInput('\t');
      expect(overlay.getFocusArea()).toBe('actions');
      expect(overlay.getSelectedActionIndex()).toBe(idx);
    }

    // 2. Pressing Tab on the last slot cancels quick disposition mode & returns to composer
    overlay.handleInput('\t');
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.getComposerEditor().focused).toBe(true);
    expect(actions).toEqual([]);

    // 3. Pressing Tab again re-enters at recommended index 1 (unselected -> Enter targets highlighted option 2 & arms confirm);
    //    second Enter submits option 2 directly without requiring Space first
    overlay.handleInput('\t');
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(1);
    overlay.handleInput('\r');
    expect(actions).toHaveLength(0);
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
    overlay.handleInput('\r');
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: 'reply_session',
      actionId: '2',
      prompt: '选 2：提交并推送',
    });

    // 4. With composer draft text: Shift+Tab still lands on recommended (index 1),
    //    Tab rotates to last slot and exits back to composer preserving draft text.
    overlay.handleInput('i'); // back to composer
    expect(overlay.getFocusArea()).toBe('composer');
    overlay.handleInput('保留草稿');
    expect(overlay.getComposerEditor().getText()).toBe('保留草稿');
    overlay.handleInput('\t'); // non-empty composer does NOT enter actions
    expect(overlay.getFocusArea()).toBe('composer');

    overlay.handleInput('\x1b[Z'); // Shift+Tab -> recommended index 1
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(1);
    for (let idx = 2; idx < totalSlots; idx += 1) {
      overlay.handleInput('\t');
      expect(overlay.getSelectedActionIndex()).toBe(idx);
    }
    overlay.handleInput('\t'); // wraps to index 0 so earlier Quick slots remain reachable via Tab
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(0);
    overlay.handleInput('\t'); // full cycle completed -> back to composer with draft intact
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getComposerEditor().getText()).toBe('保留草稿');

    // 5. Shift+Tab inside actions steps backward symmetrically to Tab and exits back to composer
    //    at index 0 (clearing selectedReplyIds while preserving draft text); key repeat on Shift+Tab
    //    from composer is ignored, and fresh Shift+Tab with draft text enters at recommended index 1.
    overlay.handleInput('\x1b[9;2:2u'); // Kitty key repeat for Shift+Tab -> ignored in composer
    expect(overlay.getFocusArea()).toBe('composer');
    overlay.handleInput('\x1b[Z'); // Shift+Tab -> recommended index 1
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(1);
    overlay.handleInput(' '); // check option 2
    expect(overlay.getSelectedReplyIds()).toEqual(['2']);
    for (let idx = 2; idx < totalSlots; idx += 1) {
      overlay.handleInput('\t');
      expect(overlay.getSelectedActionIndex()).toBe(idx);
    }
    for (let idx = totalSlots - 2; idx >= 0; idx -= 1) {
      overlay.handleInput('\x1b[Z');
      expect(overlay.getFocusArea()).toBe('actions');
      expect(overlay.getSelectedActionIndex()).toBe(idx);
      expect(overlay.getSelectedReplyIds()).toEqual(['2']);
    }
    overlay.handleInput('\x1b[Z'); // at index 0 -> clears selectedReplyIds & returns to composer
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(overlay.getComposerEditor().focused).toBe(true);
    expect(overlay.getComposerEditor().getText()).toBe('保留草稿');

    // 6. Render hint shows minimal Tab/Shift+Tab safely within narrow & wide widths
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');
    expect(overlay.getSelectedActionIndex()).toBe(1);
    for (const width of [66, 120]) {
      overlay.setMaxHeightProvider(() => 24);
      const lines = overlay.render(width);
      expect(lines.length).toBeLessThanOrEqual(24);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      if (width === 120) {
        const plain = lines.map(stripAnsi).join('\n');
        expect(plain).toContain('Tab/Shift+Tab');
        expect(plain).not.toContain('Tab/←→');
        expect(plain).not.toContain('1/2/d/v/m/x');
        expect(plain).not.toContain('Shift+Tab composer');
        expect(plain).not.toContain('Shift+Tab 回输入');
      }
    }
  });

  it('hides unnecessary Inbox sections (placeholders, duplicates, covered artifacts, done-state nextStep) and preserves non-empty Usage in both waiting and done states', () => {
    // 1. Placeholder / empty / duplicate / already-mentioned sections are all hidden
    const noisySummary = [
      '**结论**：已完成 `src/cli/tui/inbox-summary-formatter.ts` 重构并通过测试。',
      '',
      '**处置方案**：',
      '- 无',
      '',
      '**关键产出**：已完成 `src/cli/tui/inbox-summary-formatter.ts` 重构并通过测试。',
      '',
      '**Usage**：无',
      '',
      '**需关注与下一步**：暂无',
      '',
      '**产物**：None',
    ].join('\n');

    const cleanedPlain = renderInboxSummaryLines({
      summaryMarkdown: noisySummary,
      artifacts: ['src/cli/tui/inbox-summary-formatter.ts'],
      outcome: 'done',
      workSessionStatus: 'done',
      width: 110,
    })
      .map(stripAnsi)
      .join('\n');

    expect(cleanedPlain).toContain(`▌ ${t('tui.inboxFmt.secConclusion')}`);
    expect(cleanedPlain).not.toContain(`▌ ${t('tui.inboxFmt.secDispositions')}`);
    expect(cleanedPlain).not.toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
    expect(cleanedPlain).not.toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(cleanedPlain).not.toContain(`▌ ${t('tui.inboxFmt.secOutputs')}`);
    expect(cleanedPlain).not.toContain(`▌ ${t('tui.inboxFmt.secNextStep')}`);
    expect(cleanedPlain).not.toContain(`▌ ${t('tui.inboxFmt.secArtifacts')}`);

    // 2. Non-empty Usage is preserved in both awaiting_action/waiting (e.g. post-MR delivery) and final done
    const featureSummaryWithUsage = [
      '**结论**：已新增 `$kb` 知识库命令与 `kb.yaml` 配置支持。',
      '',
      '**Usage**：',
      '- 运行 `orc kb add notes --kind local-markdown --dir ./notes` 添加本地知识库',
      '- 在交互界面输入 `$kb search <关键词>` 检索文档',
      '',
      '**需关注与下一步**：重启 `orc` 即可体验新功能。',
    ].join('\n');

    const waitingOverlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [
          makeHandoffFixture({
            id: 'hof_waiting_usage',
            workSessionStatus: 'waiting',
            currentSessionStatus: 'waiting',
            outcome: 'awaiting_action',
            summaryMarkdown: featureSummaryWithUsage,
            quickActions: [
              { id: '1', label: '提交并推送', kind: 'reply', prompt: '提交并推送', recommended: true },
              { id: 'done', label: '验收完成', kind: 'complete' },
              { id: 'ack', label: '标已读', kind: 'dismiss' },
            ],
          }),
        ],
        busy: false,
      },
      () => {},
      () => {},
    );
    waitingOverlay.setMaxHeightProvider(() => 30);
    const waitingPlain = waitingOverlay.render(118).map(stripAnsi).join('\n');
    expect(waitingPlain).toContain(`▌ ${t('tui.inboxFmt.secConclusion')}`);
    expect(waitingPlain).toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
    expect(waitingPlain).toContain(`▌ ${t('tui.inboxFmt.secNextStep')}`);
    expect(waitingPlain).toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(waitingPlain).toContain('orc kb add notes');

    // Final done hides redundant nextStep (no pending reply actions) and shows Usage right under Conclusion
    const doneOverlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [
          makeHandoffFixture({
            id: 'hof_done_usage',
            workSessionStatus: 'done',
            currentSessionStatus: 'done',
            outcome: 'done',
            summaryMarkdown: featureSummaryWithUsage,
            quickActions: [
              { id: 'ack', label: '标已读', kind: 'dismiss', recommended: true },
              { id: 'archive', label: '归档', kind: 'archive' },
              { id: 'open', label: '进会话', kind: 'inspect' },
            ],
          }),
        ],
        busy: false,
      },
      () => {},
      () => {},
    );
    doneOverlay.setMaxHeightProvider(() => 30);
    const donePlain = doneOverlay.render(118).map(stripAnsi).join('\n');
    expect(donePlain).toContain(`▌ ${t('tui.inboxFmt.secConclusion')}`);
    expect(donePlain).toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(donePlain).toContain('orc kb add notes --kind local-markdown --dir ./notes');
    expect(donePlain).toContain('$kb search <关键词>');
    expect(donePlain).not.toContain(`▌ ${t('tui.inboxFmt.secNextStep')}`);
    expect(donePlain).not.toContain(`▌ ${t('tui.inboxFmt.secDispositions')}`);
    expect(donePlain).not.toContain(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
  });

  it('preserves Usage on awaiting_action and done when present, omits Usage on pure investigation, and preserves heuristic Usage', async () => {
    const dir = await makeTempDir('orc-s71-usage-distill-');
    const distillInputs: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        distillInputs.push(req.input);
        if (req.input.includes('WAITING_WITH_USAGE')) {
          return {
            text: JSON.stringify({
              headline: '已完成功能开发，等待确认提交',
              conclusion: '已新增 `$export` 导出命令并在 worktree 通过单测。',
              dispositions: [],
              usage: ['运行 `$export json` 导出当前会话'],
              outputs: ['无'],
              nextStep: '请确认是否提交并推送。',
              quickActions: [{ label: '提交推送', prompt: '提交并推送', recommended: true }],
            }),
          };
        }
        if (req.input.includes('FINAL_DONE_WITH_USAGE')) {
          return {
            text: JSON.stringify({
              headline: '已合入并发布 `$export` 导出命令',
              conclusion: '已提交合入 `main` 并重建本机 `orc`，全部测试通过。',
              dispositions: [],
              usage: [
                '在 `orc` 对话框输入 `$export json` 导出当前会话',
                '通过 `orc config set export.dir ~/exports` 自定义导出目录',
              ],
              outputs: [],
              nextStep: '重启 orc 即可生效。',
              quickActions: [],
            }),
          };
        }
        throw new Error('Force heuristic fallback');
      }

      if (req.input.includes('WAITING_WITH_USAGE')) {
        return { text: `## 开发完成\n${'已实现 $export 导出命令与配置项。'.repeat(20)}` };
      }
      if (req.input.includes('FINAL_DONE_WITH_USAGE')) {
        return { text: '已合入并推送完成。' };
      }
      if (req.input.includes('HEURISTIC_DONE_USAGE')) {
        return {
          text: [
            '已新增主题配色配置并完成构建。',
            '',
            '**Usage**：',
            '- 在 `~/.orc/config.json` 设置 `theme: "compact"`',
            '- 重启 `orc` 生效',
          ].join('\n'),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // 1. Non-done turn with non-empty Usage: preserves Usage alongside nextStep while dropping placeholder outputs
      const hWaiting = app.workSessionRunner.dispatchTurn({
        title: '新增导出命令',
        goal: 'WAITING_WITH_USAGE',
        input: 'WAITING_WITH_USAGE',
        style: 'sage',
      });
      await hWaiting.promise;
      const waitingHof = app.handoffs.getLatestForSession(hWaiting.session.id)!;
      expect(waitingHof.outcome).toBe('awaiting_action');
      expect(waitingHof.summarySource).toBe('llm');
      expect(waitingHof.summaryMarkdown).toContain('**Usage**：运行 `$export json` 导出当前会话');
      expect(waitingHof.summaryMarkdown).not.toContain('**关键产出**');
      expect(waitingHof.summaryMarkdown).toContain('**需关注与下一步**：请确认是否提交并推送。');

      // 2. Multi-turn final completion: short closing reply still triggers distillation with prior turn context & emits Usage without noisy nextStep
      const wsDone = app.workSessions.createWorkSession({
        title: '新增导出命令',
        goal: 'FINAL_DONE_WITH_USAGE',
        cwd: dir,
      });
      app.store.appendMessage({
        sessionId: wsDone.transcriptSessionId,
        role: 'assistant',
        content: '已完成 `$export json` 与 `export.dir` 配置开发，请确认交付。',
      });
      app.workSessions.completeWorkSession(wsDone.id, {
        verificationSummary: 'Tests passed and pushed',
        actor: 'agent',
      });
      const doneHof = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: wsDone.id,
        turnOutcome: 'completed',
        replyText: 'FINAL_DONE_WITH_USAGE: 已合入并推送完成。',
        durationMs: 2500,
      });
      expect(doneHof).toBeDefined();
      expect(doneHof!.outcome).toBe('done');
      expect(doneHof!.summarySource).toBe('llm');
      expect(doneHof!.summaryMarkdown).toContain('**Usage**：');
      expect(doneHof!.summaryMarkdown).toContain('$export json');
      expect(doneHof!.summaryMarkdown).toContain('orc config set export.dir ~/exports');
      expect(doneHof!.summaryMarkdown).not.toContain('**需关注与下一步**');
      expect(doneHof!.summaryMarkdown).not.toContain('**关键产出**');
      // Prior turn context was supplied to distillation for Usage synthesis
      expect(distillInputs.some((inp) => inp.includes('前期实现与说明节选'))).toBe(true);

      // 3. Heuristic fallback on done preserves explicit Usage section cleanly
      const wsHeuristic = app.workSessions.createWorkSession({
        title: '主题配置',
        goal: 'HEURISTIC_DONE_USAGE',
        cwd: dir,
      });
      app.workSessions.completeWorkSession(wsHeuristic.id, {
        verificationSummary: 'Build ok',
        actor: 'agent',
      });
      const heuristicHof = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: wsHeuristic.id,
        turnOutcome: 'completed',
        replyText: [
          '已新增主题配色配置并完成构建。',
          '',
          '**Usage**：',
          '- 在 `~/.orc/config.json` 设置 `theme: "compact"`',
          '- 重启 `orc` 生效',
        ].join('\n'),
        durationMs: 1200,
      });
      expect(heuristicHof).toBeDefined();
      expect(heuristicHof!.summarySource).toBe('heuristic');
      expect(heuristicHof!.summaryMarkdown).toContain('**Usage**：');
      expect(heuristicHof!.summaryMarkdown).toContain('theme: "compact"');
      const renderedHeuristic = renderInboxSummaryLines({
        summaryMarkdown: heuristicHof!.summaryMarkdown,
        summarySource: heuristicHof!.summarySource,
        outcome: heuristicHof!.outcome,
        workSessionStatus: heuristicHof!.currentSessionStatus,
        width: 110,
      })
        .map(stripAnsi)
        .join('\n');
      expect(renderedHeuristic).toContain('已新增主题配色配置并完成构建');
      expect(renderedHeuristic).toContain('theme: "compact"');
      expect(renderedHeuristic).not.toContain(`▌ ${t('tui.inboxFmt.secNextStep')}`);
    } finally {
      await app.close();
    }
  });

  it('S-204 regression: self-heals persisted Completed handoffs with selectable **处置方案** options even when followUpHint is default boilerplate', () => {
    const persistedS203 = makeHandoffFixture({
      id: 'hof_s203_repro',
      workSessionId: 'wses_s203',
      sessionCode: 'S-203',
      sessionTitle: '排查 S-200 信息显示在 S-199 中的串台问题',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      headline: '排查完成：recordSessionDispositionNotice() 固定写入 3 个 feed，修复方向待选',
      followUpHint: '会话已完成：可在主会话用 $do 标已读/归档，或按 Ctrl+N 查看详情。',
      structuredSummary: {
        conclusion:
          '排查已完成：recordSessionDispositionNotice() 会固定把处置通知同时写入 activeFeedSessionId（当前窗口）、Main 与目标会话共 3 个 feed。另有 8 处调用有同样行为。',
        dispositions: [
          {
            target: '修复方向 [1]',
            tag: '推荐',
            action: '最小修复：仅写入目标会话与 Main feed，不再同时写 activeFeedSessionId',
            reason: '改动小、回归风险最低',
          },
          {
            target: '修复方向 [2]',
            tag: '可选',
            action: '彻底治理：审计并统一清理全部 9 处 activeFeedSessionId 跨会话写入',
            reason: '一次性根除同类串台',
          },
        ],
        outputs: [
          '定位到 recordSessionDispositionNotice() 写入逻辑',
          '盘点出其余 8 处同类调用点',
        ],
      },
      summaryMarkdown: [
        '**结论**：排查已完成：recordSessionDispositionNotice() 会固定把处置通知同时写入 activeFeedSessionId（当前窗口）、Main 与目标会话共 3 个 feed。另有 8 处调用有同样行为。',
        '',
        '**处置方案**：',
        '- **修复方向 [1]** [推荐]：最小修复：仅写入目标会话与 Main feed，不再同时写 activeFeedSessionId — 依据：改动小、回归风险最低',
        '- **修复方向 [2]** [可选]：彻底治理：审计并统一清理全部 9 处 activeFeedSessionId 跨会话写入 — 依据：一次性根除同类串台',
        '',
        '**关键产出**：',
        '1. 定位到 recordSessionDispositionNotice() 写入逻辑',
        '2. 盘点出其余 8 处同类调用点',
      ].join('\n'),
      quickActions: [
        {
          id: 'ack',
          label: '标已读',
          kind: 'dismiss',
          description: '从待处置列表移除（会话已完成）',
          recommended: true,
        },
        {
          id: 'archive',
          label: '归档',
          kind: 'archive',
          description: '归档工作会话并移出待处置列表',
        },
        {
          id: 'open',
          label: '进会话',
          kind: 'inspect',
          description: '切入工作会话查看完整详情',
        },
        {
          id: 'wrap',
          label: '统一收尾',
          kind: 'wrap',
          description: '一键三合一收尾：知识总结 + Skill 优化 + orc 优化（GitHub 提 Issue）',
        },
      ],
    });

    const resolved = resolveEffectiveQuickActions(persistedS203);
    expect(resolved.map((a) => a.id)).toEqual(['1', '2', 'ack', 'archive', 'open', 'wrap']);
    expect(resolved[0]).toMatchObject({
      id: '1',
      kind: 'reply',
      recommended: true,
    });
    expect(resolved[0]!.label).not.toContain('修复方向');
    expect(resolved[1]).toMatchObject({
      id: '2',
      kind: 'reply',
    });
    expect(resolved[1]!.recommended).toBeUndefined();
    expect(resolved[1]!.label).not.toBe(resolved[0]!.label);
    expect(resolved.find((a) => a.id === 'ack')?.recommended).toBeUndefined();

    // TUI overlay reflects self-healed recommended option [1] pre-selected in Quick bar
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [persistedS203],
        busy: false,
      },
      () => {},
      () => {},
    );
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);
    const rendered = stripAnsi(overlay.render(132).join('\n'));
    expect(rendered).toContain('[☑ 1:');
    expect(rendered).toContain('[▸ 2:');

    // Non-done (waiting, without pending draft plan) also recovers selectable dispositions when replies are empty
    const persistedWaiting = makeHandoffFixture({
      id: 'hof_s204_waiting',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      followUpHint: '本轮对话已结束（等待确认或继续）：可在主会话用 $do 快捷处置，或按 Ctrl+N 直接对话继续。',
      structuredSummary: {
        conclusion: '已盘点 2 个仓库待处置。',
        dispositions: [
          {
            target: 'solo-skills (dirty 2)',
            tag: '建议保留提交',
            action: '先 `git stash -u` 拉取后提交推送',
          },
          {
            target: 'demo-invest (dirty 1)',
            tag: '建议丢弃',
            action: '直接清理 `uv.lock` 并 `git pull --ff-only`',
          },
        ],
      },
      summaryMarkdown: [
        '**结论**：已盘点 2 个仓库待处置。',
        '',
        '**处置方案**：',
        '- **solo-skills (dirty 2)** [建议保留提交]：先 `git stash -u` 拉取后提交推送',
        '- **demo-invest (dirty 1)** [建议丢弃]：直接清理 `uv.lock` 并 `git pull --ff-only`',
      ].join('\n'),
      quickActions: [
        { id: 'done', label: '验收完成', kind: 'complete', recommended: true },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    });
    const waitingResolved = resolveEffectiveQuickActions(persistedWaiting);
    expect(waitingResolved.filter((a) => a.kind === 'reply').map((a) => a.id)).toEqual(['1', '2']);
    expect(waitingResolved[0]!.label).toContain('solo-skills');
    expect(waitingResolved[1]!.label).toContain('demo-invest');
  });

  it('S-204 regression: write-time tryDistillWithLlm synthesizes reply quickActions from cleanDispositions when LLM returns quickActions: [] on a done session', async () => {
    const dir = await makeTempDir('orc-s204-write-time-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '排查完成：发现 9 处跨会话 feed 写入，修复方向待选',
            conclusion:
              'recordSessionDispositionNotice() 固定写入 activeFeedSessionId、Main 和目标会话，另有 8 处同类调用。',
            dispositions: [
              {
                target: '修复方向 [1]',
                tag: '推荐',
                action: '方案：最小修复 recordSessionDispositionNotice()，仅写目标会话与 Main feed',
                reason: '改动面最小',
              },
              {
                target: '修复方向 [2]',
                tag: '可选',
                action: '方案：统一治理全部 9 处 activeFeedSessionId 写入并补齐单测',
                reason: '彻底根治串台',
              },
            ],
            outputs: ['本次仅排查，未改动代码'],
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
        title: '排查 S-200 串台问题',
        goal: '排查 S-200 串台问题并给出修复方案',
        cwd: dir,
      });
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'Root cause identified',
        actor: 'agent',
      });

      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        toolCallCount: 8,
        replyText: [
          '## 根因定位',
          '排查已完成：recordSessionDispositionNotice() 固定把处置通知写入 activeFeedSessionId、Main 与目标会话共 3 个 feed，另有 8 处调用有同样行为。',
          '',
          '## 修复方向',
          '可选择仅修复当前调用点（改动最小）或统一治理全部 9 处跨会话写入调用。',
        ].join('\n'),
        durationMs: 1800,
      });

      expect(handoff).toBeDefined();
      expect(handoff!.outcome).toBe('done');
      expect(handoff!.summarySource).toBe('llm');
      expect(handoff!.quickActions?.map((a) => a.id)).toEqual([
        '1',
        '2',
        'ack',
        'archive',
        'open',
        'wrap',
      ]);
      expect(handoff!.quickActions?.[0]).toMatchObject({
        id: '1',
        kind: 'reply',
        recommended: true,
      });
      expect(handoff!.quickActions?.[0]!.label).not.toMatch(/^方案[：:]/u);
      expect(handoff!.quickActions?.[1]).toMatchObject({
        id: '2',
        kind: 'reply',
      });
      expect(handoff!.quickActions?.[1]!.recommended).toBeUndefined();
      expect(handoff!.quickActions?.find((a) => a.id === 'ack')?.recommended).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('S-204 negative: keeps ack recommended and avoids spurious reply actions when done handoff has no selectable dispositions', () => {
    const doneQuickActions = [
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss' as const,
        description: '从待处置列表移除（会话已完成）',
        recommended: true,
      },
      { id: 'archive', label: '归档', kind: 'archive' as const },
      { id: 'open', label: '进会话', kind: 'inspect' as const },
      { id: 'wrap', label: '统一收尾', kind: 'wrap' as const },
    ];

    // 1. No **处置方案** section (with numbered items in **关键产出** that must NOT be misclassified)
    const noDispositionHandoff = makeHandoffFixture({
      id: 'hof_s204_neg_none',
      followUpHint: '会话已完成：可在主会话用 $do 标已读/归档，或按 Ctrl+N 查看详情。',
      summaryMarkdown: [
        '**结论**：已完成全部单元测试修复。',
        '',
        '**关键产出**：',
        '1. 修复 parser 边界条件',
        '2. 补充回归测试并通过全量检查',
      ].join('\n'),
      quickActions: doneQuickActions,
    });
    const resolvedNone = resolveEffectiveQuickActions(noDispositionHandoff);
    expect(resolvedNone.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap']);
    expect(resolvedNone.find((a) => a.id === 'ack')?.recommended).toBe(true);

    // 2. Untagged plain factual bullets inside **处置方案** must NOT convert into reply actions
    const factualDispositionHandoff = makeHandoffFixture({
      id: 'hof_s204_neg_factual',
      followUpHint: '会话已完成：可在主会话用 $do 标已读/归档，或按 Ctrl+N 查看详情。',
      summaryMarkdown: [
        '**结论**：已完成排查并合入。',
        '',
        '**处置方案**：',
        '- **说明**：已直接合入 main 分支',
        '- **验证**：全量单测已通过',
      ].join('\n'),
      quickActions: doneQuickActions,
    });
    const resolvedFactual = resolveEffectiveQuickActions(factualDispositionHandoff);
    expect(resolvedFactual.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap']);
    expect(resolvedFactual.find((a) => a.id === 'ack')?.recommended).toBe(true);

    // 3. Direct helper edge cases: untagged factual notes and single non-recommended item return []
    expect(
      extractReplyQuickActionsFromDispositions([
        { target: '说明', action: '已完成全部检查' },
        { target: '验证', action: '单测全部通过' },
      ]),
    ).toEqual([]);
    expect(
      extractReplyQuickActionsFromDispositions([
        { target: 'transit', tag: '建议丢弃', action: '直接 rm uv.lock' },
      ]),
    ).toEqual([]);
    expect(
      extractReplyQuickActionsFromDispositionSection(
        [
          '**处置方案**：',
          '- **修复方向** [推荐]：仅写入目标会话与 Main feed',
          '',
          '**关键产出**：',
          '- [1] 不应被误提取的条目',
          '- [2] 另一条产出记录',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

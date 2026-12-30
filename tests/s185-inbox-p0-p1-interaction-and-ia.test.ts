import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import type { HarnessRunResult } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  ORC_HANDOFF_SUMMARIZER_MARKER,
} from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import {
  openUrlInBrowser,
  resolveBrowserOpenCommand,
  validateExternalHttpUrl,
} from '../src/cli/tui/external-open.js';
import {
  formatOsc8Hyperlink,
  renderInboxSummaryLines,
  splitInlineMultiStepText,
} from '../src/cli/tui/inbox-summary-formatter.js';
import { MOUSE_WHEEL_SCROLL_LINES } from '../src/cli/tui/mouse.js';
import {
  extractInboxActionableItems,
  extractUsageBulletsFromText,
} from '../src/domain/handoff-content.js';
import type { SessionHandoffView } from '../src/domain/types.js';
import { t } from '../src/i18n/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'orc-s185-t5-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

class SpyTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInputCb: ((data: string) => void) | undefined;

  constructor(columns = 128, rows = 32) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void): void {
    this.onInputCb = onInput;
  }

  stop(): void {
    this.onInputCb = undefined;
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

  sendInput(data: string): void {
    this.onInputCb?.(data);
  }
}

function createFakeBridge(
  handler: (req: ExecuteAgentRequest) => Promise<{ text: string }> | { text: string },
): AgentExecutionPort {
  let seq = 0;
  return {
    listDescriptors: () => [],
    discoverLocalAcpAgents: async () => [],
    probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
    probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
    async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
      seq += 1;
      const out = await handler(req);
      const result: HarnessRunResult = {
        runId: `run_s185_t5_${seq}`,
        sessionId: req.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0, inputTokens: 80, outputTokens: 30, totalTokens: 110 },
      };
      return { result, warnings: [] };
    },
    closeSession: async () => {},
    closeAll: async () => {},
  };
}

const MR_URLS = [
  'https://gitlab.example.com/acme/api-service/-/merge_requests/11',
  'https://gitlab.example.com/acme/web-app/-/merge_requests/22',
  'https://gitlab.example.com/acme/portal-api/-/merge_requests/33',
  'https://gitlab.example.com/acme/app-charts/-/merge_requests/44',
] as const;

function makeS31Handoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2026-12-30T08:00:00.000Z';
  const summaryMarkdown = [
    '**结论**：TASK#18 / TICKET#80 跨 4 仓开发完成，质量门禁通过，等待 MR 合入。',
    '',
    '**交付产物**：',
    `- **api-service MR !11**：${MR_URLS[0]}`,
    `- **web-app MR !22**：${MR_URLS[1]}`,
    `- **portal-api MR !33**：${MR_URLS[2]}`,
    `- **app-charts MR !44**：${MR_URLS[3]}`,
    '',
    '**Usage**：',
    '- 应用导航入口：启用 `APP_MENU_FLAG` 后访问 `/navigation`',
    '- 同步应用菜单：执行 `python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json`',
    '',
    '**关键产出**：',
    ...Array.from({ length: 12 }, (_, i) => `- 验证项 ${i + 1}：模块 ${i + 1} 单测与契约校验通过`),
    '',
    '**需关注与下一步**：等待 4 个 MR 合入；合入后按上线前置推进：① 配置回调地址；② 绑定服务账号；③ 写入配置模板；④ 更新 APP_MENU_FLAG；⑤ 发布并验证。',
  ].join('\n');

  return {
    id: 'hof_s31_t5',
    domainId: 'dom_1',
    workSessionId: 'wses_s31_t5',
    sessionCode: 'S-31',
    sessionTitle: 'demo 登录权限系统与 portal 导航统一',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '跨 4 仓 MR 已创建，待评审合入',
    summaryMarkdown,
    artifacts: ['charts/app/values.yaml', 'docs/task18-rollout.md'],
    quickActions: buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: [
        {
          id: '1',
          label: '跟进4个MR评审与合入',
          kind: 'reply',
          prompt: '请检查 4 个 MR 的评审评论与流水线状态并推动合入',
          recommended: true,
        },
        {
          id: '2',
          label: '准备上线前置执行清单',
          kind: 'reply',
          prompt: '整理 5 项上线前置步骤的命令清单与校验点',
          recommended: true,
        },
        {
          id: '3',
          label: '核查分支领先提交归属',
          kind: 'reply',
          prompt: '核查各仓库当前分支领先提交的归属',
        },
      ],
    }),
    summarySource: 'llm',
    deliveryState: 'pending',
    durationMs: 515_000,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-185 T5 — P0 Links/Mouse Interactions & P1 Inbox Information Architecture', () => {
  it('validates external URLs safely without shell injection and handles cross-platform + headless launchers', () => {
    expect(validateExternalHttpUrl(MR_URLS[0])).toEqual({ valid: true, url: MR_URLS[0] });
    expect(validateExternalHttpUrl('file:///etc/passwd')).toEqual({
      valid: false,
      reason: 'unsupported_protocol',
    });
    expect(validateExternalHttpUrl('javascript:alert(1)')).toEqual({
      valid: false,
      reason: 'unsupported_protocol',
    });
    expect(validateExternalHttpUrl('https://example.com/\nrm -rf /')).toEqual({
      valid: false,
      reason: 'invalid_url',
    });

    expect(resolveBrowserOpenCommand(MR_URLS[0], 'darwin', {})).toEqual({
      ok: true,
      command: 'open',
      args: [MR_URLS[0]],
    });
    expect(resolveBrowserOpenCommand(MR_URLS[0], 'linux', { DISPLAY: ':0' })).toEqual({
      ok: true,
      command: 'xdg-open',
      args: [MR_URLS[0]],
    });
    expect(resolveBrowserOpenCommand(MR_URLS[0], 'linux', {})).toEqual({
      ok: false,
      reason: 'headless',
    });
    expect(resolveBrowserOpenCommand(MR_URLS[0], 'linux', { WSL_DISTRO_NAME: 'Ubuntu' })).toEqual({
      ok: true,
      command: 'wslview',
      args: [MR_URLS[0]],
    });
    expect(resolveBrowserOpenCommand(MR_URLS[0], 'win32', {})).toEqual({
      ok: true,
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', MR_URLS[0]],
    });

    let spawnedShell: unknown;
    let spawnedDetached: unknown;
    let unrefCalled = false;
    const res = openUrlInBrowser(MR_URLS[0], {
      platform: 'linux',
      env: { DISPLAY: ':0' },
      spawnProcess: (_cmd, _args, opts) => {
        spawnedShell = opts.shell;
        spawnedDetached = opts.detached;
        return {
          unref: () => {
            unrefCalled = true;
          },
          once: () => {},
        };
      },
    });
    expect(res).toMatchObject({ ok: true, command: 'xdg-open', url: MR_URLS[0] });
    expect(spawnedShell).toBe(false);
    expect(spawnedDetached).toBe(true);
    expect(unrefCalled).toBe(true);
  });

  it('renders P1 pyramid order, OSC 8 + visible full URLs, multi-step Next splitting, and Ctrl+E secondary collapse summary', () => {
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';

    try {
      // Multi-step inline splitting unit checks
      const circled = splitInlineMultiStepText(
        '等待合入；上线前置：① 配置回调地址；② 绑定服务账号；③ 写入配置模板。',
      );
      expect(circled).toEqual({
        lead: '等待合入；上线前置：',
        steps: ['① 配置回调地址', '② 绑定服务账号', '③ 写入配置模板。'],
      });
      // Range phrasing like `第 ① 至 ⑤ 项` must NOT be falsely split
      expect(splitInlineMultiStepText('合入后按第 ① 至 ⑤ 项推进。')).toBeNull();

      const numbered = splitInlineMultiStepText('请确认步骤：1) 合入 MR；2) 写入密钥；3) 发布镜像。');
      expect(numbered).toEqual({
        lead: '请确认步骤：',
        steps: ['1) 合入 MR', '2) 写入密钥', '3) 发布镜像。'],
      });

      const handoff = makeS31Handoff();
      const rawLines = renderInboxSummaryLines({
        summaryMarkdown: handoff.summaryMarkdown,
        artifacts: handoff.artifacts,
        quickActions: handoff.quickActions ?? [],
        outcome: handoff.outcome,
        workSessionStatus: handoff.currentSessionStatus,
        collapseSecondary: false,
        showCollapseHint: true,
        width: 112,
      });
      const joinedRaw = rawLines.join('\n');
      const plain = rawLines.map(stripAnsi).join('\n');

      // 1. Exact P1 pyramid ordering: Conclusion -> Deliverables -> Quick Actions -> Next -> Usage -> Key Outputs -> Artifacts
      const idxConclusion = plain.indexOf(`▌ ${t('tui.inboxFmt.secConclusion')}`);
      const idxDeliverables = plain.indexOf(`▌ ${t('tui.inboxFmt.secDeliverables')}`);
      const idxQuick = plain.indexOf(`▌ ${t('tui.inboxFmt.secQuickActions')}`);
      const idxNext = plain.indexOf(`▌ ${t('tui.inboxFmt.secNextStep')}`);
      const idxUsage = plain.indexOf(`▌ ${t('tui.inboxFmt.secUsage')}`);
      const idxOutputs = plain.indexOf(`▌ ${t('tui.inboxFmt.secOutputs')}`);
      const idxArtifacts = plain.indexOf(`▌ ${t('tui.inboxFmt.secArtifacts')}`);
      expect(idxConclusion).toBeGreaterThanOrEqual(0);
      expect(idxDeliverables).toBeGreaterThan(idxConclusion);
      expect(idxQuick).toBeGreaterThan(idxDeliverables);
      expect(idxNext).toBeGreaterThan(idxQuick);
      expect(idxUsage).toBeGreaterThan(idxNext);
      expect(idxOutputs).toBeGreaterThan(idxUsage);
      expect(idxArtifacts).toBeGreaterThan(idxOutputs);

      // 2. Deliverables emit BOTH OSC 8 hyperlinks AND full visible URLs (width safe even on narrow terminal)
      for (const url of MR_URLS) {
        expect(joinedRaw).toContain(`\x1b]8;;${url}\x07`);
        expect(plain).toContain(url);
      }
      for (const line of rawLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(112);
      }

      // Narrow width wraps long URL cleanly with per-line self-contained OSC 8
      const narrowLines = renderInboxSummaryLines({
        summaryMarkdown: handoff.summaryMarkdown,
        width: 52,
      });
      for (const line of narrowLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(52);
      }
      expect(narrowLines.join('\n')).toContain(`\x1b]8;;${MR_URLS[0]}\x07`);

      // 3. Multi-step Next/Pending Confirmation splits ①②③④⑤ onto separate indented lines
      expect(plain).toContain('    ① 配置回调地址');
      expect(plain).toContain('    ② 绑定服务账号');
      expect(plain).toContain('    ⑤ 发布并验证');

      // 4. Collapsed secondary mode hides full Key Outputs & Artifacts behind concise count summary
      const collapsedPlain = renderInboxSummaryLines({
        summaryMarkdown: handoff.summaryMarkdown,
        artifacts: handoff.artifacts,
        quickActions: handoff.quickActions ?? [],
        outcome: handoff.outcome,
        workSessionStatus: handoff.currentSessionStatus,
        collapseSecondary: true,
        width: 112,
      })
        .map(stripAnsi)
        .join('\n');
      expect(collapsedPlain).toContain(t('tui.inboxFmt.collapsedOutputsCount', { count: 12 }));
      expect(collapsedPlain).toContain(t('tui.inboxFmt.collapsedArtifactsCount', { count: 2 }));
      expect(collapsedPlain).toContain(t('tui.inboxFmt.secondaryExpandHint'));
      expect(collapsedPlain).not.toContain('验证项 1：');

      // 5. NO_COLOR=1 strips OSC 8 while keeping visible full URLs intact
      process.env['NO_COLOR'] = '1';
      expect(formatOsc8Hyperlink(MR_URLS[0])).toBe(MR_URLS[0]);
      const noColorJoined = renderInboxSummaryLines({
        summaryMarkdown: handoff.summaryMarkdown,
        width: 112,
      }).join('\n');
      expect(noColorJoined).not.toContain('\x1b]');
      expect(noColorJoined).toContain(MR_URLS[0]);
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });

  it('supports Ctrl+L Links & Commands panel (open URL, copy URL/command, legacy fallback URLs, 1-9 jump), Ctrl+E fold, 1-line Quick Action prompt preview, and per-Tab scroll memory', () => {
    // Legacy handoff: summaryMarkdown lacks **交付产物**, URLs live in fullReplyByWorkSessionId
    const legacyHandoff = makeS31Handoff({
      summaryMarkdown: [
        '**结论**：TASK#18 / TICKET#80 跨 4 仓开发完成，等待 MR 合入。',
        '',
        '**Usage**：',
        '- 同步应用菜单：执行 `python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json`',
        '',
        '**关键产出**：',
        ...Array.from({ length: 18 }, (_, i) => `- 产出明细 ${i + 1}：子模块校验通过`),
        '',
        '**需关注与下一步**：等待 4 个 MR 合入。',
      ].join('\n'),
    });

    const fullReply = [
      '## 完整回复',
      '| 仓库 | MR |',
      '|------|----|',
      `| api-service | [!11](${MR_URLS[0]}) |`,
      `| web-app | [!22](${MR_URLS[1]}) |`,
      `| portal-api | [!33](${MR_URLS[2]}) |`,
      `| app-charts | [!44](${MR_URLS[3]}) |`,
      '',
      ...Array.from({ length: 30 }, (_, i) => `- 完整明细行 ${i + 1}`),
    ].join('\n');

    const contextMd = [
      '### 任务上下文',
      ...Array.from({ length: 30 }, (_, i) => `- 上下文记录 ${i + 1}`),
    ].join('\n');

    const actionable = extractInboxActionableItems({
      summaryMarkdown: legacyHandoff.summaryMarkdown,
      fallbackReplyText: fullReply,
      artifacts: legacyHandoff.artifacts,
    });
    expect(actionable.filter((i) => i.kind === 'url').map((i) => i.value)).toEqual([...MR_URLS]);
    expect(actionable.filter((i) => i.kind === 'command').map((i) => i.value)).toEqual([
      'python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json',
    ]);

    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [legacyHandoff],
        busy: false,
        fullReplyByWorkSessionId: new Map([[legacyHandoff.workSessionId, fullReply]]),
        contextMarkdownByWorkSessionId: new Map([[legacyHandoff.workSessionId, contextMd]]),
      },
      (action) => emitted.push(action),
      () => {},
    );
    overlay.setMaxHeightProvider(() => 26);
    overlay.focused = true;

    // 1. Legacy handoff automatically displays Deliverables extracted from fallbackReplyText
    const initialSummary = stripAnsi(overlay.render(118).join('\n'));
    expect(initialSummary).toContain(`▌ ${t('tui.inboxFmt.secDeliverables')}`);
    expect(initialSummary).toContain(MR_URLS[0]);

    // 2. Per-Tab independent scroll memory across Summary / Full Reply / Task Context
    overlay.handleInput('\x1b[<65;40;10M'); // scroll Summary down by 3
    overlay.handleInput('\x1b[<65;40;10M'); // scroll Summary down by 6
    const summaryScroll = overlay.getDetailScrollOffset();
    expect(summaryScroll).toBe(MOUSE_WHEEL_SCROLL_LINES * 2);

    overlay.handleInput('\x0f'); // Ctrl+O -> Full Reply
    expect(overlay.getViewMode()).toBe('full');
    expect(overlay.getDetailScrollOffset()).toBe(0);
    overlay.render(118);
    overlay.handleInput('\x1b[<65;40;10M'); // scroll Full Reply down by 3
    const fullScroll = overlay.getDetailScrollOffset();
    expect(fullScroll).toBe(MOUSE_WHEEL_SCROLL_LINES);

    overlay.handleInput('\x0f'); // Ctrl+O -> Task Context
    expect(overlay.getViewMode()).toBe('context');
    expect(overlay.getDetailScrollOffset()).toBe(0);
    overlay.render(118);
    overlay.handleInput('\x1b[<65;40;10M');
    overlay.handleInput('\x1b[<65;40;10M');
    overlay.handleInput('\x1b[<65;40;10M');
    const contextScroll = overlay.getDetailScrollOffset();
    expect(contextScroll).toBe(MOUSE_WHEEL_SCROLL_LINES * 3);

    overlay.handleInput('\x0f'); // Ctrl+O -> back to Summary: restores exact Summary scroll!
    expect(overlay.getViewMode()).toBe('summary');
    expect(overlay.getDetailScrollOffset()).toBe(summaryScroll);

    overlay.handleInput('\x0f'); // back to Full Reply: restores exact Full Reply scroll!
    expect(overlay.getViewMode()).toBe('full');
    expect(overlay.getDetailScrollOffset()).toBe(fullScroll);

    overlay.handleInput('\x0f'); // back to Context: restores exact Context scroll!
    expect(overlay.getViewMode()).toBe('context');
    expect(overlay.getDetailScrollOffset()).toBe(contextScroll);

    overlay.handleInput('\x0f'); // return to Summary
    expect(overlay.getViewMode()).toBe('summary');

    // 3. Ctrl+E toggles secondary collapse/expand
    expect(overlay.isSecondaryCollapsed()).toBe(false);
    overlay.handleInput('\x05'); // Ctrl+E
    expect(overlay.isSecondaryCollapsed()).toBe(true);
    const foldedPlain = stripAnsi(overlay.render(118).join('\n'));
    expect(foldedPlain).toContain(t('tui.inboxFmt.collapsedOutputsCount', { count: 18 }));
    expect(foldedPlain).not.toContain('产出明细 1：');
    overlay.handleInput('\x05'); // Ctrl+E expand again
    expect(overlay.isSecondaryCollapsed()).toBe(false);

    // 4. Quick Actions focus shows 1-line prompt preview & preserves all existing shortcuts
    overlay.handleInput('\x1b[Z'); // Shift+Tab -> actions focus
    expect(overlay.getFocusArea()).toBe('actions');
    const actionsPreviewMulti = stripAnsi(overlay.render(118).join('\n'));
    // Recommended options 1 & 2 are pre-checked -> multi-send preview shown
    expect(actionsPreviewMulti).toContain('跟进4个MR评审与合入');

    // Clear multi-select via Esc and select action 3 -> shows action 3's exact prompt preview
    overlay.handleInput('\x1b');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    overlay.handleInput('3');
    const action3Preview = stripAnsi(overlay.render(118).join('\n'));
    expect(action3Preview).toContain('核查各仓库当前分支领先提交的归属');

    // Selecting system action `d` shows system action preview and still requires Enter to submit
    emitted.length = 0;
    overlay.handleInput('d');
    expect(emitted).toHaveLength(0);
    const actionDPreview = stripAnsi(overlay.render(118).join('\n'));
    expect(actionDPreview).toContain('验收完成');

    // 5. Ctrl+L opens Links & Commands panel from any focus area
    overlay.handleInput('\x0c'); // Ctrl+L
    expect(overlay.isLinksPanelOpen()).toBe(true);
    const linksView = stripAnsi(overlay.render(118).join('\n'));
    expect(linksView).toContain(MR_URLS[0]);
    expect(linksView).toContain('sync_menu.py');

    // Enter on item 1 (URL) emits open_url
    emitted.length = 0;
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'open_url',
        handoffId: legacyHandoff.id,
        sessionCode: legacyHandoff.sessionCode,
        url: MR_URLS[0],
        label: 'api-service MR !11',
      },
    ]);

    // Press `c` copies the selected URL
    emitted.length = 0;
    overlay.handleInput('c');
    expect(emitted).toEqual([
      {
        type: 'copy_text',
        handoffId: legacyHandoff.id,
        sessionCode: legacyHandoff.sessionCode,
        text: MR_URLS[0],
        label: 'api-service MR !11',
        kind: 'url',
      },
    ]);

    // Jump to item 5 (Usage command) via digit `5` and press Enter -> emits copy_text (command)
    emitted.length = 0;
    overlay.handleInput('5');
    expect(overlay.getSelectedLinkIndex()).toBe(4);
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'copy_text',
        handoffId: legacyHandoff.id,
        sessionCode: legacyHandoff.sessionCode,
        text: 'python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json',
        label: '同步应用菜单',
        kind: 'command',
      },
    ]);

    // Esc closes links panel cleanly
    overlay.handleInput('\x1b');
    expect(overlay.isLinksPanelOpen()).toBe(false);
  });

  it('fixes OrcTuiController overlay mouse click deadlock (tab click + link click + wheel scroll + headless/no-clipboard fallback)', async () => {
    const tmp = await makeTempDir('orc-s185-t5-app-');
    const dataDir = path.join(tmp, 'data');
    const workDir = path.join(tmp, 'work');
    await fs.mkdir(workDir, { recursive: true });

    const openedUrls: string[] = [];
    const copiedTexts: string[] = [];
    let openerMode: 'ok' | 'headless' = 'ok';
    let clipboardAvailable = true;

    const fullReply = [
      '## 交付 MR',
      `| api-service | [!11](${MR_URLS[0]}) |`,
      '',
      '## Usage',
      '- 执行 `python3 scripts/sync_menu.py --dry-run` 预览',
      '',
      ...Array.from({ length: 24 }, (_, i) => `- 详情行 ${i + 1}`),
    ].join('\n');

    const bridge = createFakeBridge((req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: 'MR !11 已创建，待评审合入',
            conclusion: '已完成 api-service 开发并创建 MR，等待合入确认。',
            deliverables: [
              { label: 'api-service MR !11', url: MR_URLS[0], kind: 'mr' },
            ],
            usage: ['执行 `python3 scripts/sync_menu.py --dry-run` 预览'],
            outputs: Array.from({ length: 8 }, (_, i) => `验证通过项 ${i + 1}`),
            nextStep: '等待 MR 合入。',
            quickActions: [{ label: '跟进MR', prompt: '检查 MR 状态', recommended: true }],
          }),
        };
      }
      return { text: fullReply };
    });

    const app = createOrcApp({ orcHome: dataDir, bridge });
    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      defaultModel: 'gpt-4o-mini',
      models: ['gpt-4o-mini'],
      apiKey: 'unit-test-key',
    });

    const term = new SpyTerminal(126, 32);
    const ctrl = new OrcTuiController(app, {
      domainSlug: 'personal',
      cwd: workDir,
      terminal: term,
      autoSummaryOnFinish: false,
      urlOpener: (url) => {
        openedUrls.push(url);
        if (openerMode === 'headless') {
          return { ok: false, url, reason: 'headless' };
        }
        return { ok: true, url, command: 'xdg-open' };
      },
      clipboardWriter: (text) => {
        copiedTexts.push(text);
        return {
          osc52Sent: clipboardAvailable,
          nativeAttempted: false,
          charCount: text.length,
          lineCount: text.split('\n').length,
        };
      },
    });

    try {
      ctrl.tui.start();

      const handle = app.workSessionRunner.dispatchTurn({
        domainSlug: 'personal',
        title: 'S-31 鼠标点击与链接交互测试',
        goal: '创建 MR 并验证交互',
        input: '创建 MR 并验证交互',
        cwd: workDir,
        preset: 'ship',
      });
      await handle.promise;

      // Open Task Inbox via Ctrl+N and force a full composite render so selection captures overlayRect
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const overlay = ctrl.getInboxOverlay()!;
      const tuiAny = ctrl.tui as unknown as {
        compositeOverlays: (lines: string[], w: number, h: number) => string[];
      };
      const composited = tuiAny.compositeOverlays(
        ctrl.tui.render(term.columns),
        term.columns,
        term.rows,
      );
      const frameLines = composited.slice(Math.max(0, composited.length - term.rows));

      // Locate the rendered Full Reply tab and Deliverable URL in the composited terminal frame
      const fullTabLabel = t('tui.inbox.tabFull');
      let fullTabRow1 = -1;
      let fullTabCol1 = -1;
      let urlRow1 = -1;
      let urlCol1 = -1;
      for (let r = 0; r < frameLines.length; r += 1) {
        const plain = stripAnsi(frameLines[r]!);
        const tabIdx = plain.indexOf(fullTabLabel);
        if (tabIdx >= 0 && fullTabRow1 === -1) {
          fullTabRow1 = r + 1;
          fullTabCol1 = visibleWidth(plain.slice(0, tabIdx)) + 2;
        }
        const uIdx = plain.indexOf(MR_URLS[0]);
        if (uIdx >= 0 && urlRow1 === -1) {
          urlRow1 = r + 1;
          urlCol1 = visibleWidth(plain.slice(0, uIdx)) + 2;
        }
      }
      expect(fullTabRow1).toBeGreaterThan(0);
      expect(urlRow1).toBeGreaterThan(0);

      // 1. Left-click on Deliverable URL line in overlay -> opens browser via urlOpener!
      term.sendInput(`\x1b[<0;${urlCol1};${urlRow1}M`);
      term.sendInput(`\x1b[<0;${urlCol1};${urlRow1}m`);
      expect(openedUrls).toEqual([MR_URLS[0]]);
      expect(overlay.getFeedback()?.level).toBe('ok');

      // 2. Left-click on `Full Reply` tab -> switches viewMode to 'full' without breaking wheel scroll!
      term.sendInput(`\x1b[<0;${fullTabCol1};${fullTabRow1}M`);
      term.sendInput(`\x1b[<0;${fullTabCol1};${fullTabRow1}m`);
      expect(overlay.getViewMode()).toBe('full');

      // Wheel scroll still works cleanly after tab click
      ctrl.tui.render(term.columns);
      term.sendInput('\x1b[<65;50;12M');
      expect(overlay.getDetailScrollOffset()).toBe(MOUSE_WHEEL_SCROLL_LINES);

      // 3. Headless browser open gracefully falls back to clipboard copy with warn notice
      openerMode = 'headless';
      copiedTexts.length = 0;
      term.sendInput('\x0c'); // Ctrl+L
      expect(overlay.isLinksPanelOpen()).toBe(true);
      term.sendInput('\r'); // Enter on URL in headless mode
      expect(copiedTexts).toEqual([MR_URLS[0]]);
      expect(overlay.getFeedback()?.level).toBe('warn');
      expect(overlay.getFeedback()?.message).toContain(MR_URLS[0]);

      // 4. No-clipboard environment displays graceful manual-copy hint on `c`
      clipboardAvailable = false;
      term.sendInput('c');
      expect(overlay.getFeedback()?.level).toBe('warn');
      expect(overlay.getFeedback()?.message).toContain(MR_URLS[0]);
    } finally {
      ctrl.stop();
      await app.close();
    }
  });

  it('T9 legacy replay: backfills explicit Usage bullets & commands from fallbackReplyText without fabricating or duplicating Usage', () => {
    // 1. Unit checks for shared extractUsageBulletsFromText() across heading variants
    expect(
      extractUsageBulletsFromText('结论：已完成。\n\nUsage：\n- 运行 `orc config show` 查看配置'),
    ).toEqual(['运行 `orc config show` 查看配置']);
    expect(
      extractUsageBulletsFromText('**Usage**：\n- 在 `portal-api` 执行 `python3 scripts/sync_menu.py --dry-run`'),
    ).toEqual(['在 `portal-api` 执行 `python3 scripts/sync_menu.py --dry-run`']);
    expect(
      extractUsageBulletsFromText('## Usage\n- 启用 `APP_MENU_FLAG` 后访问 `/navigation`'),
    ).toEqual(['启用 `APP_MENU_FLAG` 后访问 `/navigation`']);
    expect(extractUsageBulletsFromText('**Usage**：无')).toEqual([]);
    expect(
      extractUsageBulletsFromText('## 排查结论\n仅排查超时配置，未修改代码或新增用法。'),
    ).toEqual([]);

    // 2. Realistic legacy S-31 handoff: summaryMarkdown lacks BOTH **交付产物** AND **Usage**, has noisy artifacts
    const legacyS31Summary = [
      '**结论**：TASK#18 / TICKET#80 跨 4 仓开发完成（!11 / !22 / !33 / !44），当前等待 MR 合入。',
      '',
      '**需关注与下一步**：等待 4 个 MR 评审与合入确认。',
      '',
      '**产物**：`无（只读 Explorer 角色，未修改任何文件）`, `(none — read-only exploration)`',
    ].join('\n');

    const legacyS31FullReply = [
      '## 交付 MR',
      '| 仓库 | MR |',
      '|------|----|',
      `| api-service | [!11](${MR_URLS[0]}) |`,
      `| web-app | [!22](${MR_URLS[1]}) |`,
      `| portal-api | [!33](${MR_URLS[2]}) |`,
      `| app-charts | [!44](${MR_URLS[3]}) |`,
      '',
      'Usage：',
      '- 应用导航入口：配置 APP_MENU_FLAG 并设置 enabled: true；访问 /navigation 进入统一导航中心。',
      '- 同步应用菜单：在 portal-api 执行 python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json（默认 --dry-run 预览；加 --apply --regen 同步）。',
    ].join('\n');

    const noisyArtifacts = [
      '无（只读 Explorer 角色，未修改任何文件）',
      '无受跟踪文件修改（仅向 .tmp/task18_mr.json 写入临时检查数据）',
      '(none — read-only exploration)',
      'no files modified',
    ];

    // 2a. renderInboxSummaryLines() backfills 4 MR URLs + ▌ Usage and removes 100% of artifact noise
    const renderedLegacy = renderInboxSummaryLines({
      summaryMarkdown: legacyS31Summary,
      artifacts: noisyArtifacts,
      fallbackReplyText: legacyS31FullReply,
      outcome: 'awaiting_action',
      workSessionStatus: 'waiting',
      width: 120,
    })
      .map(stripAnsi)
      .join('\n');

    expect(renderedLegacy).toContain(`▌ ${t('tui.inboxFmt.secDeliverables')}`);
    for (const url of MR_URLS) {
      expect(renderedLegacy).toContain(url);
    }
    expect(renderedLegacy).toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(renderedLegacy).toContain('APP_MENU_FLAG');
    expect(renderedLegacy).toContain('python3 scripts/sync_menu.py --manifest');
    expect(renderedLegacy).not.toContain('只读 Explorer');
    expect(renderedLegacy).not.toContain('无受跟踪文件修改');
    expect(renderedLegacy).not.toContain('read-only exploration');
    expect(renderedLegacy).not.toContain('no files modified');
    expect(renderedLegacy).not.toContain(`▌ ${t('tui.inboxFmt.secArtifacts')}`);

    // 2b. extractInboxActionableItems() + Ctrl+L overlay include all 4 MR URLs + fallback Usage command
    const actionable = extractInboxActionableItems({
      summaryMarkdown: legacyS31Summary,
      fallbackReplyText: legacyS31FullReply,
      artifacts: noisyArtifacts,
    });
    expect(actionable.filter((i) => i.kind === 'url').map((i) => i.value)).toEqual([...MR_URLS]);
    expect(actionable.filter((i) => i.kind === 'command').map((i) => i.value)).toEqual([
      'python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json',
    ]);

    const emitted: TaskInboxAction[] = [];
    const legacyHandoff = makeS31Handoff({
      id: 'hof_s31_legacy_t9',
      summaryMarkdown: legacyS31Summary,
      artifacts: noisyArtifacts,
    });
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [legacyHandoff],
        busy: false,
        fullReplyByWorkSessionId: new Map([[legacyHandoff.workSessionId, legacyS31FullReply]]),
      },
      (action) => emitted.push(action),
      () => {},
    );
    overlay.setMaxHeightProvider(() => 30);
    overlay.focused = true;

    const overlaySummary = stripAnsi(overlay.render(120).join('\n'));
    expect(overlaySummary).toContain(`▌ ${t('tui.inboxFmt.secDeliverables')}`);
    expect(overlaySummary).toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(overlaySummary).not.toContain('只读 Explorer');

    // Open Ctrl+L -> jump to item 5 (fallback Usage command) -> Enter copies command
    overlay.handleInput('\x0c');
    expect(overlay.isLinksPanelOpen()).toBe(true);
    overlay.handleInput('5');
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'copy_text',
        handoffId: legacyHandoff.id,
        sessionCode: legacyHandoff.sessionCode,
        text: 'python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json',
        label: '同步应用菜单',
        kind: 'command',
      },
    ]);

    // 3. No duplication when summaryMarkdown ALREADY has a **Usage** section
    const summaryWithOwnUsage = [
      '**结论**：已完成同步脚本。',
      '',
      '**Usage**：',
      '- 执行 `orc status` 查看状态',
    ].join('\n');
    const renderedNoDup = renderInboxSummaryLines({
      summaryMarkdown: summaryWithOwnUsage,
      fallbackReplyText: legacyS31FullReply,
      outcome: 'done',
      workSessionStatus: 'done',
      width: 120,
    })
      .map(stripAnsi)
      .join('\n');
    expect(renderedNoDup).toContain('orc status');
    expect(renderedNoDup).not.toContain('sync_menu.py');
    expect(
      extractInboxActionableItems({
        summaryMarkdown: summaryWithOwnUsage,
        fallbackReplyText: legacyS31FullReply,
      })
        .filter((i) => i.kind === 'command')
        .map((i) => i.value),
    ).toEqual(['orc status']);

    // 4. Pure investigation fallbackReplyText with NO explicit Usage must NOT fabricate ▌ Usage
    const pureInvestigationReply = [
      '## 排查过程',
      '- 检查了 3 个服务日志，确认是上游超时导致。',
      '- 建议调整 timeout 后重试。',
    ].join('\n');
    const renderedNoUsage = renderInboxSummaryLines({
      summaryMarkdown: '**结论**：已定位上游超时根因。\n\n**需关注与下一步**：是否调大超时？',
      fallbackReplyText: pureInvestigationReply,
      outcome: 'awaiting_action',
      workSessionStatus: 'waiting',
      width: 120,
    })
      .map(stripAnsi)
      .join('\n');
    expect(renderedNoUsage).not.toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(
      extractInboxActionableItems({
        summaryMarkdown: '**结论**：已定位上游超时根因。',
        fallbackReplyText: pureInvestigationReply,
      }).filter((i) => i.kind === 'command'),
    ).toEqual([]);
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  formatOutcomeLabel,
  isAutoSummaryDisplayInput,
} from '../src/app/session-handoff-service.js';
import { buildCli, initCliLocale } from '../src/cli/bin.js';
import { renderTable } from '../src/cli/render.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { LaunchDeckComponent } from '../src/cli/tui/components/launch-deck.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import { PlanViewerComponent } from '../src/cli/tui/components/plan-viewer.js';
import { StatusLineComponent } from '../src/cli/tui/components/status-line.js';
import { TaskInboxOverlayComponent } from '../src/cli/tui/components/task-inbox-overlay.js';
import { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import { renderInboxSummaryLines } from '../src/cli/tui/inbox-summary-formatter.js';
import {
  detectSystemLocale,
  getActiveLocale,
  parseLanguagePreference,
  parseLocale,
  requireLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  toggleLocale,
  withLocale,
  type Locale,
} from '../src/domain/i18n.js';
import {
  buildAcpTurnOutputModeDirective,
  buildOutputModeSystemPrompt,
  formatOutputModeDescription,
} from '../src/domain/output-mode.js';
import { parseAndValidatePlan } from '../src/domain/plan-parser.js';
import { buildCouncilMasterSystemPrompt } from '../src/domain/roles.js';
import {
  buildAcpTurnPhaseGateDirective,
  formatWorkSessionPresetBadge,
  getLocalizedWorkSessionPresetDescription,
} from '../src/domain/work-session-presets.js';
import type { SessionHandoffView, SessionPlan, WorkSession } from '../src/domain/types.js';
import { EN_MESSAGES, MESSAGE_CATALOGS, ZH_MESSAGES, type MessageKey } from '../src/i18n/index.js';
import { isReadOnlyOrcSlashCommand } from '../src/plugins/orc-control-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

const tempDirs: string[] = [];
const originalLocale = getActiveLocale();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  readonly writes: string[] = [];

  constructor(columns = 120, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

  start(): void {}
  stop(): void {}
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

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{([A-Za-z0-9_]+)\}/gu) ?? [];
  return [...new Set(matches)].sort();
}

afterEach(async () => {
  setActiveLocale(originalLocale);
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 46: Bilingual i18n engine, locale precedence, hot-switch & width safety', () => {
  it('enforces 100% key and placeholder symmetry between en-US and zh-CN catalogs', () => {
    const enKeys = Object.keys(EN_MESSAGES).sort();
    const zhKeys = Object.keys(ZH_MESSAGES).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(150);

    for (const key of enKeys as MessageKey[]) {
      const enVal = MESSAGE_CATALOGS['en-US'][key];
      const zhVal = MESSAGE_CATALOGS['zh-CN'][key];
      expect(typeof enVal, `en-US[${key}]`).toBe('string');
      expect(typeof zhVal, `zh-CN[${key}]`).toBe('string');
      expect(enVal.trim().length, `empty en-US[${key}]`).toBeGreaterThan(0);
      expect(zhVal.trim().length, `empty zh-CN[${key}]`).toBeGreaterThan(0);
      expect(extractPlaceholders(zhVal), `placeholder mismatch on ${key}`).toEqual(
        extractPlaceholders(enVal),
      );
    }
  });

  it('parses locale aliases and resolves precedence strictly: --lang > ORC_LANG > preference > system > fallback', () => {
    expect(parseLocale('zh')).toBe('zh-CN');
    expect(parseLocale('zh_CN.UTF-8')).toBe('zh-CN');
    expect(parseLocale('中文')).toBe('zh-CN');
    expect(parseLocale('en')).toBe('en-US');
    expect(parseLocale('en_GB.UTF-8')).toBe('en-US');
    expect(parseLocale('英文')).toBe('en-US');
    expect(parseLanguagePreference('auto')).toBe('auto');
    expect(parseLanguagePreference('跟随系统')).toBe('auto');
    expect(() => requireLanguagePreference('fr-FR')).toThrow(/Invalid language/u);
    expect(toggleLocale('en-US')).toBe('zh-CN');
    expect(toggleLocale('zh-CN')).toBe('en-US');

    // System detection skips C / POSIX
    expect(detectSystemLocale({ LANG: 'C.UTF-8' })).toBeUndefined();
    expect(detectSystemLocale({ LANG: 'POSIX' })).toBeUndefined();
    expect(detectSystemLocale({ LANG: 'zh_CN.UTF-8' })).toBe('zh-CN');
    expect(detectSystemLocale({ LC_ALL: 'en_US.UTF-8', LANG: 'zh_CN.UTF-8' })).toBe('en-US');

    // Precedence chain
    expect(
      resolveEffectiveLocale({
        cliLang: 'zh',
        env: { ORC_LANG: 'en', LANG: 'en_US.UTF-8' },
        preference: 'en-US',
      }),
    ).toEqual({ locale: 'zh-CN', preference: 'zh-CN', source: 'cli' });

    expect(
      resolveEffectiveLocale({
        env: { ORC_LANG: 'zh', LANG: 'en_US.UTF-8' },
        preference: 'en-US',
      }),
    ).toEqual({ locale: 'zh-CN', preference: 'zh-CN', source: 'env' });

    expect(
      resolveEffectiveLocale({
        env: { LANG: 'en_US.UTF-8' },
        preference: 'zh-CN',
      }),
    ).toEqual({ locale: 'zh-CN', preference: 'zh-CN', source: 'preference' });

    expect(
      resolveEffectiveLocale({
        env: { LANG: 'zh_CN.UTF-8' },
        preference: 'auto',
      }),
    ).toEqual({ locale: 'zh-CN', preference: 'auto', source: 'system' });

    expect(
      resolveEffectiveLocale({
        env: { LANG: 'C' },
        preference: 'auto',
      }),
    ).toEqual({ locale: 'en-US', preference: 'auto', source: 'fallback' });
  });

  it('persists UiPreferences.language across restarts, supports CLI orc lang --json, and localizes CLI help & CJK tables', async () => {
    const dir = await makeTempDir('orc-s46-cli-');
    const dbPath = path.join(dir, 'orc.db');
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    const prevOrcLangEnv = process.env['ORC_LANG'];
    delete process.env['ORC_LANG'];
    try {
      try {
        const cli1 = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() }));
        await cli1.parseAsync(['lang', 'zh', '--global', '-y', '--json'], { from: 'user' });
        const parsed = JSON.parse(chunks.join('')) as {
          locale: string;
          preference: string;
          source: string;
        };
        expect(parsed.locale).toBe('zh-CN');
        expect(parsed.preference).toBe('zh-CN');
        expect(parsed.source).toBe('preference');
      } finally {
        process.stdout.write = origWrite;
      }

      // Reopen fresh app -> persisted zh-CN restored automatically
      const reopened = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
      try {
        expect(reopened.getEffectiveUiPreferences().language).toBe('zh-CN');
        expect(getActiveLocale()).toBe('zh-CN');
        const zhHelp = buildCli(() => reopened).helpInformation();
        expect(zhHelp).toContain('司枢 orc');
        expect(zhHelp).toContain('查看或设置界面语言');

        reopened.updateUiPreferences({ language: 'en-US' });
        expect(getActiveLocale()).toBe('en-US');
        const enHelp = buildCli(() => reopened).helpInformation();
        expect(enHelp).toContain('multi-domain task orchestration workbench');
        expect(enHelp).toContain('Inspect or set UI language');

        // Verify initCliLocale reads persisted preference from settings table before building CLI help
        reopened.updateUiPreferences({ language: 'zh-CN' });
        setActiveLocale('en-US');
        const prevOrcHome = process.env['ORC_HOME'];
        try {
          process.env['ORC_HOME'] = dir;
          initCliLocale(['--help']);
          expect(getActiveLocale()).toBe('zh-CN');
        } finally {
          if (prevOrcHome === undefined) delete process.env['ORC_HOME'];
          else process.env['ORC_HOME'] = prevOrcHome;
        }

        // CJK table alignment via visibleWidth
        const table = renderTable(['标识', '名称'], [['personal', '个人工作区'], ['work', 'Work']]);
        const tableLines = table.split('\n');
        expect(visibleWidth(tableLines[0]!)).toBe(visibleWidth(tableLines[1]!));
        expect(visibleWidth(tableLines[2]!)).toBe(visibleWidth(tableLines[3]!));
      } finally {
        await reopened.close();
      }
    } finally {
      if (prevOrcLangEnv !== undefined) process.env['ORC_LANG'] = prevOrcLangEnv;
    }
  });

  it('hot-switches TUI language via $lang zh / $lang en / $lang toggle and enforces read-only guard on orc_control', async () => {
    expect(isReadOnlyOrcSlashCommand('$lang')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$lang show')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$lang zh')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$lang en')).toBe(false);

    const dir = await makeTempDir('orc-s46-tui-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, language: 'en-US' });
      try {
        const enScreen = stripAnsi(ctrl.tui.render(120).join('\n'));
        expect(enScreen).toContain('◆ Sessions');
        expect(enScreen).toContain('hide sessions');

        // Hot-switch to Simplified Chinese
        await ctrl.handleSubmit('$lang zh');
        expect(app.getEffectiveUiPreferences().language).toBe('zh-CN');
        expect(getActiveLocale()).toBe('zh-CN');
        const zhScreen = stripAnsi(ctrl.tui.render(120).join('\n'));
        expect(zhScreen).toContain('◆ 工作会话');
        expect(zhScreen).toContain('隐藏会话栏');
        expect(zhScreen).toContain('语言已切换');

        // Command completions also switch dynamically to zh-CN
        const ac = new OrcAutocompleteProvider({
          cwd: dir,
          activeMode: 'main',
          promptTemplates: [],
          acpCommands: [],
          domainSlugs: ['personal'],
          sessionCodes: [],
          taskKeys: [],
          providerIds: ['openai'],
        });
        const settingSuggestions = await ac.getSuggestions(['$setting'], 0, 8, {
          signal: new AbortController().signal,
        });
        expect(
          settingSuggestions?.items.find((i) => i.value === 'setting')?.description,
        ).toContain('语言');

        const settingLangSuggestions = await ac.getSuggestions(['$setting lang '], 0, 14, {
          signal: new AbortController().signal,
        });
        expect(
          settingLangSuggestions?.items.find((i) => i.value === 'lang zh-CN')?.description,
        ).toContain('简体中文');

        // Toggle back to English
        await ctrl.handleSubmit('$lang toggle');
        expect(getActiveLocale()).toBe('en-US');
        const backEnScreen = stripAnsi(ctrl.tui.render(120).join('\n'));
        expect(backEnScreen).toContain('◆ Sessions');
        expect(backEnScreen).toContain('Language →');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('renders core TUI components within strict visibleWidth bounds across 80 and 120 columns in both en-US and zh-CN', () => {
    const now = new Date().toISOString();
    const fakeDomain = {
      id: 'dom_1',
      slug: 'personal',
      name: 'Personal',
      description: 'Personal workspace',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const fakeSession: WorkSession = {
      id: 'ws_1',
      domainId: 'dom_1',
      code: 'S-1',
      title: '支持中英文双语界面切换',
      goal: 'Add zh-CN and en-US localization across CLI and TUI',
      status: 'active',
      policy: {
        style: 'sage',
        preset: 'shape',
        phaseGate: 'none',
        verificationMode: 'strict',
      },
      autoCreated: false,
      cwd: '/tmp/orc',
      transcriptSessionId: 'ses_1',
      activePlanVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    const fakePlan: SessionPlan = {
      id: 'pln_1',
      workSessionId: 'ws_1',
      version: 1,
      markdown: '## 问题分析\nA\n## 实施步骤\nB\n## 风险与应对\nC\n## 验收标准\nD',
      sections: { analysis: 'A', steps: 'B', risks: 'C', acceptance: 'D' },
      status: 'draft',
      createdAt: now,
    };
    const fakeHandoff: SessionHandoffView = {
      id: 'hof_1',
      domainId: 'dom_1',
      workSessionId: 'ws_1',
      sessionCode: 'S-1',
      sessionTitle: fakeSession.title,
      sessionStyle: 'sage',
      sessionPolicy: fakeSession.policy,
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: 'Bilingual summary ready',
      summaryMarkdown: '**Conclusion**: Ready\n\n**Dispositions**:\n- **i18n** [Recommended]: Ship both locales — Reason: Verified',
      artifacts: ['src/domain/i18n.ts'],
      summarySource: 'heuristic',
      deliveryState: 'pending',
      durationMs: 3200,
      createdAt: now,
      updatedAt: now,
    };

    for (const locale of ['en-US', 'zh-CN'] as const satisfies readonly Locale[]) {
      withLocale(locale, () => {
        const deck = new LaunchDeckComponent({
          version: '0.2.0',
          defaultSessionStyle: 'sage',
          activeDomain: fakeDomain,
          domains: [fakeDomain],
          activeAgentLabel: 'native:openai@gpt-4o',
          sessions: [fakeSession],
        });
        const statusLine = new StatusLineComponent({
          sidebarEnabled: true,
          sidebarFocused: false,
          hasActiveWorkSession: true,
          openSessionCount: 1,
          totalSessionCount: 2,
          busy: false,
          backgroundRunningCount: 1,
          pendingHandoffCount: 1,
        });
        const strip = new MissionStripComponent({
          session: fakeSession,
          plan: fakePlan,
          tasks: [],
          runningSinceByTaskKey: new Map(),
          activeToolByTaskKey: new Map(),
        });
        const sidebar = new TaskSidebarComponent(
          {
            domainSlug: 'personal',
            sessions: [{ session: fakeSession, completedTasks: 0, totalTasks: 0, isActive: true }],
            activeWorkSessionId: fakeSession.id,
            currentPermissionMode: 'ask',
            busy: false,
          },
          () => {},
          () => {},
        );
        const board = new BoardOverlayComponent(
          'sessions',
          {
            domainSlug: 'personal',
            sessions: [{ session: fakeSession, completedTasks: 0, totalTasks: 0, isActive: true }],
            archivedSessions: [],
            taskScopes: [],
            workers: [],
            runningSinceByTaskKey: new Map(),
            activeToolByTaskKey: new Map(),
          },
          () => {},
          () => {},
        );
        const inbox = new TaskInboxOverlayComponent(
          {
            domainSlug: 'personal',
            busy: false,
            handoffs: [fakeHandoff],
          },
          () => {},
          () => {},
        );
        const approval = new ApprovalCardComponent(
          {
            requestId: 'req_1',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'pnpm test',
            input: { cmd: 'pnpm test' },
          },
          'execute',
          () => {},
        );
        const planViewer = new PlanViewerComponent(fakeSession, fakePlan, () => {}, () => {});

        for (const width of [80, 120]) {
          for (const lines of [
            deck.render(width),
            statusLine.render(width),
            strip.render(width),
            sidebar.render(Math.min(40, width), 16),
            board.render(width),
            inbox.render(width),
            approval.render(width),
            planViewer.render(width),
          ]) {
            expect(lines.length).toBeGreaterThan(0);
            for (const line of lines) {
              expect(visibleWidth(line), `locale=${locale} width=${width} line=${stripAnsi(line)}`).toBeLessThanOrEqual(
                width,
              );
            }
          }
        }
      });
    }
  });

  it('aligns domain/app prompts and preserves bidirectional zh/en compatibility for persisted summaries and 4-section plans', () => {
    // Bidirectional auto-summary display detection (both v0.2 session and legacy task phrasings)
    expect(isAutoSummaryDisplayInput('自动总结后台会话汇报：S-1 (清理磁盘)')).toBe(true);
    expect(isAutoSummaryDisplayInput('自动总结后台任务汇报：P-1 (清理磁盘)')).toBe(true);
    expect(isAutoSummaryDisplayInput('Auto-summarize background session report: S-1 (Cleanup)')).toBe(true);
    expect(isAutoSummaryDisplayInput('Auto-summarize background task report: P-1 (Cleanup)')).toBe(true);
    expect(isAutoSummaryDisplayInput('自动合并总结 2 条后台会话汇报：S-1, S-2')).toBe(true);
    expect(isAutoSummaryDisplayInput('自动合并总结 2 条后台任务汇报：P-1, P-2')).toBe(true);
    expect(isAutoSummaryDisplayInput('Auto-summarize 2 background session reports: S-1, S-2')).toBe(true);
    expect(isAutoSummaryDisplayInput('Auto-summarize 2 background task reports: P-1, P-2')).toBe(true);

    // Bidirectional 4-section plan parsing
    const enPlan = parseAndValidatePlan(
      '## Problem Analysis\nDetailed problem analysis content\n## Implementation Steps\n1. Step one implementation\n## Risks & Mitigations\nRisk mitigation strategy\n## Acceptance Criteria\nAll unit tests pass cleanly',
    );
    const zhPlan = parseAndValidatePlan(
      '## 问题分析\n详细的问题分析与现状说明\n## 实施步骤\n1. 第一步核心功能实施\n## 风险与应对\n明确风险与对应控制策略\n## 验收标准\n所有单元测试与构建全通过',
    );
    expect(enPlan.valid).toBe(true);
    expect(zhPlan.valid).toBe(true);

    // Bilingual summary formatter parses both Chinese & English section headers
    const enFormatted = withLocale('en-US', () =>
      renderInboxSummaryLines({
        summaryMarkdown: '**结论**：旧历史中文简报\n\n**关键产出**：\n- 完成排查',
        width: 96,
      })
        .map(stripAnsi)
        .join('\n'),
    );
    expect(enFormatted).toContain('▌ Conclusion');
    expect(enFormatted).toContain('▌ Key Outputs');

    const zhFormatted = withLocale('zh-CN', () =>
      renderInboxSummaryLines({
        summaryMarkdown: '**Conclusion**: English report\n\n**Key Outputs**:\n- Done',
        width: 96,
      })
        .map(stripAnsi)
        .join('\n'),
    );
    expect(zhFormatted).toContain('▌ 结论');
    expect(zhFormatted).toContain('▌ 关键产出');

    // Domain prompt & badge localization
    withLocale('en-US', () => {
      expect(formatOutputModeDescription('minimal')).toContain('key facts');
      expect(buildOutputModeSystemPrompt('minimal')).toContain('Key Facts');
      expect(buildAcpTurnOutputModeDirective('minimal')).toContain('Key Facts');
      expect(buildCouncilMasterSystemPrompt()).toContain('Verdict');
      expect(formatWorkSessionPresetBadge({ preset: 'epic', phaseGate: 'plan_approval' }, 'active')).toBe(
        'epic·review',
      );
      expect(formatWorkSessionPresetBadge({ preset: 'research', phaseGate: 'readonly_only' }, 'active')).toBe(
        'research·ro',
      );
      expect(getLocalizedWorkSessionPresetDescription('ship')).toContain('Fast-ship');
      expect(buildAcpTurnPhaseGateDirective('none', 'plan_approval')).toContain('Phase write gate unlocked');
      expect(formatOutcomeLabel('done', 'done')).toBe('Completed');
    });

    withLocale('zh-CN', () => {
      expect(formatOutputModeDescription('minimal')).toContain('极简模式');
      expect(buildOutputModeSystemPrompt('minimal')).toContain('关键事实');
      expect(buildAcpTurnOutputModeDirective('minimal')).toContain('极简模式');
      expect(buildCouncilMasterSystemPrompt()).toContain('综合结论');
      expect(formatWorkSessionPresetBadge({ preset: 'epic', phaseGate: 'plan_approval' }, 'active')).toBe(
        'epic·待审',
      );
      expect(formatWorkSessionPresetBadge({ preset: 'research', phaseGate: 'readonly_only' }, 'active')).toBe(
        'research·只读',
      );
      expect(getLocalizedWorkSessionPresetDescription('ship')).toContain('快交付');
      expect(buildAcpTurnPhaseGateDirective('none', 'plan_approval')).toContain('阶段写门禁已解除');
      expect(formatOutcomeLabel('done', 'done')).toBe('已完成');
    });
  });
});

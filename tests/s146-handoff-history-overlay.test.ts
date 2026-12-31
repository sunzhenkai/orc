import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { LATEST_MIGRATION_VERSION } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import {
  HandoffHistoryOverlayComponent,
  type HandoffHistoryAction,
} from '../src/cli/tui/components/handoff-history-overlay.js';
import { withLocale } from '../src/domain/i18n.js';
import type { SessionHandoffView } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE =
  /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (text: string): string => text.replace(ANSI_RE, '');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 136, rows = 38) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

  sendInput(data: string): void {
    this.onInput?.(data);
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
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function renderCompositedScreen(ctrl: OrcTuiController, cols = 136, rows = 38): string {
  const base = ctrl.tui.render(cols);
  const tuiAny = ctrl.tui as unknown as {
    compositeOverlays: (lines: string[], w: number, h: number) => string[];
  };
  return stripAnsi(tuiAny.compositeOverlays(base, cols, rows).join('\n'));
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

function makeHandoffFixture(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  return {
    id: 'hof_s146_default',
    domainId: 'dom_1',
    workSessionId: 'wses_s146_1',
    sessionCode: 'S-146',
    sessionTitle: '工作会话支持查看历史处置记录',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '完成方案梳理，等待选择下一步处置',
    summaryMarkdown: [
      '**结论**：已完成全链路分析并整理出两套候选方案。',
      '',
      '**需关注与下一步**：请确认按方案 1 实施或仅做调研。',
    ].join('\n'),
    artifacts: [],
    followUpHint: '',
    quickActions: [
      {
        id: '1',
        label: '确认实施',
        kind: 'reply',
        prompt: '按方案 1 确认实施并补充单测',
        description: '直接落地代码并运行验收测试',
        recommended: true,
      },
      {
        id: '2',
        label: '仅做调研',
        kind: 'reply',
        prompt: '先补充调研报告，暂不修改源码',
        description: '输出风险矩阵与兼容说明',
      },
      { id: 'ack', label: '标已读', kind: 'dismiss' },
    ],
    summarySource: 'llm',
    deliveryState: 'pending',
    durationMs: 42_000,
    createdAt: '2026-12-29T09:00:00.000Z',
    updatedAt: '2026-12-29T09:00:00.000Z',
    ...overrides,
  };
}

describe('S-146.1: SQLite v17 migration & handoff disposition metadata persistence', () => {
  it('migrates to v17 and persists disposition metadata across markDismissed, markDigested, dismissForSession, completeSessionFromMain, superseded auto-transition, and legacy NULL rows', async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(17);

    const dir = await makeTempDir('orc-s146-sqlite-');
    const dbPath = path.join(dir, 'orc.db');

    let ws1Id = '';
    let ws1Code = '';
    let ws2Id = '';
    let wsEmptyId = '';
    let h1Id = '';
    let h2Id = '';
    let h3Id = '';
    let h4Id = '';
    let h5Id = '';
    let legacyId = '';

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const domain = app1.domains.resolve();
      const mainSession = app1.chat.getOrCreateMainSession(domain.slug, dir);
      const ws1 = app1.workSessions.createWorkSession({
        title: 'S-146 SQLite persistence check',
        goal: 'Verify v17 columns and disposition metadata',
      });
      const ws2 = app1.workSessions.createWorkSession({
        title: 'Legacy NULL compatibility session',
        goal: 'Verify reading legacy rows without disposition metadata',
      });
      const wsEmpty = app1.workSessions.createWorkSession({
        title: 'Empty handoff session',
        goal: 'Verify zero count',
      });

      ws1Id = ws1.id;
      ws1Code = ws1.code;
      ws2Id = ws2.id;
      wsEmptyId = wsEmpty.id;

      // Verify SQLite schema_migrations and session_handoffs columns directly
      const rawInspect = new DatabaseSync(dbPath);
      try {
        const verRow = rawInspect
          .prepare('SELECT MAX(version) AS v FROM schema_migrations')
          .get() as { v?: number } | undefined;
        expect(verRow?.v).toBeGreaterThanOrEqual(17);

        const cols = rawInspect
          .prepare('PRAGMA table_info(session_handoffs)')
          .all() as Array<{ name: string }>;
        const colNames = cols.map((c) => c.name);
        expect(colNames).toContain('disposition_kind');
        expect(colNames).toContain('disposition_label');
        expect(colNames).toContain('disposition_detail');
        expect(colNames).toContain('disposed_at');
      } finally {
        rawInspect.close();
      }

      // 1) Creating a second pending handoff automatically marks the prior pending handoff as superseded
      const h1 = app1.store.createSessionHandoff({
        domainId: ws1.domainId,
        workSessionId: ws1.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 1 轮待处置（将被覆盖）',
        summaryMarkdown: '**结论**：第 1 轮完成。',
        summarySource: 'heuristic',
        durationMs: 10_000,
      });
      h1Id = h1.id;
      expect(h1.deliveryState).toBe('pending');
      expect(h1.dispositionKind).toBeUndefined();
      expect(h1.disposedAt).toBeUndefined();

      const h2 = app1.store.createSessionHandoff({
        domainId: ws1.domainId,
        workSessionId: ws1.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 2 轮待处置（将通过 markDismissed 处置）',
        summaryMarkdown: '**结论**：第 2 轮完成。',
        summarySource: 'llm',
        durationMs: 15_000,
      });
      h2Id = h2.id;

      const h1AfterSupersede = app1.store.getSessionHandoffById(h1.id)!;
      expect(h1AfterSupersede.deliveryState).toBe('superseded');
      expect(h1AfterSupersede.dispositionKind).toBe('superseded');
      expect(h1AfterSupersede.disposedAt).toBeTruthy();

      // 2) markDismissed with explicit disposition metadata
      const dismissedCount = app1.handoffs.markDismissed([h2.id], domain.slug, {
        kind: 'reply',
        label: '[1] 确认实施',
        detail: '按方案 1 落地并补单测',
      });
      expect(dismissedCount).toBe(1);
      const h2After = app1.store.getSessionHandoffById(h2.id)!;
      expect(h2After.deliveryState).toBe('dismissed');
      expect(h2After.dispositionKind).toBe('reply');
      expect(h2After.dispositionLabel).toBe('[1] 确认实施');
      expect(h2After.dispositionDetail).toBe('按方案 1 落地并补单测');
      expect(h2After.disposedAt).toBeTruthy();

      // 3) markDigested persists default kind='digest' along with label/detail/disposedAt
      const h3 = app1.store.createSessionHandoff({
        domainId: ws1.domainId,
        workSessionId: ws1.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 3 轮待处置（将汇入主会话）',
        summaryMarkdown: '**结论**：第 3 轮完成。',
        summarySource: 'llm',
        durationMs: 20_000,
      });
      h3Id = h3.id;
      const digestedCount = app1.handoffs.markDigested(
        [h3.id],
        { sessionId: mainSession.id, messageId: 'msg_digest_1' },
        domain.slug,
        { label: '汇入主会话', detail: '附带主会话总结说明' },
      );
      expect(digestedCount).toBe(1);
      const h3After = app1.store.getSessionHandoffById(h3.id)!;
      expect(h3After.deliveryState).toBe('digested');
      expect(h3After.dispositionKind).toBe('digest');
      expect(h3After.dispositionLabel).toBe('汇入主会话');
      expect(h3After.dispositionDetail).toBe('附带主会话总结说明');
      expect(h3After.digestedSessionId).toBe(mainSession.id);
      expect(h3After.digestedMessageId).toBe('msg_digest_1');
      expect(h3After.disposedAt).toBeTruthy();

      // 4) dismissForSession persists disposition metadata on pending handoffs
      const h4 = app1.store.createSessionHandoff({
        domainId: ws1.domainId,
        workSessionId: ws1.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 4 轮方案待批（将通过 dismissForSession 处置）',
        summaryMarkdown: '**结论**：方案 v1 已就绪。',
        summarySource: 'llm',
        durationMs: 25_000,
      });
      h4Id = h4.id;
      const dismissSessionCount = app1.handoffs.dismissForSession(ws1.id, {
        kind: 'approve_plan',
        label: '批准方案 v1',
        detail: '确认按三阶段推进',
      });
      expect(dismissSessionCount).toBe(1);
      const h4After = app1.store.getSessionHandoffById(h4.id)!;
      expect(h4After.deliveryState).toBe('dismissed');
      expect(h4After.dispositionKind).toBe('approve_plan');
      expect(h4After.dispositionLabel).toBe('批准方案 v1');
      expect(h4After.dispositionDetail).toBe('确认按三阶段推进');
      expect(h4After.disposedAt).toBeTruthy();

      // 5) completeSessionFromMain persists kind='complete', label='验收完成', detail=verificationSummary
      const h5 = app1.store.createSessionHandoff({
        domainId: ws1.domainId,
        workSessionId: ws1.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 5 轮待验收（将通过 completeSessionFromMain 完成）',
        summaryMarkdown: '**结论**：全部任务实施完毕。',
        summarySource: 'llm',
        durationMs: 30_000,
      });
      h5Id = h5.id;
      const completedWs = app1.handoffs.completeSessionFromMain(ws1.code, {
        verificationSummary: 'typecheck + build + unit tests all passed',
        actor: 'user',
      });
      expect(completedWs.status).toBe('done');
      const h5After = app1.store.getSessionHandoffById(h5.id)!;
      expect(h5After.deliveryState).toBe('dismissed');
      expect(h5After.dispositionKind).toBe('complete');
      expect(h5After.dispositionLabel).toBe('验收完成');
      expect(h5After.dispositionDetail).toBe('typecheck + build + unit tests all passed');
      expect(h5After.disposedAt).toBeTruthy();

      // 6) Legacy record with all four disposition columns set to NULL reads cleanly
      const legacy = app1.store.createSessionHandoff({
        domainId: ws2.domainId,
        workSessionId: ws2.id,
        workSessionStatus: 'done',
        outcome: 'done',
        headline: '升级前存量历史记录',
        summaryMarkdown: '**结论**：历史记录正文。',
        summarySource: 'heuristic',
        deliveryState: 'dismissed',
        durationMs: 8_000,
      });
      legacyId = legacy.id;

      // Pin deterministic chronological timestamps on ws1 and null out disposition cols on legacy row
      const rawDb = new DatabaseSync(dbPath);
      try {
        const timestamps: Array<[string, string]> = [
          [h1Id, '2026-12-29T08:01:00.000Z'],
          [h2Id, '2026-12-29T08:02:00.000Z'],
          [h3Id, '2026-12-29T08:03:00.000Z'],
          [h4Id, '2026-12-29T08:04:00.000Z'],
          [h5Id, '2026-12-29T08:05:00.000Z'],
        ];
        for (const [id, ts] of timestamps) {
          rawDb.prepare('UPDATE session_handoffs SET created_at = ? WHERE id = ?').run(ts, id);
        }
        rawDb
          .prepare(
            'UPDATE session_handoffs SET disposition_kind = NULL, disposition_label = NULL, disposition_detail = NULL, disposed_at = NULL WHERE id = ?',
          )
          .run(legacyId);
      } finally {
        rawDb.close();
      }

      // 7) listForWorkSessionId returns reverse chronological order & countForWorkSessionId is exact
      const listed = app1.handoffs.listForWorkSessionId(ws1.id);
      expect(listed.map((h) => h.id)).toEqual([h5Id, h4Id, h3Id, h2Id, h1Id]);
      expect(app1.handoffs.listForSession(ws1.code).map((h) => h.id)).toEqual([
        h5Id,
        h4Id,
        h3Id,
        h2Id,
        h1Id,
      ]);
      expect(app1.handoffs.countForWorkSessionId(ws1.id)).toBe(5);
      expect(app1.handoffs.countForWorkSessionId(ws2.id)).toBe(1);
      expect(app1.handoffs.countForWorkSessionId(wsEmpty.id)).toBe(0);

      const legacyRead = app1.handoffs.listForWorkSessionId(ws2.id);
      expect(legacyRead).toHaveLength(1);
      expect(legacyRead[0]!.deliveryState).toBe('dismissed');
      expect(legacyRead[0]!.dispositionKind).toBeUndefined();
      expect(legacyRead[0]!.dispositionLabel).toBeUndefined();
      expect(legacyRead[0]!.dispositionDetail).toBeUndefined();
      expect(legacyRead[0]!.disposedAt).toBeUndefined();
    } finally {
      await app1.close();
    }

    // Reopen fresh OrcApp against the same SQLite DB to verify durability
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      expect(app2.handoffs.countForWorkSessionId(ws1Id)).toBe(5);
      expect(app2.handoffs.countForWorkSessionId(ws2Id)).toBe(1);
      expect(app2.handoffs.countForWorkSessionId(wsEmptyId)).toBe(0);

      const reopened = app2.handoffs.listForSession(ws1Code);
      expect(reopened.map((h) => h.id)).toEqual([h5Id, h4Id, h3Id, h2Id, h1Id]);
      expect(reopened[0]).toMatchObject({
        id: h5Id,
        dispositionKind: 'complete',
        dispositionLabel: '验收完成',
        dispositionDetail: 'typecheck + build + unit tests all passed',
      });
      expect(reopened[1]).toMatchObject({
        id: h4Id,
        dispositionKind: 'approve_plan',
        dispositionLabel: '批准方案 v1',
      });
      expect(reopened[2]).toMatchObject({
        id: h3Id,
        dispositionKind: 'digest',
        dispositionLabel: '汇入主会话',
      });
      expect(reopened[3]).toMatchObject({
        id: h2Id,
        dispositionKind: 'reply',
        dispositionLabel: '[1] 确认实施',
      });
      expect(reopened[4]).toMatchObject({
        id: h1Id,
        deliveryState: 'superseded',
        dispositionKind: 'superseded',
      });
    } finally {
      await app2.close();
    }
  });
});

describe('S-146.2: HandoffHistoryOverlayComponent rendering & interactions', () => {
  it('renders 0-record empty state and closes on Esc, q, and Ctrl+Y', () => {
    withLocale('zh-CN', () => {
      const actions: HandoffHistoryAction[] = [];
      let changeCount = 0;

      const overlay = new HandoffHistoryOverlayComponent(
        {
          sessionCode: 'S-146',
          sessionTitle: '空历史工作会话',
          sessionStatus: 'active',
          handoffs: [],
        },
        (action) => actions.push(action),
        () => {
          changeCount += 1;
        },
      );
      overlay.setMaxHeightProvider(() => 20);

      const rendered = overlay.render(90);
      const plain = rendered.map(stripAnsi).join('\n');
      expect(plain).toContain('当前工作会话暂无处置历史记录');
      expect(plain).toContain('Esc / q / Ctrl+Y 关闭');
      for (const line of rendered) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(90);
      }

      // Navigation / action keys in empty state must be no-ops
      overlay.handleInput('\x1b[B');
      overlay.handleInput('n');
      overlay.handleInput('\r');
      overlay.handleInput('1');
      overlay.handleInput('\x1b[<65;10;10M');
      expect(actions).toEqual([]);
      expect(changeCount).toBe(0);

      // Esc, q, and Ctrl+Y all emit close
      overlay.handleInput('\x1b');
      overlay.handleInput('q');
      overlay.handleInput('\x19');
      expect(actions).toEqual([{ type: 'close' }, { type: 'close' }, { type: 'close' }]);
    });
  });

  it('hides top list for 1-record view and scrolls detail directly with Up/Down arrows', () => {
    withLocale('zh-CN', () => {
      const actions: HandoffHistoryAction[] = [];
      const longLines = Array.from(
        { length: 28 },
        (_, i) => `- 详情条目 ${i + 1}：单条历史记录正文滚动测试内容`,
      ).join('\n');
      const single = makeHandoffFixture({
        id: 'hof_single_1',
        deliveryState: 'pending',
        headline: '单条待处置简报',
        summaryMarkdown: `**结论**：单条历史记录直展模式验证。\n\n**关键产出**：\n${longLines}`,
      });

      const overlay = new HandoffHistoryOverlayComponent(
        {
          sessionCode: 'S-146',
          sessionTitle: '单条直展会话',
          sessionStatus: 'waiting',
          handoffs: [single],
        },
        (action) => actions.push(action),
        () => {},
      );
      overlay.setMaxHeightProvider(() => 18);

      const initialRendered = overlay.render(100);
      const initialPlain = initialRendered.map(stripAnsi).join('\n');
      expect(initialPlain).toContain('1 条记录');
      expect(initialPlain).toContain('第 #1/1 轮');
      // Top selector list is hidden in 1-record mode (no selector pointer or horizontal divider row)
      expect(initialPlain).not.toContain('▸1 #1');
      expect(initialPlain).toContain('单条历史记录直展模式验证');
      expect(overlay.getDetailScrollOffset()).toBe(0);

      // Up/Down scroll detail directly in single-record mode
      overlay.handleInput('\x1b[B'); // Down
      overlay.handleInput('\x1b[B'); // Down
      expect(overlay.getDetailScrollOffset()).toBe(2);

      overlay.handleInput('\x1b[A'); // Up
      expect(overlay.getDetailScrollOffset()).toBe(1);

      overlay.handleInput('\x1b[A'); // Up back to top
      expect(overlay.getDetailScrollOffset()).toBe(0);

      // Pending single record jumps to inbox on Enter
      overlay.handleInput('\r');
      expect(actions).toEqual([
        { type: 'open_inbox', handoffId: 'hof_single_1', sessionCode: 'S-146' },
      ]);
    });
  });

  it('supports multi-record navigation, scroll reset, detail scrolling, width safety (50 & 120 cols with CJK), quickActions retention, and pending-only open_inbox', () => {
    withLocale('zh-CN', () => {
      const actions: HandoffHistoryAction[] = [];
      const longBullets = Array.from(
        { length: 30 },
        (_, i) => `- 产出条目 ${i + 1}：中文长文本详情与路径 \`src/cli/tui/components/handoff-history-overlay.ts\``,
      ).join('\n');

      // 5 handoffs newest-first: #5 pending, #4 dismissed ([1] 确认实施), #3 digested, #2 superseded, #1 legacy dismissed
      const h5Pending = makeHandoffFixture({
        id: 'hof_r5_pending',
        deliveryState: 'pending',
        outcome: 'awaiting_action',
        workSessionStatus: 'waiting',
        headline: '第 5 轮：完成 UI 交互接入，等待最终验收',
        summaryMarkdown: `**结论**：第 5 轮全部接入就绪。\n\n**关键产出**：\n${longBullets}`,
        createdAt: '2026-12-29T09:05:00.000Z',
        updatedAt: '2026-12-29T09:05:00.000Z',
      });
      const h4Dismissed = makeHandoffFixture({
        id: 'hof_r4_dismissed',
        deliveryState: 'dismissed',
        dispositionKind: 'reply',
        dispositionLabel: '[1] 确认实施',
        dispositionDetail: '按方案 1 落地并补齐 CJK 宽度单测',
        disposedAt: '2026-12-29T09:04:30.000Z',
        outcome: 'awaiting_action',
        workSessionStatus: 'waiting',
        headline: '第 4 轮：架构评审完成，请选定实施方案',
        summaryMarkdown: `**结论**：已完成架构评审与风险评估。\n\n**关键产出**：\n${longBullets}`,
        quickActions: [
          {
            id: '1',
            label: '确认实施',
            kind: 'reply',
            prompt: '按方案 1 落地',
            description: '新建弹窗组件并接入快捷键',
            recommended: true,
          },
          {
            id: '2',
            label: '补充原型',
            kind: 'reply',
            prompt: '先补充线框图与交互说明',
            description: '暂缓编码先确认视觉细节',
          },
          { id: 'ack', label: '标已读', kind: 'dismiss' },
        ],
        createdAt: '2026-12-29T09:04:00.000Z',
        updatedAt: '2026-12-29T09:04:30.000Z',
      });
      const h3Digested = makeHandoffFixture({
        id: 'hof_r3_digested',
        deliveryState: 'digested',
        dispositionKind: 'digest',
        dispositionLabel: '汇入主会话',
        dispositionDetail: '汇总给主会话做全局决策',
        disposedAt: '2026-12-29T09:03:20.000Z',
        outcome: 'done',
        workSessionStatus: 'done',
        headline: '第 3 轮：数据库迁移与查询接口完成',
        summaryMarkdown: `**结论**：v17 迁移与查询方法已完成。\n\n**关键产出**：\n${longBullets}`,
        quickActions: [{ id: 'ack', label: '标已读', kind: 'dismiss' }],
        createdAt: '2026-12-29T09:03:00.000Z',
        updatedAt: '2026-12-29T09:03:20.000Z',
      });
      const h2Superseded = makeHandoffFixture({
        id: 'hof_r2_superseded',
        deliveryState: 'superseded',
        dispositionKind: 'superseded',
        disposedAt: '2026-12-29T09:02:30.000Z',
        outcome: 'awaiting_action',
        workSessionStatus: 'waiting',
        headline: '第 2 轮：初版草稿（已被新轮次覆盖）',
        summaryMarkdown: `**结论**：初版草稿已由第 3 轮替代。\n\n**关键产出**：\n${longBullets}`,
        createdAt: '2026-12-29T09:02:00.000Z',
        updatedAt: '2026-12-29T09:02:30.000Z',
      });
      const h1Legacy = makeHandoffFixture({
        id: 'hof_r1_legacy',
        deliveryState: 'dismissed',
        outcome: 'done',
        workSessionStatus: 'done',
        headline: '第 1 轮：无处置列的存量记录',
        summaryMarkdown: '**结论**：旧版本产生的已读记录。',
        quickActions: [],
        createdAt: '2026-12-29T09:01:00.000Z',
        updatedAt: '2026-12-29T09:01:00.000Z',
      });

      const overlay = new HandoffHistoryOverlayComponent(
        {
          sessionCode: 'S-146',
          sessionTitle: '工作会话支持查看历史处置记录与中文长标题裁剪验证',
          sessionStatus: 'waiting',
          handoffs: [h5Pending, h4Dismissed, h3Digested, h2Superseded, h1Legacy],
        },
        (action) => actions.push(action),
        () => {},
      );
      overlay.setMaxHeightProvider(() => 24);

      const initialLines = overlay.render(120);
      const initialPlain = initialLines.map(stripAnsi).join('\n');
      expect(initialPlain).toContain('共 5 条');
      expect(initialPlain).toContain('#5');
      expect(initialPlain).toContain('#4');
      expect(initialPlain).toContain('#3');
      expect(initialPlain).toContain('#2');
      expect(initialPlain).toContain('待处置');
      expect(initialPlain).toContain('[1] 确认实施');
      expect(initialPlain).toContain('汇入主会话');
      expect(initialPlain).toContain('已被覆盖');

      // Detail scrolling: j / k / Shift+Down / Shift+Up / PgDn / PgUp / mouse wheel
      overlay.handleInput('j');
      expect(overlay.getDetailScrollOffset()).toBe(1);
      overlay.handleInput('\x1b[1;2B'); // Shift+Down
      expect(overlay.getDetailScrollOffset()).toBe(2);
      overlay.handleInput('\x1b[1;2A'); // Shift+Up
      expect(overlay.getDetailScrollOffset()).toBe(1);
      overlay.handleInput('k');
      expect(overlay.getDetailScrollOffset()).toBe(0);

      overlay.handleInput('\x1b[6~'); // PageDown
      const afterPgDn = overlay.getDetailScrollOffset();
      expect(afterPgDn).toBeGreaterThanOrEqual(4);
      overlay.handleInput('\x1b[5~'); // PageUp
      expect(overlay.getDetailScrollOffset()).toBe(0);

      overlay.handleInput('\x1b[<65;12;10M'); // SGR mouse wheel_down (+3)
      expect(overlay.getDetailScrollOffset()).toBe(3);
      overlay.handleInput('\x1b[<64;12;10M'); // SGR mouse wheel_up (-3)
      expect(overlay.getDetailScrollOffset()).toBe(0);

      // Pending item triggers open_inbox on 'n' and Enter
      overlay.handleInput('n');
      overlay.handleInput('\r');
      expect(actions).toEqual([
        { type: 'open_inbox', handoffId: 'hof_r5_pending', sessionCode: 'S-146' },
        { type: 'open_inbox', handoffId: 'hof_r5_pending', sessionCode: 'S-146' },
      ]);
      actions.length = 0;

      // Multi-record navigation: ↑/↓/←/→/Tab/Shift+Tab/1..9 switch selection AND reset detail scroll offset
      overlay.handleInput('\x1b[<65;12;10M'); // scroll down to 3
      expect(overlay.getDetailScrollOffset()).toBe(3);

      overlay.handleInput('\x1b[B'); // Down -> idx 1 (h4Dismissed)
      expect(overlay.getSelectedIndex()).toBe(1);
      expect(overlay.getDetailScrollOffset()).toBe(0);

      overlay.handleInput('j');
      expect(overlay.getDetailScrollOffset()).toBe(1);
      overlay.handleInput('\x1b[C'); // Right -> idx 2 (h3Digested)
      expect(overlay.getSelectedIndex()).toBe(2);
      expect(overlay.getDetailScrollOffset()).toBe(0);

      overlay.handleInput('j');
      overlay.handleInput('\t'); // Tab -> idx 3 (h2Superseded)
      expect(overlay.getSelectedIndex()).toBe(3);
      expect(overlay.getDetailScrollOffset()).toBe(0);

      overlay.handleInput('j');
      overlay.handleInput('\x1b[Z'); // Shift+Tab -> idx 2
      expect(overlay.getSelectedIndex()).toBe(2);
      expect(overlay.getDetailScrollOffset()).toBe(0);

      overlay.handleInput('\x1b[D'); // Left -> idx 1
      expect(overlay.getSelectedIndex()).toBe(1);

      overlay.handleInput('\x1b[A'); // Up -> idx 0
      expect(overlay.getSelectedIndex()).toBe(0);

      // Direct number keys 1..5
      overlay.handleInput('j');
      expect(overlay.getDetailScrollOffset()).toBe(1);
      overlay.handleInput('5'); // idx 4 (h1Legacy)
      expect(overlay.getSelectedIndex()).toBe(4);
      expect(overlay.getDetailScrollOffset()).toBe(0);
      overlay.handleInput('2'); // idx 1 (h4Dismissed)
      expect(overlay.getSelectedIndex()).toBe(1);

      // Non-pending items must NOT trigger open_inbox on 'n' or Enter
      for (const key of ['2', '3', '4', '5']) {
        overlay.handleInput(key);
        overlay.handleInput('n');
        overlay.handleInput('\r');
      }
      expect(actions).toEqual([]);

      // Historical dismissed record retains disposition banner AND original quickActions in detail
      overlay.handleInput('2'); // h4Dismissed
      overlay.setMaxHeightProvider(() => 34);
      const h4Plain = overlay.render(120).map(stripAnsi).join('\n');
      expect(h4Plain).toContain('处置结果');
      expect(h4Plain).toContain('[1] 确认实施');
      expect(h4Plain).toContain('按方案 1 落地并补齐 CJK 宽度单测');
      expect(h4Plain).toContain('$1');
      expect(h4Plain).toContain('确认实施');
      expect(h4Plain).toContain('$2');
      expect(h4Plain).toContain('补充原型');

      // Narrow (50 cols) and wide (120 cols) layout safety with CJK text across items
      for (const width of [50, 120]) {
        overlay.setMaxHeightProvider(() => 24);
        for (const key of ['1', '2', '3', '4', '5']) {
          overlay.handleInput(key);
          const lines = overlay.render(width);
          expect(lines.length).toBeLessThanOrEqual(24);
          for (const line of lines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          }
        }
      }
    });
  });

  it('computes round numbers and title count from totalCount when totalCount exceeds loaded handoffs.length', () => {
    withLocale('zh-CN', () => {
      const hLatest = makeHandoffFixture({
        id: 'hof_total_125',
        deliveryState: 'pending',
        headline: '最新第 125 轮简报',
        createdAt: '2026-12-29T10:05:00.000Z',
        updatedAt: '2026-12-29T10:05:00.000Z',
      });
      const hPrev = makeHandoffFixture({
        id: 'hof_total_124',
        deliveryState: 'dismissed',
        dispositionKind: 'dismiss',
        dispositionLabel: '标记已读',
        headline: '上一轮第 124 轮简报',
        createdAt: '2026-12-29T10:04:00.000Z',
        updatedAt: '2026-12-29T10:04:00.000Z',
      });

      const overlay = new HandoffHistoryOverlayComponent(
        {
          sessionCode: 'S-146',
          sessionTitle: '超百轮历史计数验证',
          sessionStatus: 'waiting',
          handoffs: [hLatest, hPrev],
          totalCount: 125,
        },
        () => {},
        () => {},
      );
      overlay.setMaxHeightProvider(() => 24);

      const firstPlain = overlay.render(120).map(stripAnsi).join('\n');
      expect(firstPlain).toContain('共 125 条');
      expect(firstPlain).toContain('#125');
      expect(firstPlain).toContain('#124');
      expect(firstPlain).toContain('第 #125/125 轮');
      expect(firstPlain).not.toContain('第 #2/2 轮');

      overlay.handleInput('\x1b[B'); // select index 1 -> round #124
      const secondPlain = overlay.render(120).map(stripAnsi).join('\n');
      expect(secondPlain).toContain('第 #124/125 轮');
    });
  });
});

describe('S-146.3: OrcTuiController integration', () => {
  it('shows Ctrl+Y history count in StatusLine inside WorkSession, toggles overlay via Ctrl+Y, and warns safely in Main session', async () => {
    const dir = await makeTempDir('orc-s146-tui-ctrly-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      language: 'zh-CN',
      bridge: new FakeBridge(),
    });
    let ctrl: OrcTuiController | undefined;

    try {
      const ws = app.workSessions.createWorkSession({
        title: '状态栏与 Ctrl+Y 联调',
        goal: '验证工作会话与主会话的 Ctrl+Y 行为',
      });
      app.store.createSessionHandoff({
        domainId: ws.domainId,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 1 轮历史简报',
        summaryMarkdown: '**结论**：第一轮内容。',
        summarySource: 'heuristic',
        deliveryState: 'dismissed',
        durationMs: 12_000,
      });
      app.store.createSessionHandoff({
        domainId: ws.domainId,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 2 轮待处置简报',
        summaryMarkdown: '**结论**：第二轮内容。',
        summarySource: 'llm',
        deliveryState: 'pending',
        durationMs: 18_000,
      });

      await withLocale('zh-CN', async () => {
        const term = new MemoryTerminal(136, 38);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'zh-CN',
          autoSummaryOnFinish: false,
        });
        ctrl.tui.start();

        // Main session: StatusLine does not show Ctrl+Y history; pressing Ctrl+Y warns without crashing
        const mainStatusPlain = stripAnsi(ctrl.statusLine.render(200).join('\n'));
        expect(mainStatusPlain).not.toContain('Ctrl+Y');
        expect(mainStatusPlain).not.toContain('处置历史');
        expect(
          ctrl.statusLine.buildSegments().leftSegments.some((seg) => seg.id === 'history'),
        ).toBe(false);

        term.sendInput('\x19'); // Ctrl+Y in main session
        expect(ctrl.tui.hasOverlay()).toBe(false);
        const feedAfterMainCtrlY = stripAnsi(ctrl.feed.render(120).join('\n'));
        expect(feedAfterMainCtrlY).toContain('当前不在工作会话中');

        // Enter WorkSession: StatusLine displays Ctrl+Y 处置历史(2)
        await ctrl.handleSubmit(`$session use ${ws.code}`);
        const wsStatusPlain = stripAnsi(ctrl.statusLine.render(200).join('\n'));
        expect(wsStatusPlain).toContain('Ctrl+Y');
        expect(wsStatusPlain).toContain('处置历史(2)');
        expect(
          ctrl.statusLine.buildSegments().leftSegments.some((seg) => seg.id === 'history'),
        ).toBe(true);

        // Press Ctrl+Y -> opens HandoffHistoryOverlayComponent with both rounds
        term.sendInput('\x19');
        expect(ctrl.tui.hasOverlay()).toBe(true);
        const overlayPlain = renderCompositedScreen(ctrl, 136, 38);
        expect(overlayPlain).toContain('处置历史');
        expect(overlayPlain).toContain(ws.code);
        expect(overlayPlain).toContain('共 2 条');
        expect(overlayPlain).toContain('第 2 轮待处置简报');
        expect(overlayPlain).toContain('第 1 轮历史简报');

        // Press Ctrl+Y again -> closes overlay
        term.sendInput('\x19');
        expect(ctrl.tui.hasOverlay()).toBe(false);
      });
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('opens history via $session history and $session history <code> (including archived sessions) and jumps to exact TaskInbox item on n', async () => {
    const dir = await makeTempDir('orc-s146-tui-cmd-');
    const dbPath = path.join(dir, 'orc.db');
    const app = createOrcApp({
      dbPath,
      homeDir: dir,
      language: 'zh-CN',
      bridge: new FakeBridge(),
    });
    let ctrl: OrcTuiController | undefined;

    try {
      const wsB = app.workSessions.createWorkSession({
        title: '目标会话 B（多条历史 + 非首位待办）',
        goal: '验证跳转待办箱精准定位',
      });
      const wsA = app.workSessions.createWorkSession({
        title: '更新的会话 A（占据待办箱第 0 位）',
        goal: '确保 wsB 的待办不在待办箱首位',
      });
      const wsArch = app.workSessions.createWorkSession({
        title: '已归档历史会话',
        goal: '验证 $session history <code> 支持归档会话',
      });

      // Seed wsB: 1 dismissed + 1 pending (created earlier than wsA pending so wsB is index 1 in Inbox)
      const wsBOld = app.store.createSessionHandoff({
        domainId: wsB.domainId,
        workSessionId: wsB.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'wsB 第 1 轮已处置',
        summaryMarkdown: '**结论**：旧轮次已完成。',
        summarySource: 'heuristic',
        deliveryState: 'dismissed',
        durationMs: 9_000,
      });
      const wsBPending = app.store.createSessionHandoff({
        domainId: wsB.domainId,
        workSessionId: wsB.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'wsB 第 2 轮待处置（应精准定位）',
        summaryMarkdown: '**结论**：请确认 wsB 的最终部署步骤。',
        summarySource: 'llm',
        deliveryState: 'pending',
        durationMs: 14_000,
      });

      // Seed wsA: newer pending handoff (index 0 in Inbox)
      const wsAPending = app.store.createSessionHandoff({
        domainId: wsA.domainId,
        workSessionId: wsA.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'wsA 最新待处置（占据待办箱首位）',
        summaryMarkdown: '**结论**：wsA 正在等待确认。',
        summarySource: 'llm',
        deliveryState: 'pending',
        durationMs: 11_000,
      });

      // Seed wsArch handoff then archive wsArch
      app.store.createSessionHandoff({
        domainId: wsArch.domainId,
        workSessionId: wsArch.id,
        workSessionStatus: 'done',
        outcome: 'done',
        headline: '归档会话的验收简报',
        summaryMarkdown: '**结论**：归档前已完成全部验证。',
        summarySource: 'llm',
        deliveryState: 'pending',
        durationMs: 22_000,
      });
      app.workSessionRunner.archiveSession(wsArch.code, { reason: '任务归档留存' });

      // Ensure deterministic timestamps so wsAPending is strictly newer than wsBPending
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb
          .prepare('UPDATE session_handoffs SET created_at = ? WHERE id = ?')
          .run('2026-12-29T08:00:00.000Z', wsBOld.id);
        rawDb
          .prepare('UPDATE session_handoffs SET created_at = ? WHERE id = ?')
          .run('2026-12-29T08:05:00.000Z', wsBPending.id);
        rawDb
          .prepare('UPDATE session_handoffs SET created_at = ? WHERE id = ?')
          .run('2026-12-29T08:10:00.000Z', wsAPending.id);
      } finally {
        rawDb.close();
      }

      // Verify $session history autocomplete includes subcommand and archived sessions
      const provider = new OrcAutocompleteProvider({
        cwd: dir,
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['personal'],
        sessionCodes: [wsB.code, wsA.code, wsArch.code],
        workSessions: [
          { code: wsB.code, title: wsB.title, status: wsB.status },
          { code: wsA.code, title: wsA.title, status: wsA.status },
        ],
        archivedWorkSessions: [
          { code: wsArch.code, title: wsArch.title, status: wsArch.status, archived: true },
        ],
        taskKeys: [],
        providerIds: [],
      });
      const { signal } = new AbortController();
      const subCompletions = await provider.getSuggestions(
        ['$session hi'],
        0,
        '$session hi'.length,
        { signal },
      );
      expect(subCompletions?.items.some((i) => i.value === 'history')).toBe(true);
      const archCompletions = await provider.getSuggestions(
        [`$session history ${wsArch.code}`],
        0,
        `$session history ${wsArch.code}`.length,
        { signal },
      );
      expect(archCompletions?.items.some((i) => i.value === `history ${wsArch.code}`)).toBe(true);

      await withLocale('zh-CN', async () => {
        const term = new MemoryTerminal(136, 38);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'zh-CN',
          autoSummaryOnFinish: false,
        });
        ctrl.tui.start();

        // Enter wsB and open history via `$session history`
        await ctrl.handleSubmit(`$session use ${wsB.code}`);
        await ctrl.handleSubmit('$session history');
        expect(ctrl.tui.hasOverlay()).toBe(true);
        const wsBHistoryPlain = renderCompositedScreen(ctrl, 136, 38);
        expect(wsBHistoryPlain).toContain(wsB.code);
        expect(wsBHistoryPlain).toContain('wsB 第 2 轮待处置（应精准定位）');

        // Press 'n' on pending item -> switches to TaskInboxOverlayComponent positioned on wsBPending (NOT wsAPending!)
        const pendingOrder = app.handoffs.listPending().map((h) => h.id);
        expect(pendingOrder).toEqual([wsAPending.id, wsBPending.id]);
        term.sendInput('n');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const inboxOverlay = ctrl.getInboxOverlay()!;
        expect(inboxOverlay.getSelectedHandoff()?.id).toBe(wsBPending.id);
        expect(inboxOverlay.getSelectedHandoff()?.sessionCode).toBe(wsB.code);

        // Close inbox overlay with Esc, then open archived session history via `$session history <code>`
        term.sendInput('\x1b');
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
        expect(ctrl.tui.hasOverlay()).toBe(false);

        await ctrl.handleSubmit(`$session history ${wsArch.code}`);
        expect(ctrl.tui.hasOverlay()).toBe(true);
        const archHistoryPlain = renderCompositedScreen(ctrl, 136, 38);
        expect(archHistoryPlain).toContain(wsArch.code);
        expect(archHistoryPlain).toContain('已归档历史会话');
        expect(archHistoryPlain).toContain('归档会话 · 任务归档留存');
        expect(archHistoryPlain).toContain('归档前已完成全部验证。');
      });
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('persists and renders concrete disposition labels after real TUI dismiss, inbox reply quick action, and complete actions', async () => {
    const dir = await makeTempDir('orc-s146-tui-real-disp-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '第 3 轮：已按方案 1 完成实施',
            conclusion: '已完成全部实施与单测验证。',
            dispositions: [],
            outputs: ['完成核心代码与测试'],
            nextStep: '请验收完成该工作会话。',
            quickActions: [],
          }),
        };
      }
      return {
        text: '已按 [1] 确认实施 完成改动并通过测试。',
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      language: 'zh-CN',
      bridge,
    });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: '真实 TUI 处置闭环验证',
        goal: '验证 dismiss / reply / complete 写回并在历史弹窗展示',
        cwd: dir,
      });

      await withLocale('zh-CN', async () => {
        const term = new MemoryTerminal(136, 38);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'zh-CN',
          autoSummaryOnFinish: false,
        });
        ctrl.tui.start();

        // 1) Round 1: real TUI dismiss via `$session ack <code>`
        const round1 = app.store.createSessionHandoff({
          domainId: ws.domainId,
          workSessionId: ws.id,
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
          headline: '第 1 轮：探索完成待确认已读',
          summaryMarkdown: '**结论**：第 1 轮探索结束。',
          summarySource: 'heuristic',
          deliveryState: 'pending',
          durationMs: 10_000,
        });
        await ctrl.handleSubmit(`$session ack ${ws.code}`);
        expect(app.store.getSessionHandoffById(round1.id)).toMatchObject({
          deliveryState: 'dismissed',
          dispositionKind: 'dismiss',
          dispositionLabel: '标记已读',
        });

        // 2) Round 2: real TUI Inbox quick-action reply (`[1] 确认实施`)
        const round2 = app.store.createSessionHandoff({
          domainId: ws.domainId,
          workSessionId: ws.id,
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
          headline: '第 2 轮：方案已定，等待选择执行',
          summaryMarkdown: '**结论**：方案 A 与方案 B 已整理。',
          summarySource: 'llm',
          deliveryState: 'pending',
          quickActions: [
            {
              id: '1',
              label: '确认实施',
              kind: 'reply',
              prompt: '按方案 1 确认实施',
              description: '落地实施并验证',
              recommended: true,
            },
            { id: 'ack', label: '标已读', kind: 'dismiss' },
          ],
          durationMs: 15_000,
        });

        await ctrl.handleSubmit('$inbox');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        // Empty composer Tab -> selects quick action index 0 (`[1] 确认实施`), Enter arms confirm, second Enter executes reply_session
        term.sendInput('\t');
        term.sendInput('\r');
        term.sendInput('\r');

        // Wait for background reply turn to finish and create Round 3 pending handoff
        await waitFor(
          () =>
            app.handoffs.countForWorkSessionId(ws.id) === 3 &&
            !app.workSessionRunner.isRunning(ws.id),
          5000,
        );

        expect(app.store.getSessionHandoffById(round2.id)).toMatchObject({
          deliveryState: 'dismissed',
          dispositionKind: 'reply',
          dispositionLabel: '[1] 确认实施',
        });

        // Close inbox if still open
        if (ctrl.tui.hasOverlay()) {
          term.sendInput('\x1b');
        }

        // 3) Round 3: real TUI complete via `$session complete <code> :: <summary>`
        await ctrl.handleSubmit(`$session complete ${ws.code} :: 全部单测验收通过`);
        const allHandoffs = app.handoffs.listForWorkSessionId(ws.id);
        expect(allHandoffs).toHaveLength(3);
        expect(allHandoffs[0]).toMatchObject({
          deliveryState: 'dismissed',
          dispositionKind: 'complete',
          dispositionLabel: '验收完成',
          dispositionDetail: '全部单测验收通过',
        });

        // Open history overlay via `$session history <code>` and verify all 3 concrete labels render
        await ctrl.handleSubmit(`$session history ${ws.code}`);
        expect(ctrl.tui.hasOverlay()).toBe(true);

        const viewR3 = renderCompositedScreen(ctrl, 136, 38);
        expect(viewR3).toContain('共 3 条');
        expect(viewR3).toContain('验收完成');
        expect(viewR3).toContain('[1] 确认实施');
        expect(viewR3).toContain('标记已读');
        expect(viewR3).toContain('全部单测验收通过');

        // Navigate to Round 2 -> verify disposition banner & preserved quickActions
        term.sendInput('\x1b[B');
        const viewR2 = renderCompositedScreen(ctrl, 136, 38);
        expect(viewR2).toContain('处置结果');
        expect(viewR2).toContain('[1] 确认实施');
        expect(viewR2).toContain('$1');

        // Navigate to Round 1 -> verify '标记已读' banner
        term.sendInput('\x1b[B');
        const viewR1 = renderCompositedScreen(ctrl, 136, 38);
        expect(viewR1).toContain('处置结果');
        expect(viewR1).toContain('标记已读');
      });
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('forwards SGR mouse wheel to HandoffHistoryOverlayComponent, live-refreshes on refreshUi(), and clears getHistoryOverlay() on close', async () => {
    const dir = await makeTempDir('orc-s146-tui-wheel-refresh-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      language: 'zh-CN',
      bridge: new FakeBridge(),
    });
    let ctrl: OrcTuiController | undefined;

    try {
      const ws = app.workSessions.createWorkSession({
        title: '滚轮透传与实时刷新验证',
        goal: '验证真实 TUI 下滚轮驱动详情滚动与 refreshUi 实时更新',
      });
      const longDetails = Array.from(
        { length: 42 },
        (_, i) => `- 详情条目 ${i + 1}：真实 TUI 历史弹窗滚轮透传滚动检查内容`,
      ).join('\n');
      app.store.createSessionHandoff({
        domainId: ws.domainId,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第 1 轮长报告简报',
        summaryMarkdown: `**结论**：长正文用于验证真实 TUI 滚轮透传。\n\n**关键产出**：\n${longDetails}`,
        summarySource: 'llm',
        deliveryState: 'pending',
        durationMs: 14_000,
      });

      await withLocale('zh-CN', async () => {
        const term = new MemoryTerminal(136, 34);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'zh-CN',
          autoSummaryOnFinish: false,
        });
        ctrl.tui.start();

        await ctrl.handleSubmit(`$session use ${ws.code}`);
        expect(ctrl.getHistoryOverlay()).toBeUndefined();

        // Open history overlay via Ctrl+Y
        term.sendInput('\x19');
        expect(ctrl.tui.hasOverlay()).toBe(true);
        const overlay = ctrl.getHistoryOverlay();
        expect(overlay).toBeDefined();

        // Render once so viewport & maxDetailScrollOffset are initialized
        const beforeRefreshPlain = renderCompositedScreen(ctrl, 136, 34);
        expect(beforeRefreshPlain).toContain('1 条记录');
        expect(beforeRefreshPlain).toContain('长正文用于验证真实 TUI 滚轮透传');
        expect(overlay!.getDetailScrollOffset()).toBe(0);

        // Send SGR mouse wheel down through real OrcTuiController input pipeline
        term.sendInput('\x1b[<65;12;10M');
        expect(overlay!.getDetailScrollOffset()).toBeGreaterThan(0);

        // Send SGR mouse wheel up -> scrolls back to top
        term.sendInput('\x1b[<64;12;10M');
        expect(overlay!.getDetailScrollOffset()).toBe(0);

        // While overlay stays open, persist a new handoff and call refreshUi() -> live refresh displays it
        app.store.createSessionHandoff({
          domainId: ws.domainId,
          workSessionId: ws.id,
          workSessionStatus: 'waiting',
          outcome: 'done',
          headline: '第 2 轮实时新增简报',
          summaryMarkdown: '**结论**：弹窗打开期间实时写入的新一轮结果。',
          summarySource: 'llm',
          deliveryState: 'pending',
          durationMs: 9_000,
        });
        ctrl.refreshUi();

        const afterRefreshPlain = renderCompositedScreen(ctrl, 136, 34);
        expect(afterRefreshPlain).toContain('共 2 条');
        expect(afterRefreshPlain).toContain('第 2 轮实时新增简报');
        expect(afterRefreshPlain).toContain('第 1 轮长报告简报');

        // Close overlay -> getHistoryOverlay() resets to undefined
        term.sendInput('\x1b');
        expect(ctrl.tui.hasOverlay()).toBe(false);
        expect(ctrl.getHistoryOverlay()).toBeUndefined();
      });
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

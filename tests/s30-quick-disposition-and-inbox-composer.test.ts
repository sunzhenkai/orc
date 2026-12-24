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
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  buildQuickActionsForHandoff,
  extractReplyQuickActionsFromText,
  resolveEffectiveQuickActions,
} from '../src/app/task-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { TaskInboxOverlayComponent } from '../src/cli/tui/components/task-inbox-overlay.js';
import { palette } from '../src/cli/tui/theme.js';
import { assessOrchestratorInput, findReferencedTaskCodes } from '../src/domain/task-intake.js';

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

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason?: unknown) => void;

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

describe('Slice 30: Unified Quick Actions, Main-Session $do / Anti-Miscreation & Always-On Task Inbox Composer', () => {
  it('migrates SQLite v6 -> v7 cleanly, tolerates malformed quick_actions_json, and falls back deterministically for legacy rows', async () => {
    const dir = await makeTempDir('orc-s30-v7-migration-');
    const dbPath = path.join(dir, 'orc.db');

    // Create a DB, then downgrade task_handoffs to exact v6 schema (without quick_actions_json)
    const store1 = new SqliteStore({ dbPath });
    const domain = store1.getActiveDomain()!;
    const task = store1.createTask({
      domainId: domain.id,
      domainSlug: domain.slug,
      title: 'Legacy v6 handoff task',
      problem: 'Verify v6 -> v7 migration',
      cwd: dir,
      tier: 'simple',
    });
    store1.db.exec(`
      DROP TABLE task_handoffs;
      DELETE FROM schema_migrations WHERE version = 7;
      CREATE TABLE task_handoffs (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        origin_session_id TEXT,
        task_status TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('awaiting_action', 'completed', 'failed', 'blocked')),
        headline TEXT NOT NULL,
        summary_markdown TEXT NOT NULL,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        follow_up_hint TEXT,
        summary_source TEXT NOT NULL CHECK (summary_source IN ('llm', 'heuristic')),
        delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'digested', 'dismissed', 'superseded')),
        digested_session_id TEXT,
        digested_message_id TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO task_handoffs (
        id, domain_id, task_id, task_status, outcome, headline, summary_markdown,
        artifacts_json, summary_source, delivery_state, duration_ms, created_at, updated_at
      ) VALUES (
        'hof_legacy_v6', '${domain.id}', '${task.id}', 'verifying', 'awaiting_action',
        '是否推送到远端？',
        '本地 main 含提交 4907745，是否连带推送？\n- [1] (Recommended) 连带推送 main\n- [2] 暂不推送',
        '[]', 'heuristic', 'pending', 1200, '2026-12-24T12:00:00Z', '2026-12-24T12:00:00Z'
      );
    `);
    store1.close();

    // Reopen -> migration v7 adds quick_actions_json with default '[]'
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge(() => ({ text: 'ok' })) });
    try {
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // Legacy row has empty persisted quickActions -> resolveEffectiveQuickActions derives contextual + base actions
      const legacy = app.store.getTaskHandoffById('hof_legacy_v6')!;
      expect(legacy.quickActions).toEqual([]);
      const resolved = resolveEffectiveQuickActions(legacy);
      expect(resolved.filter((a) => a.kind === 'reply').map((a) => a.id)).toEqual(['1', '2']);
      expect(resolved[0]!.recommended).toBe(true);
      expect(resolved.some((a) => a.id === 'done' && a.kind === 'complete')).toBe(true);

      // Corrupt JSON in quick_actions_json never throws and degrades cleanly
      app.store.db
        .prepare("UPDATE task_handoffs SET quick_actions_json = '{bad json' WHERE id = ?")
        .run('hof_legacy_v6');
      expect(app.store.getTaskHandoffById('hof_legacy_v6')?.quickActions).toEqual([]);

      // Valid persisted quickActions round-trip cleanly
      const saved = app.store.createTaskHandoff({
        domainId: domain.id,
        taskId: task.id,
        taskStatus: 'verifying',
        outcome: 'awaiting_action',
        headline: '新简报',
        summaryMarkdown: '**结论**：就绪',
        quickActions: [
          { id: '1', label: '立即发布', kind: 'reply', prompt: '选 1：立即发布', recommended: true },
          { id: 'done', label: '验收完成', kind: 'complete' },
        ],
        summarySource: 'llm',
      });
      expect(saved.quickActions).toHaveLength(2);
      expect(saved.quickActions?.[0]).toMatchObject({
        id: '1',
        label: '立即发布',
        kind: 'reply',
        recommended: true,
      });
    } finally {
      await app.close();
    }
  });

  it('extracts contextual [1]/[2] choices accurately without false positives on plain numbered steps and adapts actions by task state', () => {
    // 1. Real P-2 screenshot reply with [1] (Recommended) and [2]
    const p2Reply = [
      '本地 main 含非本轮提交 4907745，是否连带推送到 origin/main？',
      '- [1] (Recommended) 经 grepom push 连带推送 main 到 origin/main（含 4907745 与 7f55eda）',
      '- [2] 暂不推送，仅保留本地 main 与已构建生效状态',
    ].join('\n');
    const extracted = extractReplyQuickActionsFromText(p2Reply);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]).toMatchObject({
      id: '1',
      kind: 'reply',
      recommended: true,
    });
    expect(extracted[0]!.prompt).toContain('4907745');
    expect(extracted[1]).toMatchObject({ id: '2', kind: 'reply' });
    expect(extracted[1]!.recommended).toBeUndefined();

    // 2. Review Focus: plain completed numbered steps (no choice/question cue) must NOT become fake reply buttons
    const plainSteps = [
      '本次已完成以下改动：',
      '1. 更新 src/domain/types.ts 类型定义',
      '2. 添加 SQLite migration v7',
      '3. 运行全量测试全部通过',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(plainSteps)).toEqual([]);

    // 3. State-adaptive baseline actions
    const failedActions = buildQuickActionsForHandoff({
      taskStatus: 'failed',
      outcome: 'failed',
    });
    expect(failedActions.map((a) => a.id)).toEqual(['retry', 'open', 'ack', 'cancel']);
    expect(failedActions[0]!.recommended).toBe(true);

    const completedActions = buildQuickActionsForHandoff({
      taskStatus: 'completed',
      outcome: 'completed',
    });
    expect(completedActions.map((a) => a.id)).toEqual(['ack', 'open']);
    expect(completedActions[0]!.recommended).toBe(true);
  });

  it('supports Main-Session zero-LLM $do (including autocomplete, single-task shorthand, busy execution) and prevents natural-language miscreation on pending task references', async () => {
    const dir = await makeTempDir('orc-s30-main-do-');
    const p1Gate = new Deferred<string>();
    const p1FollowUpPrompts: string[] = [];
    const mainTurnCalls: Array<{ input: string; systemPrompt?: string }> = [];
    const busyMainGate = new Deferred<string>();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '本地 main 含非本轮提交，待确认是否连带推送',
            conclusion: '本地 main 含 4907745 与 7f55eda，等待确认是否连带推送。',
            outputs: ['[1] 连带推送 main（推荐）', '[2] 暂不推送'],
            nextStep: '请确认选 1 还是 2。',
            quickActions: [
              { label: '连带推送 main', prompt: '选 1：经 grepom push 连带推送 main', recommended: true },
              { label: '暂不推送', prompt: '选 2：暂不推送，仅保留本地 main' },
            ],
          }),
        };
      }
      if (req.input.includes('以下是后台任务传回主会话的结构化人话简报')) {
        mainTurnCalls.push({ input: req.input });
        return { text: '主会话自动总结：P-1 待确认是否推送，可直接 $do P-1 1 或 Ctrl+N 处理。' };
      }
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        return { text: await busyMainGate.promise };
      }
      if (req.input.includes('准备发布 orc')) {
        return { text: await p1Gate.promise };
      }
      if (req.input.includes('选 1：经 grepom push')) {
        p1FollowUpPrompts.push(req.input);
        return { text: '已连带推送 main 到 origin/main。' };
      }
      mainTurnCalls.push({
        input: req.input,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
      });
      return { text: '收到主会话处理指令。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryDebounceMs: 25,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$switch orchestrator');
        await ctrl.handleSubmit('准备发布 orc 主分支变更');

        p1Gate.resolve(
          [
            '## 本地分支核查与推送建议',
            '',
            '本地 main 分支当前含非本轮提交 `4907745`（composer 模型展示）与本轮提交 `7f55eda`（@file 补全收敛），两者均已通过本地构建与测试验证。',
            '由于 `4907745` 属于前序未推送改动，请确认是否一并推送到 `origin/main`：',
            '- [1] (Recommended) 经 grepom push 连带推送 main 到 origin/main（含 4907745 与 7f55eda）',
            '- [2] 暂不推送，仅保留本地 main 与已构建生效状态',
          ].join('\n'),
        );
        await app.backgroundTasks.waitForTasks(['P-1']);
        await waitFor(() => mainTurnCalls.length === 1 && !ctrl.isBusy());

        // Auto-summary digest packet carries LLM-distilled structured quickActions & `$do` guidance without calling tools
        expect(mainTurnCalls[0]!.input).toContain('可用快捷处置');
        expect(mainTurnCalls[0]!.input).toContain('[1] 连带推送 main');
        expect(mainTurnCalls[0]!.input).toContain('[2] 暂不推送');
        expect(mainTurnCalls[0]!.input).toContain('禁止调用任何工具');

        // Verify token-boundary matching + anti-miscreation unit guarantees
        expect(findReferencedTaskCodes('让P-1选1推上去', ['P-1'])).toEqual(['P-1']);
        expect(findReferencedTaskCodes('检查 HTTP-1 和 P-10 状态', ['P-1'])).toEqual([]);
        const nlAssessment = assessOrchestratorInput('让 P-1 选 1 推上去', {
          pendingTaskCodes: ['P-1'],
        });
        expect(nlAssessment.shouldDispatchBackground).toBe(false);
        expect(nlAssessment.classification).toBe('conversation');

        // Natural language referencing already-summarized pending P-1 stays in Main Orchestrator (no spurious P-2!)
        // AND injects P-1's summary + quickActions into systemPrompt!
        mainTurnCalls.length = 0;
        await ctrl.handleSubmit('帮我确认一下 P-1 选 1 有没有风险再推送');
        expect(app.planner.listTasks('personal').map((t) => t.code)).toEqual(['P-1']);
        expect(mainTurnCalls).toHaveLength(1);
        expect(mainTurnCalls[0]!.systemPrompt ?? '').toContain('P-1');
        expect(mainTurnCalls[0]!.systemPrompt ?? '').toContain('可用快捷处置');
        expect(ctrl.getPendingHandoffCount()).toBe(1);

        // Unrelated chat still does NOT duplicate already-summarized P-1
        mainTurnCalls.length = 0;
        await ctrl.handleSubmit('聊点别的：今天天气如何？');
        expect(mainTurnCalls).toHaveLength(1);
        expect(mainTurnCalls[0]!.systemPrompt ?? '').not.toContain('Pending Background Task Reports');

        // `$do ` autocomplete lists P-1's quick actions with autoSubmitOnConfirm
        const ac = new OrcAutocompleteProvider({
          cwd: dir,
          activeMode: 'orchestrator',
          promptTemplates: [],
          acpCommands: [],
          domainSlugs: ['personal'],
          taskCodes: ['P-1'],
          pendingQuickDispositions: [
            {
              handoffId: app.handoffs.getLatestForTask('P-1')!.id,
              taskCode: 'P-1',
              taskTitle: '准备发布 orc 主分支变更',
              actions: resolveEffectiveQuickActions(app.handoffs.getLatestForTask('P-1')!),
            },
          ],
          subtaskKeys: [],
          providerIds: ['openai'],
        });
        const doSuggestions = await ac.getSuggestions(['$do '], 0, 4, {
          signal: new AbortController().signal,
        });
        expect(doSuggestions?.items.some((i) => i.value === 'P-1 1')).toBe(true);
        expect(doSuggestions?.items.some((i) => i.value === 'P-1 done')).toBe(true);

        // Zero-LLM `$do 1` (single pending task shorthand) immediately dispatches contextual reply #1!
        mainTurnCalls.length = 0;
        await ctrl.handleSubmit('$do 1');
        await app.backgroundTasks.waitForTasks(['P-1']);
        expect(mainTurnCalls).toHaveLength(0); // ZERO Main LLM calls!
        expect(p1FollowUpPrompts).toHaveLength(1);
        expect(p1FollowUpPrompts[0]).toContain('连带推送 main');

        // Now P-1 finished turn 2 -> test `$do P-1 done` while Main Session is BUSY!
        const busyPromise = ctrl.handleSubmit('HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());
        await ctrl.handleSubmit('$do P-1 done 已核对推送记录');
        expect(app.planner.getTask('P-1').status).toBe('completed');
        expect(app.planner.getTask('P-1').verificationSummary).toContain('已核对推送记录');
        expect(ctrl.getPendingHandoffCount()).toBe(0);

        busyMainGate.resolve('主会话完成');
        await busyPromise;
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('provides always-on full Inbox Composer (/skill, $ pinned actions, @file, !shell/!!shell, draft retention), Shift+Tab Action Bar, Ctrl+O 3-view context, scrolling, busy $open guard, and narrow layout safety', async () => {
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';
    const dir = await makeTempDir('orc-s30-inbox-composer-');
    const taskSubdir = path.join(dir, 'subproj');
    await fs.mkdir(path.join(dir, '.agents', 'skills', 'way2ship'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.agents', 'skills', 'way2ship', 'SKILL.md'),
      '---\nname: way2ship\ndescription: Ship verified changes\n---\n# way2ship\n',
      'utf8',
    );
    await fs.mkdir(taskSubdir, { recursive: true });
    await fs.writeFile(path.join(taskSubdir, 'notes.md'), '# task notes\n', 'utf8');

    const p2Gate = new Deferred<string>();
    const p3Gate = new Deferred<string>();
    const busyGate = new Deferred<string>();
    const capturedReplies: Array<{ input: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        return { text: await busyGate.promise };
      }
      if (req.input.includes('任务一检查')) {
        return {
          text: [
            '本地 main 含提交 4907745，是否连带推送？',
            '- [1] (Recommended) 连带推送 main',
            '- [2] 暂不推送',
          ].join('\n'),
        };
      }
      if (req.input.includes('任务二检查')) {
        return { text: await p2Gate.promise };
      }
      if (req.input.includes('任务三并发')) {
        return { text: await p3Gate.promise };
      }
      capturedReplies.push({ input: req.input });
      return { text: '收到后续指令并执行完毕。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.refreshWorkspaceAndDiagnostics();
        await ctrl.handleSubmit('$switch orchestrator');

        // Dispatch P-1 (completes immediately) and P-2 (long output with distinct full reply)
        await ctrl.handleSubmit('任务一检查发布状态');
        await app.backgroundTasks.waitForTasks(['P-1']);

        await ctrl.handleSubmit('任务二检查磁盘与配置');
        p2Gate.resolve(
          [
            '## 详细巡检报告',
            ...Array.from({ length: 30 }, (_, idx) => `- 检查项 ${idx + 1}：路径 \`/srv/item-${idx + 1}\` 正常`),
          ].join('\n'),
        );
        await app.backgroundTasks.waitForTasks(['P-2']);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Open Ctrl+N -> Composer is immediately focused at the bottom!
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;
        expect(overlay.getFocusArea()).toBe('composer');
        expect(overlay.getComposerEditor().focused).toBe(true);
        expect(overlay.getSelectedHandoff()?.taskCode).toBe('P-2');

        // 1. Scroll long detail while Composer has focus (even with draft text typed!)
        term.sendInput('先记个草稿');
        expect(overlay.getComposerEditor().getText()).toBe('先记个草稿');
        term.sendInput('\x1b[6~'); // PgDn
        expect(overlay.getDetailScrollOffset()).toBeGreaterThan(0);
        term.sendInput('\x1b[1;2B'); // Shift+Down
        const afterShiftDown = overlay.getDetailScrollOffset();
        term.sendInput('\x1b[1;2A'); // Shift+Up
        expect(overlay.getDetailScrollOffset()).toBe(Math.max(0, afterShiftDown - 2));
        expect(overlay.getComposerEditor().getText()).toBe('先记个草稿');

        // 2. Review Focus: background task finishes while typing -> updateData preserves P-2 selection & draft!
        const p3Handle = app.backgroundTasks.dispatchTaskTurn({
          domainSlug: 'personal',
          title: '任务三并发完成',
          problem: '任务三并发',
          input: '任务三并发',
          cwd: taskSubdir,
          tier: 'simple',
        });
        p3Gate.resolve('P-3 并发完成，待确认。');
        await p3Handle.promise;
        expect(overlay.getSelectedHandoff()?.taskCode).toBe('P-2');
        expect(overlay.getComposerEditor().getText()).toBe('先记个草稿');

        // 3. Ctrl+O cycles 3 views (summary -> full -> context -> summary) right inside the modal!
        term.sendInput('\x0f');
        expect(overlay.getViewMode()).not.toBe('summary');
        // Cycle until we hit `context` and verify task metadata + transcript appear
        let sawContext = overlay.getViewMode() === 'context';
        for (let step = 0; step < 3 && !sawContext; step += 1) {
          term.sendInput('\x0f');
          sawContext = overlay.getViewMode() === 'context';
        }
        expect(sawContext).toBe(true);
        const ctxPlain = stripAnsi(overlay.render(118).join('\n'));
        expect(ctxPlain).toContain('[任务上下文]');
        expect(ctxPlain).toContain('任务概览');
        expect(ctxPlain).toContain('任务二检查');

        // 4. Switch tasks via Ctrl+Down to P-1 and back to P-2 -> per-task draft preserved!
        const initialCode = overlay.getSelectedHandoff()!.taskCode;
        term.sendInput('\x1b[1;5B'); // Ctrl+Down
        expect(overlay.getSelectedHandoff()!.taskCode).not.toBe(initialCode);
        expect(overlay.getComposerEditor().getText()).toBe('');
        term.sendInput('\x1b[1;5A'); // Ctrl+Up
        expect(overlay.getSelectedHandoff()!.taskCode).toBe(initialCode);
        expect(overlay.getComposerEditor().getText()).toBe('先记个草稿');

        // Clear draft via Ctrl+C (keeps modal open)
        term.sendInput('\x03');
        expect(overlay.getComposerEditor().getText()).toBe('');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);

        // 5. `/` skill completion inserts `/way2ship ` without submitting
        for (const ch of '/way') {
          term.sendInput(ch);
        }
        await waitFor(() => overlay.getComposerEditor().isShowingAutocomplete());
        term.sendInput('\r');
        expect(overlay.getComposerEditor().getText()).toContain('/way2ship ');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        term.sendInput('\x03');

        // 6. `$` completion pins task quick actions and runs `$perm auto` inline without closing modal
        term.sendInput('$');
        await waitFor(() => overlay.getComposerEditor().isShowingAutocomplete());
        // Width/height safety across narrow & wide screens WHILE autocomplete popup is open!
        for (const [cols, rows] of [
          [72, 24],
          [110, 32],
          [140, 38],
        ] as const) {
          overlay.setMaxHeightProvider(() => Math.max(16, Math.floor(rows * 0.88)));
          const rendered = overlay.render(Math.max(64, Math.floor(cols * 0.92)));
          expect(rendered.length).toBeLessThanOrEqual(Math.max(16, Math.floor(rows * 0.88)));
          for (const line of rendered) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(Math.max(64, Math.floor(cols * 0.92)));
            expect(line).toContain(palette.backdropBgCode);
            expect(line).not.toContain(palette.modalBgCode);
          }
        }
        term.sendInput('\x1b'); // Esc closes autocomplete without closing modal!
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(overlay.getComposerEditor().isShowingAutocomplete()).toBe(false);
        term.sendInput('\x03');

        term.sendInput('$perm auto');
        term.sendInput('\r');
        await waitFor(() => overlay.getFeedback() !== undefined);
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(overlay.getFeedback()?.level).toBe('ok');

        // 7. `!!echo` runs shell inline, sets 📎shell badge, and attaches output to next reply!
        term.sendInput('!!echo INBOX_SHELL_OK');
        term.sendInput('\r');
        await waitFor(
          () =>
            overlay.getFeedback()?.level === 'ok' &&
            (overlay.getFeedback()?.message ?? '').includes('INBOX_SHELL_OK'),
        );
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(stripAnsi(overlay.render(118).join('\n'))).toContain('shell');

        // Switch to P-1 (which has contextual quick actions [1] & [2]) and execute `$1`!
        while (overlay.getSelectedHandoff()?.taskCode !== 'P-1') {
          term.sendInput('\x1b[1;5B');
        }
        const p1Plain = stripAnsi(overlay.render(122).join('\n'));
        expect(p1Plain).toContain('1:连带推送 main');
        expect(p1Plain).toContain('2:暂不推送');

        // Send `$1` from composer -> dispatches contextual reply #1 WITH attached !!shell output!
        term.sendInput('$1');
        term.sendInput('\r');
        await waitFor(
          () =>
            capturedReplies.some(
              (r) => r.input.includes('连带推送 main') && r.input.includes('INBOX_SHELL_OK'),
            ),
          3000,
          () =>
            JSON.stringify({
              capturedReplies,
              editorText: overlay.getComposerEditor().getText(),
              ac: overlay.getComposerEditor().isShowingAutocomplete(),
              fb: overlay.getFeedback(),
              sel: overlay.getSelectedHandoff()?.taskCode,
              focus: overlay.getFocusArea(),
              pending: app.handoffs.listPending('personal').map((h) => h.taskCode),
            }),
        );
        await app.backgroundTasks.waitForTasks(['P-1']);

        // 8. Switch to P-3 (whose cwd is `subproj/`) and verify `@notes` resolves `notes.md` from task cwd
        while (overlay.getSelectedHandoff()?.taskCode !== 'P-3') {
          term.sendInput('\x1b[1;5B');
        }
        for (const ch of '@not') {
          term.sendInput(ch);
        }
        await waitFor(() => overlay.getComposerEditor().isShowingAutocomplete());
        term.sendInput('\t');
        expect(overlay.getComposerEditor().getText()).toContain('@notes.md');
        term.sendInput('\x03');

        // 9. Empty composer Tab jumps to Action Bar -> Enter/d executes quick disposition
        term.sendInput('\t');
        expect(overlay.getFocusArea()).toBe('actions');
        const targetCodeBeforeDone = overlay.getSelectedHandoff()!.taskCode;
        term.sendInput('d');
        expect(app.planner.getTask(targetCodeBeforeDone).status).toBe('completed');

        // 10. Review Focus: when Main Session is busy, `$open` inside Inbox shows inline warning and does NOT close modal!
        term.sendInput('\x1b'); // Close overlay momentarily to start busy Main turn
        const busyPromise = ctrl.handleSubmit('HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const busyOverlay = ctrl.getInboxOverlay()!;
        term.sendInput('$open');
        term.sendInput('\r');
        expect(ctrl.isInboxOverlayOpen()).toBe(true); // MUST stay open!
        expect(busyOverlay.getFeedback()?.level).toBe('warn');
        expect(busyOverlay.getFeedback()?.message).toContain('Ctrl+O');

        busyGate.resolve('done');
        await busyPromise;
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });
});

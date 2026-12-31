import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  extractReplyQuickActionsFromText,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { palette } from '../src/cli/tui/theme.js';
import { findReferencedSessionCodes } from '../src/domain/work-session-search.js';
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

function seedSyntheticV6Database(dbPath: string, cwd: string): { domainId: string; taskId: string } {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES
      (1,'2026-01-01'),(2,'2026-01-01'),(3,'2026-01-01'),(4,'2026-01-01'),(5,'2026-01-01'),(6,'2026-01-01');

    CREATE TABLE domains (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', default_cwd TEXT, system_prompt TEXT,
      default_binding_json TEXT, allowed_providers_json TEXT, env_passthrough_json TEXT,
      is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO domains VALUES ('dom_p','personal','Personal','',NULL,NULL,NULL,NULL,NULL,1,'2026-01-01','2026-01-01');

    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
      api_key_env TEXT, secret_ref TEXT, default_model TEXT NOT NULL, models_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'orchestrator', 'task_orchestrator', 'subtask')),
      task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT, acp_session_id TEXT,
      cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO sessions VALUES ('ses_v6_1','dom_p','task_orchestrator','tsk_v6_1',NULL,'[P-1] Legacy v6 handoff task',NULL,NULL,'${cwd}','2026-01-01','2026-01-01');

    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, thinking TEXT, tool_calls_json TEXT, usage_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, problem TEXT NOT NULL, status TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'simple', policy_json TEXT NOT NULL, auto_created INTEGER NOT NULL DEFAULT 0,
      route_reason TEXT, verification_summary TEXT, cwd TEXT NOT NULL, origin_session_id TEXT,
      orchestrator_session_id TEXT NOT NULL, active_plan_version INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, permission_mode TEXT
    );
    INSERT INTO tasks VALUES (
      'tsk_v6_1','dom_p','P-1','Legacy v6 handoff task','Verify v6 -> v12 migration','verifying','simple',
      '{"planMode":"none","executionMode":"direct","verificationMode":"quick"}',0,
      NULL,NULL,'${cwd}',NULL,'ses_v6_1',NULL,'2026-01-01','2026-01-01',NULL
    );

    CREATE TABLE task_plans (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, markdown TEXT NOT NULL, sections_json TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id, version)
    );
    CREATE TABLE subtasks (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      key TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, acceptance TEXT NOT NULL DEFAULT '',
      depends_on_json TEXT NOT NULL DEFAULT '[]', binding_json TEXT, status TEXT NOT NULL,
      session_id TEXT NOT NULL, summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]', error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, role_id TEXT, UNIQUE(task_id, key)
    );
    CREATE TABLE task_todos (
      id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
      parent_id TEXT REFERENCES task_todos(id) ON DELETE CASCADE, position INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL, status TEXT NOT NULL, note TEXT, owner_subtask_key TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE task_checkpoints (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, stage TEXT NOT NULL, confirmed_intent TEXT, criterion TEXT,
      decisions_json TEXT NOT NULL DEFAULT '[]', blockers_json TEXT NOT NULL DEFAULT '[]',
      next_action TEXT NOT NULL DEFAULT '', context_summary TEXT NOT NULL DEFAULT '',
      active_subtask_keys_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, UNIQUE(task_id, version)
    );
    CREATE TABLE task_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_status TEXT NOT NULL, to_status TEXT NOT NULL, from_tier TEXT NOT NULL, to_tier TEXT NOT NULL,
      reason TEXT, actor TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      task_id TEXT, subtask_id TEXT, harness_kind TEXT NOT NULL, agent_ref TEXT NOT NULL,
      model TEXT, status TEXT NOT NULL, usage_json TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE TABLE run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE role_delegations (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      parent_session_id TEXT, task_id TEXT, role_id TEXT NOT NULL, mode TEXT NOT NULL,
      prompt TEXT NOT NULL, binding_label TEXT NOT NULL, status TEXT NOT NULL,
      result_summary TEXT, result_content TEXT, council_payload_json TEXT, error TEXT,
      duration_ms INTEGER, started_at TEXT NOT NULL, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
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
      'hof_legacy_v6', 'dom_p', 'tsk_v6_1', 'verifying', 'awaiting_action',
      '是否推送到远端？',
      '本地 main 含提交 4907745，是否连带推送？\n- [1] (Recommended) 连带推送 main\n- [2] 先展示 diff 摘要再决定',
      '[]', 'heuristic', 'pending', 1200, '2026-12-24T12:00:00Z', '2026-12-24T12:00:00Z'
    );
  `);
  db.close();
  return { domainId: 'dom_p', taskId: 'tsk_v6_1' };
}

describe('Slice 30: Unified Quick Actions, Main-Session $do / Anti-Miscreation & Always-On Session Inbox Composer', () => {
  it('migrates SQLite v6 -> v12 cleanly, tolerates malformed quick_actions_json, and falls back deterministically for legacy rows', async () => {
    const dir = await makeTempDir('orc-s30-v7-migration-');
    const dbPath = path.join(dir, 'orc.db');

    // Seed exact legacy v6 schema (task_handoffs without quick_actions_json)
    const { domainId, taskId } = seedSyntheticV6Database(dbPath, dir);

    // Reopen -> migrations v7..v12 add quick_actions_json and migrate losslessly into session_handoffs
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge(() => ({ text: 'ok' })) });
    try {
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // Legacy row has empty persisted quickActions -> resolveEffectiveQuickActions does NOT regex-guess free-text options
      const legacy = app.store.getSessionHandoffById('hof_legacy_v6')!;
      expect(legacy.quickActions).toEqual([]);
      expect(legacy.workSessionStatus).toBe('waiting');
      const resolved = resolveEffectiveQuickActions(legacy);
      expect(resolved.filter((a) => a.kind === 'reply')).toEqual([]);
      expect(resolved.some((a) => a.id === 'done' && a.kind === 'complete')).toBe(true);

      // Corrupt JSON in quick_actions_json never throws and degrades cleanly
      app.store.db
        .prepare("UPDATE session_handoffs SET quick_actions_json = '{bad json' WHERE id = ?")
        .run('hof_legacy_v6');
      expect(app.store.getSessionHandoffById('hof_legacy_v6')?.quickActions).toEqual([]);

      // Valid persisted quickActions round-trip cleanly
      const saved = app.store.createSessionHandoff({
        domainId,
        workSessionId: taskId,
        workSessionStatus: 'waiting',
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

  it('extracts contextual choices from structured orc-quick-actions blocks without false positives on free-text lists and adapts actions by work session state', () => {
    // 1. Structured orc-quick-actions block preserves recommended flag & prompt
    const s2Reply = [
      '本地 main 含非本轮提交 4907745，是否连带推送到 origin/main？',
      '```orc-quick-actions',
      JSON.stringify([
        {
          label: '连带推送 main',
          prompt: '经 grepom push 连带推送 main 到 origin/main（含 4907745 与 7f55eda）',
          recommended: true,
        },
        {
          label: '先展示 diff 摘要',
          prompt: '先展示两笔提交的 diff 摘要供复核',
        },
      ]),
      '```',
    ].join('\n');
    const extracted = extractReplyQuickActionsFromText(s2Reply);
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
      '2. 添加 SQLite migration v12',
      '3. 运行全量测试全部通过',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(plainSteps)).toEqual([]);

    // 3. State-adaptive baseline actions
    const failedActions = buildQuickActionsForHandoff({
      workSessionStatus: 'failed',
      outcome: 'failed',
    });
    expect(failedActions.map((a) => a.id)).toEqual(['retry', 'open', 'archive', 'ack', 'cancel']);
    expect(failedActions[0]!.recommended).toBe(true);

    const doneActions = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
    });
    expect(doneActions.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap']);
    expect(doneActions[0]!.recommended).toBe(true);
    const doneWithoutPost = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
      includeDonePostCompletionActions: false,
    });
    expect(doneWithoutPost.map((a) => a.id)).toEqual(['ack', 'archive', 'open']);

    const cancelledActions = buildQuickActionsForHandoff({
      workSessionStatus: 'cancelled',
      outcome: 'awaiting_action',
    });
    expect(cancelledActions.map((a) => a.id)).toEqual(['archive', 'ack', 'open']);
    expect(cancelledActions[0]!.recommended).toBe(true);

    // Non-ended states (paused / blocked / waiting) do NOT show archive chip in Quick Action Bar
    const pausedActions = buildQuickActionsForHandoff({
      workSessionStatus: 'paused',
      outcome: 'awaiting_action',
    });
    expect(pausedActions.map((a) => a.id)).toEqual(['retry', 'open', 'ack', 'cancel']);

    const blockedActions = buildQuickActionsForHandoff({
      workSessionStatus: 'blocked',
      outcome: 'blocked',
    });
    expect(blockedActions.map((a) => a.id)).toEqual(['retry', 'open', 'ack', 'cancel']);

    const waitingActions = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
    });
    expect(waitingActions.map((a) => a.id)).toEqual(['done', 'open', 'ack', 'cancel']);
  });

  it('supports Main-Session zero-LLM $do (including autocomplete, single-session shorthand, busy execution) and prevents natural-language miscreation on pending session references', async () => {
    const dir = await makeTempDir('orc-s30-main-do-');
    const s1Gate = new Deferred<string>();
    const s1FollowUpPrompts: string[] = [];
    const mainTurnCalls: Array<{ input: string; systemPrompt?: string }> = [];
    const busyMainGate = new Deferred<string>();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '本地 main 含非本轮提交，待确认是否连带推送',
            conclusion: '本地 main 含 4907745 与 7f55eda，等待确认是否连带推送。',
            outputs: ['[1] 连带推送 main（推荐）', '[2] 先展示 diff 摘要'],
            nextStep: '请确认选 1 还是 2。',
            quickActions: [
              { label: '连带推送 main', prompt: '选 1：经 grepom push 连带推送 main', recommended: true },
              { label: '先展示 diff 摘要', prompt: '选 2：先展示两笔提交的 diff 摘要供复核' },
            ],
          }),
        };
      }
      if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
        mainTurnCalls.push({ input: req.input });
        return { text: '主会话自动总结：S-1 待确认是否推送，可直接 $do S-1 1 或 Ctrl+N 处理。' };
      }
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        return { text: await busyMainGate.promise };
      }
      if (req.input.includes('准备发布 orc')) {
        return { text: await s1Gate.promise };
      }
      if (req.input.includes('选 1：经 grepom push')) {
        s1FollowUpPrompts.push(req.input);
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
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 25,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('准备发布 orc 主分支变更');

        s1Gate.resolve(
          [
            '## 本地分支核查与推送建议',
            '',
            '本地 main 分支当前含非本轮提交 `4907745`（composer 模型展示）与本轮提交 `7f55eda`（@file 补全收敛），两者均已通过本地构建与测试验证。',
            '由于 `4907745` 属于前序未推送改动，请确认是否一并推送到 `origin/main`：',
            '- [1] (Recommended) 经 grepom push 连带推送 main 到 origin/main（含 4907745 与 7f55eda）',
            '- [2] 先展示两笔提交的 diff 摘要与变更文件清单供复核后再决定是否推送',
          ].join('\n'),
        );
        await app.workSessionRunner.waitForSessions(['S-1']);
        await waitFor(() => mainTurnCalls.length === 1 && !ctrl.isBusy());

        // Auto-summary digest packet carries LLM-distilled structured quickActions & `$do` guidance without calling tools
        expect(mainTurnCalls[0]!.input).toContain('可用快捷处置');
        expect(mainTurnCalls[0]!.input).toContain('[1] 连带推送 main');
        expect(mainTurnCalls[0]!.input).toContain('[2] 先展示 diff 摘要');
        expect(mainTurnCalls[0]!.input).toContain('禁止调用任何工具');

        // Verify token-boundary matching guarantees
        expect(findReferencedSessionCodes('让S-1选1推上去', ['S-1'])).toEqual(['S-1']);
        expect(findReferencedSessionCodes('检查 HTTP-1 和 S-10 状态', ['S-1'])).toEqual([]);

        // Natural language referencing already-summarized pending S-1 stays in Main (no spurious S-2!)
        // AND injects S-1's summary + quickActions into systemPrompt!
        mainTurnCalls.length = 0;
        await ctrl.handleSubmit('$orc 帮我确认一下 S-1 选 1 有没有风险再推送');
        expect(app.workSessions.listWorkSessions('default').map((s) => s.code)).toEqual(['S-1']);
        expect(mainTurnCalls).toHaveLength(1);
        expect(mainTurnCalls[0]!.systemPrompt ?? '').toContain('S-1');
        expect(mainTurnCalls[0]!.systemPrompt ?? '').toContain('可用快捷处置');
        expect(ctrl.getPendingHandoffCount()).toBe(1);

        // Unrelated chat still does NOT duplicate already-summarized S-1
        mainTurnCalls.length = 0;
        await ctrl.handleSubmit('$orc 聊点别的：今天天气如何？');
        expect(mainTurnCalls).toHaveLength(1);
        expect(mainTurnCalls[0]!.systemPrompt ?? '').not.toContain('Pending Background Work Session Reports');

        // `$do ` autocomplete lists S-1's quick actions with autoSubmitOnConfirm
        const ac = new OrcAutocompleteProvider({
          cwd: dir,
          activeMode: 'main',
          promptTemplates: [],
          acpCommands: [],
          domainSlugs: ['default'],
          sessionCodes: ['S-1'],
          pendingQuickDispositions: [
            {
              handoffId: app.handoffs.getLatestForSession('S-1')!.id,
              sessionCode: 'S-1',
              sessionTitle: '准备发布 orc 主分支变更',
              actions: resolveEffectiveQuickActions(app.handoffs.getLatestForSession('S-1')!),
            },
          ],
          taskKeys: [],
          providerIds: ['openai'],
        });
        const doSuggestions = await ac.getSuggestions(['$do '], 0, 4, {
          signal: new AbortController().signal,
        });
        expect(doSuggestions?.items.some((i) => i.value === 'S-1 1')).toBe(true);
        expect(doSuggestions?.items.some((i) => i.value === 'S-1 done')).toBe(true);

        // Zero-LLM `$do 1` (single pending session shorthand) immediately dispatches contextual reply #1!
        mainTurnCalls.length = 0;
        await ctrl.handleSubmit('$do 1');
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(mainTurnCalls).toHaveLength(0); // ZERO Main LLM calls!
        expect(s1FollowUpPrompts).toHaveLength(1);
        expect(s1FollowUpPrompts[0]).toContain('连带推送 main');

        // Now S-1 finished turn 2 -> test `$do S-1 done` while Main Session is BUSY!
        const busyPromise = ctrl.handleSubmit('$orc HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());
        await ctrl.handleSubmit('$do S-1 done 已核对推送记录');
        expect(app.workSessions.getWorkSession('S-1').status).toBe('done');
        expect(app.workSessions.getWorkSession('S-1').verificationSummary).toContain('已核对推送记录');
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
    const sessionSubdir = path.join(dir, 'subproj');
    await fs.mkdir(path.join(dir, '.agents', 'skills', 'way2ship'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.agents', 'skills', 'way2ship', 'SKILL.md'),
      '---\nname: way2ship\ndescription: Ship verified changes\n---\n# way2ship\n',
      'utf8',
    );
    await fs.mkdir(sessionSubdir, { recursive: true });
    await fs.writeFile(path.join(sessionSubdir, 'notes.md'), '# session notes\n', 'utf8');

    const s2Gate = new Deferred<string>();
    const s3Gate = new Deferred<string>();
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
            '```orc-quick-actions',
            JSON.stringify([
              { label: '连带推送 main', prompt: '连带推送 main', recommended: true },
              { label: '先展示 diff 摘要', prompt: '先展示 diff 摘要' },
            ]),
            '```',
          ].join('\n'),
        };
      }
      if (req.input.includes('任务二检查')) {
        return { text: await s2Gate.promise };
      }
      if (req.input.includes('任务三并发')) {
        return { text: await s3Gate.promise };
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

        // Dispatch S-1 (completes immediately) and S-2 (long output with distinct full reply)
        await ctrl.handleSubmit('任务一检查发布状态');
        await app.workSessionRunner.waitForSessions(['S-1']);

        await ctrl.handleSubmit('任务二检查磁盘与配置');
        s2Gate.resolve(
          [
            '## 详细巡检报告',
            ...Array.from({ length: 30 }, (_, idx) => `- 检查项 ${idx + 1}：路径 \`/srv/item-${idx + 1}\` 正常`),
          ].join('\n'),
        );
        await app.workSessionRunner.waitForSessions(['S-2']);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Open Ctrl+N -> Composer is immediately focused at the bottom!
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;
        expect(overlay.getFocusArea()).toBe('composer');
        expect(overlay.getComposerEditor().focused).toBe(true);
        expect(overlay.getSelectedHandoff()?.sessionCode).toBe('S-2');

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

        // 2. Review Focus: background session finishes while typing -> updateData preserves S-2 selection & draft!
        const s3Handle = app.workSessionRunner.dispatchTurn({
          domainSlug: 'default',
          title: '任务三并发完成',
          goal: '任务三并发',
          input: '任务三并发',
          cwd: sessionSubdir,
          style: 'sage',
        });
        s3Gate.resolve('S-3 并发完成，待确认。');
        await s3Handle.promise;
        expect(overlay.getSelectedHandoff()?.sessionCode).toBe('S-2');
        expect(overlay.getComposerEditor().getText()).toBe('先记个草稿');

        // 3. Ctrl+O cycles 3 views (summary -> full -> context -> summary) right inside the modal!
        term.sendInput('\x0f');
        expect(overlay.getViewMode()).not.toBe('summary');
        // Cycle until we hit `context` and verify session metadata + transcript appear
        let sawContext = overlay.getViewMode() === 'context';
        for (let step = 0; step < 3 && !sawContext; step += 1) {
          term.sendInput('\x0f');
          sawContext = overlay.getViewMode() === 'context';
        }
        expect(sawContext).toBe(true);
        const ctxPlain = stripAnsi(overlay.render(118).join('\n'));
        expect(ctxPlain).toContain(`[${t('tui.inbox.tabContext')}]`);
        expect(ctxPlain).toContain(t('tui.app.ctxHeadingOverview').replace(/^###\s*/u, ''));
        expect(ctxPlain).toContain('任务二检查');

        // 4. Switch sessions via Ctrl+Down to S-1 and back to S-2 -> per-session draft preserved!
        const initialCode = overlay.getSelectedHandoff()!.sessionCode;
        term.sendInput('\x1b[1;5B'); // Ctrl+Down
        expect(overlay.getSelectedHandoff()!.sessionCode).not.toBe(initialCode);
        expect(overlay.getComposerEditor().getText()).toBe('');
        term.sendInput('\x1b[1;5A'); // Ctrl+Up
        expect(overlay.getSelectedHandoff()!.sessionCode).toBe(initialCode);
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

        // 6. `$` completion pins session quick actions and runs `$permission auto` inline without closing modal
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

        term.sendInput('$permission auto');
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('run_command');
        term.sendInput('\r');
        await waitFor(() => overlay.getFeedback() !== undefined);
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(overlay.getFeedback()?.level).toBe('ok');

        // 7. `!!echo` runs shell inline, sets 📎shell badge, and attaches output to next reply!
        term.sendInput('!!echo INBOX_SHELL_OK');
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('run_command');
        term.sendInput('\r');
        await waitFor(
          () =>
            overlay.getFeedback()?.level === 'ok' &&
            (overlay.getFeedback()?.message ?? '').includes('INBOX_SHELL_OK'),
        );
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(stripAnsi(overlay.render(118).join('\n'))).toContain('shell');

        // Switch to S-1 (which has contextual quick actions [1] & [2]) and execute `$1`!
        while (overlay.getSelectedHandoff()?.sessionCode !== 'S-1') {
          term.sendInput('\x1b[1;5B');
        }
        const s1Plain = stripAnsi(overlay.render(122).join('\n'));
        expect(s1Plain).toContain('1:连带推送 main');
        expect(s1Plain).toContain('2:先展示 diff 摘要');

        // Send `$1` from composer -> dispatches contextual reply #1 WITH attached !!shell output!
        term.sendInput('$1');
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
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
              sel: overlay.getSelectedHandoff()?.sessionCode,
              focus: overlay.getFocusArea(),
              pending: app.handoffs.listPending('default').map((h) => h.sessionCode),
            }),
        );
        await app.workSessionRunner.waitForSessions(['S-1']);

        // 8. Switch to S-3 (whose cwd is `subproj/`) and verify `@notes` resolves `notes.md` from session cwd
        while (overlay.getSelectedHandoff()?.sessionCode !== 'S-3') {
          term.sendInput('\x1b[1;5B');
        }
        for (const ch of '@not') {
          term.sendInput(ch);
        }
        await waitFor(() => overlay.getComposerEditor().isShowingAutocomplete());
        term.sendInput('\t');
        expect(overlay.getComposerEditor().getText()).toContain('@notes.md');
        term.sendInput('\x03');

        // 9. Empty composer Tab jumps to Action Bar -> `d` selects complete without submitting until Enter
        term.sendInput('\t');
        expect(overlay.getFocusArea()).toBe('actions');
        const targetCodeBeforeDone = overlay.getSelectedHandoff()!.sessionCode;
        term.sendInput('d');
        expect(overlay.getSelectedQuickActions()[overlay.getSelectedActionIndex()]?.kind).toBe('complete');
        expect(app.workSessions.getWorkSession(targetCodeBeforeDone).status).toBe('waiting');
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('complete_session');
        term.sendInput('\r');
        expect(app.workSessions.getWorkSession(targetCodeBeforeDone).status).toBe('done');

        // 10. Non-blocking multi-session: while Main Session is running, `$open` inside Inbox switches straight into the work session without interrupting the running session!
        term.sendInput('\x0e'); // Close overlay momentarily to start busy Main turn
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
        const busyPromise = ctrl.handleSubmit('$orc HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const busyOverlay = ctrl.getInboxOverlay()!;
        const openTargetCode = busyOverlay.getSelectedHandoff()!.sessionCode;
        term.sendInput('$open');
        term.sendInput('\r');
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
        expect(ctrl.getActiveWorkSession()?.code).toBe(openTargetCode);
        term.sendInput('\x18'); // Return cleanly to running Main Session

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

  it('preserves contextual quick actions on done handoffs, extracts inline decision choices without false positives, and recovers persisted done rows', () => {
    // 1. buildQuickActionsForHandoff keeps contextual replies even when session/outcome is done
    const doneWithFollowUps = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
      contextualReplies: [
        {
          id: '1',
          label: '清理已合入分支与空壳',
          kind: 'reply',
          prompt: '批量清理已合入且干净的分支与空壳目录',
          recommended: true,
        },
        {
          id: '2',
          label: '联网 fetch 刷新远端',
          kind: 'reply',
          prompt: '先联网 fetch 刷新所有仓库的远端同步状态',
        },
      ],
    });
    expect(doneWithFollowUps.map((a) => a.id)).toEqual([
      '1',
      '2',
      'ack',
      'archive',
      'open',
      'wrap',
    ]);
    expect(doneWithFollowUps[0]!.recommended).toBe(true);
    expect(doneWithFollowUps.find((a) => a.id === 'ack')?.recommended).toBeUndefined();

    // When contextualReplies exist without explicit recommended flag, ack still must not steal default focus
    const doneUnstarredFollowUps = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
      contextualReplies: [
        { id: '1', label: '清理第 1 组 8 项', kind: 'reply', prompt: '清理第 1 组 8 项' },
        { id: '2', label: '仅删空壳目录', kind: 'reply', prompt: '仅删空壳目录' },
      ],
    });
    expect(doneUnstarredFollowUps.map((a) => a.id)).toEqual([
      '1',
      '2',
      'ack',
      'archive',
      'open',
      'wrap',
    ]);
    expect(doneUnstarredFollowUps.find((a) => a.id === 'ack')?.recommended).toBeUndefined();

    // Done with no contextual replies retains [ack(recommended), archive, open, wrap] baseline
    const donePlain = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
      contextualReplies: [],
    });
    expect(donePlain.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap']);
    expect(donePlain[0]!.recommended).toBe(true);

    // 2. Free-text bracketed choices are NOT regex-guessed without structured blocks
    const s1NextStep = [
      '有两项待你拍板：',
      '- [1] 批量清理「已合入且干净」的分支与空壳目录',
      '- [2] 先联网 fetch 刷新远端同步状态',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(s1NextStep)).toEqual([]);

    // Structured orc-quick-actions block
    const parenInline = extractReplyQuickActionsFromText(
      [
        '待确认：',
        '```orc-quick-actions',
        JSON.stringify([
          { label: '清理第 1 组 8 个可删 worktree', prompt: '清理第 1 组 8 个可删 worktree' },
          { label: '连同清理 5 个已合入本地分支', prompt: '连同清理 5 个已合入本地分支' },
        ]),
        '```',
      ].join('\n'),
    );
    expect(parenInline).toHaveLength(2);
    expect(parenInline[0]!.label).toContain('清理第 1 组');
    expect(parenInline[1]!.label).toContain('连同清理');

    // 3. Review Focus: false-positive guards (declarative steps, decimal versions, parenthetical ahead counts, no-action report)
    expect(
      extractReplyQuickActionsFromText('已完成两项修复：1) 修复了登录超时；2) 补充了单测。'),
    ).toEqual([]);
    expect(
      extractReplyQuickActionsFromText('版本 1.0 和 2.0 都通过了，是否发布？'),
    ).toEqual([]);
    expect(
      extractReplyQuickActionsFromText(
        [
          '- shared-skills 的两个 worktree 改动已由主工作区覆盖，建议主仓提交后再删',
          '- 未合入主分支（5 个，platform-core 体系）：dashboard(ahead 1)、dashboard-god-view(ahead 2)、dashboard-topology-canvas/core(ahead 4) 未合入 master',
        ].join('\n'),
      ),
    ).toEqual([]);
    const s3NoAction =
      '当前无需处置；若要彻底消除公网 22 端口的扫描噪声，可考虑将 SSH 迁移至内网隧道或改用非标端口（需你决定是否推进）。';
    expect(extractReplyQuickActionsFromText(s3NoAction)).toEqual([]);

    // 4. resolveEffectiveQuickActions recovers already-persisted done handoffs from structuredSummary.dispositions without affecting S-3
    const persistedS1Like: SessionHandoffView = {
      id: 'hof_s1_persisted',
      domainId: 'dom_1',
      workSessionId: 'wses_1',
      sessionCode: 'S-1',
      sessionTitle: '梳理 repos 代码仓库分支',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      headline: '已完成 121 个仓库分支盘点',
      summaryMarkdown: `**结论**：扫描 121 个仓库。\n\n**需关注与下一步**：${s1NextStep}`,
      structuredSummary: {
        conclusion: '扫描 121 个仓库。',
        dispositions: [
          {
            target: '批量清理分支',
            tag: '推荐',
            action: '批量清理「已合入且干净」的分支与空壳目录',
          },
          {
            target: '联网 fetch',
            tag: '可选',
            action: '先联网 fetch 刷新远端同步状态',
          },
        ],
      },
      artifacts: [],
      followUpHint: s1NextStep,
      quickActions: [
        { id: 'ack', label: '标已读', kind: 'dismiss', recommended: true },
        { id: 'open', label: '进会话', kind: 'inspect' },
      ],
      summarySource: 'llm',
      deliveryState: 'pending',
      durationMs: 85_000,
      createdAt: '2026-12-24T16:51:32.669Z',
      updatedAt: '2026-12-24T16:51:32.669Z',
    };
    const recoveredS1 = resolveEffectiveQuickActions(persistedS1Like);
    expect(recoveredS1.map((a) => a.id)).toEqual([
      '1',
      '2',
      'ack',
      'archive',
      'open',
      'wrap',
    ]);
    expect(recoveredS1.find((a) => a.id === 'ack')?.recommended).toBeUndefined();

    const persistedS3Like: SessionHandoffView = {
      ...persistedS1Like,
      structuredSummary: undefined,
      id: 'hof_s3_persisted',
      sessionCode: 'S-3',
      sessionTitle: '看下 edge-host 被爆破情况',
      summaryMarkdown: `**结论**：零异常登录。\n\n**需关注与下一步**：${s3NoAction}`,
      followUpHint: s3NoAction,
    };
    const resolvedS3 = resolveEffectiveQuickActions(persistedS3Like);
    expect(resolvedS3.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap']);
    expect(resolvedS3[0]!.recommended).toBe(true);

    // Legacy persisted failed handoff without `archive` also gets upgraded transparently while preserving replies
    const persistedFailed: SessionHandoffView = {
      ...persistedS3Like,
      id: 'hof_failed_persisted',
      sessionCode: 'S-4',
      workSessionStatus: 'failed',
      currentSessionStatus: 'failed',
      outcome: 'failed',
      quickActions: [
        { id: '1', label: '切换镜像重试', kind: 'reply', prompt: '切换镜像重试' },
        { id: 'retry', label: '重试续跑', kind: 'resume' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    };
    expect(resolveEffectiveQuickActions(persistedFailed).map((a) => a.id)).toEqual([
      '1',
      'retry',
      'open',
      'archive',
      'ack',
      'cancel',
    ]);

    // Persisted handoff whose session was later cancelled upgrades to [archive(recommended), ack, open]
    const persistedCancelled: SessionHandoffView = {
      ...persistedS3Like,
      id: 'hof_cancelled_persisted',
      sessionCode: 'S-5',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'cancelled',
      outcome: 'awaiting_action',
      quickActions: [
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    };
    const resolvedCancelled = resolveEffectiveQuickActions(persistedCancelled);
    expect(resolvedCancelled.map((a) => a.id)).toEqual(['archive', 'ack', 'open']);
    expect(resolvedCancelled[0]!.recommended).toBe(true);
  });

  it('keeps LLM-distilled and nextStep-fallback quick actions on done sessions and reopens done sessions when triggered from Session Inbox or $do', async () => {
    const dir = await makeTempDir('orc-s30-completed-quick-actions-');
    const summarizerPrompts: string[] = [];
    const followUpCalls: Array<{ input: string; sessionId: string }> = [];
    const mainSummaryCalls: string[] = [];
    let appRef: ReturnType<typeof createOrcApp> | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        summarizerPrompts.push(req.systemPrompt);
        if (req.input.includes('梳理 repos 代码仓库分支')) {
          return {
            text: JSON.stringify({
              headline: '已完成 121 个仓库分支盘点：5 个异常仓与 3 个空壳目录待处理',
              conclusion: '扫描 121 个仓库，116 个干净，5 个异常仓。',
              outputs: ['app-media: 5 个已合入分支可清理', '3 个空壳 worktree 目录可清理'],
              nextStep:
                '有两项待你拍板：1) 是否现在就批量清理已合入分支与空壳目录；2) 是否先联网 fetch 刷新远端同步状态。',
              quickActions: [
                {
                  label: '批量清理已合入分支',
                  prompt: '批量清理所有已合入且干净的分支与空壳 worktree 目录',
                  recommended: true,
                },
                {
                  label: '联网 fetch 刷新远端',
                  prompt: '先对 repos 仓库执行联网 fetch 刷新远端同步状态',
                },
              ],
            }),
          };
        }
        if (req.input.includes('看下哪些 worktree 已经合入可删除了')) {
          // Simulate LLM returning empty quickActions while placing inline choices in nextStep
          return {
            text: JSON.stringify({
              headline: '盘点 17 个 worktree：8 项可删，9 项需保留或待确认',
              conclusion: '共盘点 17 项，8 项可直接删除。',
              outputs: ['5 个 app-media 已合入 worktree', '3 个残留空壳目录'],
              dispositions: [
                {
                  target: '清理 8 项 worktree',
                  tag: '推荐',
                  action: '先清理第 1 组 8 项 worktree 与空壳目录',
                },
                {
                  target: '连同清理 5 个分支',
                  tag: '可选',
                  action: '连同清理对应的 5 个已合入本地分支',
                },
              ],
              nextStep: '待你拍板是否清理。',
              quickActions: [],
            }),
          };
        }
        return {
          text: JSON.stringify({
            headline: '后续动作已执行完毕',
            conclusion: '已完成后续清理/拉取操作。',
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }

      if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
        mainSummaryCalls.push(req.input);
        return { text: '主会话自动总结完毕。' };
      }

      if (req.input.includes('梳理 repos 代码仓库分支')) {
        // Simulate background agent calling `session_complete` before returning its audit reply
        appRef!.workSessions.completeWorkSession('S-1', {
          verificationSummary: '扫描 121 个 Git 仓库完成',
          reason: 'Completed read-only branch audit',
          actor: 'agent',
        });
        return {
          text: [
            '## 仓库分支盘点结果',
            '共扫描 121 个仓库，其中 116 个干净，5 个本地异常仓，3 个空壳 worktree 目录。'.repeat(6),
            '',
            '如需我现在批量清理其中「已合入且干净」的分支与空壳目录，或先联网 fetch 刷新远端同步状态，请直接点名范围。',
          ].join('\n'),
        };
      }

      if (req.input.includes('看下哪些 worktree 已经合入可删除了')) {
        appRef!.workSessions.completeWorkSession('S-2', {
          verificationSummary: '扫描 17 个 worktree 完成',
          reason: 'Completed read-only worktree audit',
          actor: 'agent',
        });
        return {
          text: [
            '## Worktree 盘点结果',
            '共盘点 17 项，8 项可直接删除（5 个 app-media 已合入 + 3 个残留空壳），9 项暂不可删。'.repeat(6),
            '',
            '**建议动作**：确认后可先清理第 1 组的 8 项；如需连同清理对应的 5 个已合入本地分支，请一并告知。',
          ].join('\n'),
        };
      }

      followUpCalls.push({ input: req.input, sessionId: req.sessionId });
      return { text: `已按指令执行后续操作：${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    appRef = app;
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 25,
      });
      try {
        void ctrl.run();

        // 1. Dispatch S-1 (completes itself as `done`, LLM returns structured quickActions)
        await ctrl.handleSubmit('梳理 repos 代码仓库分支');
        await app.workSessionRunner.waitForSessions(['S-1']);
        await waitFor(() => mainSummaryCalls.length === 1 && !ctrl.isBusy());

        expect(summarizerPrompts[0]).toContain('done');
        const s1Session = app.workSessions.getWorkSession('S-1');
        expect(s1Session.status).toBe('done');
        const s1Handoff = app.handoffs.getLatestForSession('S-1')!;
        expect(s1Handoff.outcome).toBe('done');
        expect((s1Handoff.quickActions ?? []).map((a) => a.id)).toEqual([
          '1',
          '2',
          'ack',
          'archive',
          'open',
          'wrap',
        ]);
        expect(mainSummaryCalls[0]).toContain('[1] 批量清理已合入分支');
        expect(mainSummaryCalls[0]).toContain('[2] 联网 fetch 刷新远端');

        // Open Ctrl+N Session Inbox -> quick action bar pre-selects recommended option 1 & Shift+Tab focuses it
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;
        const inboxPlain = stripAnsi(overlay.render(124).join('\n'));
        expect(inboxPlain).toContain('1:批量清理已合入分支');
        expect(inboxPlain).toContain('2:联网 fetch 刷新');
        expect(overlay.getSelectedReplyIds()).toEqual(['1']);
        term.sendInput('\x1b[Z'); // Shift+Tab -> Action Bar focus
        expect(overlay.getFocusArea()).toBe('actions');
        expect(overlay.getSelectedActionIndex()).toBe(0);

        // Press Enter on Action Bar -> arms confirm, second Enter submits pre-selected recommended option 1, automatically reopening done S-1 (`done -> active`)!
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
        term.sendInput('\r');
        await waitFor(() => followUpCalls.length === 1);
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(followUpCalls[0]!.sessionId).toBe(s1Session.transcriptSessionId);
        expect(followUpCalls[0]!.input).toContain('批量清理');
        const s1Transitions = app.store.listWorkSessionTransitions(s1Session.id);
        expect(
          s1Transitions.some((tr) => tr.fromStatus === 'done' && tr.toStatus === 'active'),
        ).toBe(true);

        // Close overlay and dismiss S-1's second handoff so we test S-2 via `$do`
        if (ctrl.isInboxOverlayOpen()) term.sendInput('\x1b');
        app.handoffs.dismissForSession(s1Session.id);

        // 2. Dispatch S-2 (completes itself as `done`, LLM returns quickActions: [] with inline nextStep choices)
        await ctrl.handleSubmit('看下哪些 worktree 已经合入可删除了');
        await app.workSessionRunner.waitForSessions(['S-2']);
        const s2Session = app.workSessions.getWorkSession('S-2');
        expect(s2Session.status).toBe('done');
        const s2Handoff = app.handoffs.getLatestForSession('S-2')!;
        expect(s2Handoff.outcome).toBe('done');
        expect((s2Handoff.quickActions ?? []).map((a) => a.id)).toEqual([
          '1',
          '2',
          'ack',
          'archive',
          'open',
          'wrap',
        ]);

        // Trigger `$do S-2 2` with ZERO Main LLM calls -> reopens done S-2 and runs option 2
        const summaryCallsBeforeDo = mainSummaryCalls.length;
        await ctrl.handleSubmit('$do S-2 2');
        await waitFor(() => followUpCalls.length === 2);
        await app.workSessionRunner.waitForSessions(['S-2']);
        expect(mainSummaryCalls.length).toBe(summaryCallsBeforeDo);
        expect(followUpCalls[1]!.sessionId).toBe(s2Session.transcriptSessionId);
        expect(followUpCalls[1]!.input).toContain('连同清理对应的 5 个已合入本地分支');
        const s2Transitions = app.store.listWorkSessionTransitions(s2Session.id);
        expect(
          s2Transitions.some((tr) => tr.fromStatus === 'done' && tr.toStatus === 'active'),
        ).toBe(true);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('provides archive quick disposition on done and ended work sessions across Inbox Action Bar (a / Enter), $ autocomplete, and Main Session $do', async () => {
    const dir = await makeTempDir('orc-s30-archive-quick-action-');
    const busyGate = new Deferred<string>();
    const mainTurnCalls: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        return { text: await busyGate.promise };
      }
      mainTurnCalls.push(req.input);
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('default');

      // S-1: done session
      const s1 = app.workSessions.createWorkSession({
        title: '巡检数据库备份',
        goal: 'Check DB backup',
        style: 'sage',
      });
      app.workSessions.completeWorkSession(s1.id, {
        verificationSummary: '备份校验通过',
        actor: 'agent',
      });
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: s1.id,
        workSessionStatus: 'done',
        outcome: 'done',
        headline: '数据库备份校验通过',
        summaryMarkdown: '**结论**：所有数据库备份均正常。',
        quickActions: buildQuickActionsForHandoff({
          workSessionStatus: 'done',
          outcome: 'done',
        }),
        summarySource: 'heuristic',
      });

      // S-2: failed session
      const s2 = app.workSessions.createWorkSession({
        title: '构建远端镜像',
        goal: 'Build remote image',
        style: 'sage',
      });
      app.workSessions.transitionWorkSession(s2.id, 'failed', { reason: 'Registry timeout', actor: 'system' });
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: s2.id,
        workSessionStatus: 'failed',
        outcome: 'failed',
        headline: '构建远端镜像失败',
        summaryMarkdown: '**结论**：Registry 超时。',
        quickActions: buildQuickActionsForHandoff({
          workSessionStatus: 'failed',
          outcome: 'failed',
        }),
        summarySource: 'heuristic',
      });

      // S-3: waiting (in-progress / non-ended) session -> should NOT have `archive` chip
      const s3 = app.workSessions.createWorkSession({
        title: '重构路由中间件',
        goal: 'Refactor router middleware',
        style: 'sage',
      });
      app.workSessions.transitionWorkSession(s3.id, 'waiting', { actor: 'main_guard' });
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: s3.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '本轮修改待验收',
        summaryMarkdown: '**结论**：已完成初版改动，待确认。',
        quickActions: buildQuickActionsForHandoff({
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
        }),
        summarySource: 'heuristic',
      });

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();

        // Open Ctrl+N Session Inbox
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const inbox = ctrl.getInboxOverlay()!;

        // Navigate to S-3 (waiting): confirm `a:归档` chip is NOT rendered and pressing `a` in Action Bar does not archive it
        while (inbox.getSelectedHandoff()?.sessionCode !== s3.code) {
          term.sendInput('\x1b[1;5B');
        }
        const s3Plain = stripAnsi(inbox.render(120).join('\n'));
        expect(s3Plain).not.toContain('a:归档');
        term.sendInput('\x1b[Z'); // Shift+Tab -> Action Bar
        expect(inbox.getFocusArea()).toBe('actions');
        term.sendInput('a');
        expect(app.store.getWorkSessionById(s3.id)?.archivedAt).toBeUndefined();
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        term.sendInput('i'); // Back to composer

        // Navigate to S-1 (done): confirm `a:归档` chip is visible and layout is width-safe at 72/120 cols
        while (inbox.getSelectedHandoff()?.sessionCode !== s1.code) {
          term.sendInput('\x1b[1;5B');
        }
        for (const width of [72, 120]) {
          const lines = inbox.render(width);
          for (const line of lines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          }
          expect(stripAnsi(lines.join('\n'))).toContain('a:归档');
        }

        // Typing `$` pins `archive` quick disposition at the top of autocomplete for done S-1
        term.sendInput('$');
        await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
        const acPlain = stripAnsi(inbox.render(120).join('\n'));
        expect(acPlain).toContain('archive');
        expect(acPlain).toContain('归档');
        term.sendInput('\x1b');
        term.sendInput('\x03');

        // Shift+Tab -> Action Bar -> press `a` selects archive without arming confirm until Enter; press `y` to archive S-1, keep Inbox open & show ok feedback!
        term.sendInput('\x1b[Z');
        expect(inbox.getFocusArea()).toBe('actions');
        const actionsPlain = stripAnsi(inbox.render(120).join('\n'));
        expect(actionsPlain).toContain('Tab/Shift+Tab');
        expect(actionsPlain).not.toContain('m/a/v');
        term.sendInput('a');
        expect(inbox.getFocusedQuickAction()?.kind).toBe('archive');
        expect(inbox.getPendingArchiveConfirm()).toBeUndefined();
        term.sendInput('\r');
        expect(inbox.getPendingArchiveConfirm()?.sessionCode).toBe(s1.code);
        expect(app.store.getWorkSessionById(s1.id)?.archivedAt).toBeUndefined();
        term.sendInput('y');
        expect(app.store.getWorkSessionById(s1.id)?.archivedAt).toBeDefined();
        expect(app.workSessions.getWorkSession(s1.id).status).toBe('done');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(inbox.getFeedback()?.level).toBe('ok');
        expect(inbox.getFeedback()?.message).toContain(s1.code);

        // Close Inbox (first Esc clears default selection on next handoff in actions focus; second Esc closes) and verify Main Session `$do S-2 a` opens confirm dialog and archives failed S-2 with ZERO Main LLM calls even while busy!
        term.sendInput('\x1b');
        term.sendInput('\x1b');
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
        const callsBefore = mainTurnCalls.length;
        const busyPromise = ctrl.handleSubmit('$orc HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());
        await ctrl.handleSubmit(`$do ${s2.code} a 暂时搁置`);
        expect(ctrl.isArchiveConfirmOpen()).toBe(true);
        expect(app.store.getWorkSessionById(s2.id)?.archivedAt).toBeUndefined();
        term.sendInput('y');
        expect(mainTurnCalls.length).toBe(callsBefore);
        expect(app.store.getWorkSessionById(s2.id)?.archivedAt).toBeDefined();
        expect(app.workSessions.getWorkSession(s2.id).status).toBe('failed');
        expect(app.handoffs.listPending('default').map((h) => h.sessionCode)).toEqual([s3.code]);

        busyGate.resolve('main done');
        await busyPromise;
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});

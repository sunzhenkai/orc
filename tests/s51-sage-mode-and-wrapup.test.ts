import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { formatOutcomeLabel } from '../src/app/task-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { formatTaskPresetBadge } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function addTestProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 124, rows = 36) {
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

  sendInput(data: string): void {
    this.onInput?.(data);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 51: Sage mode, SQLite v10 migration, context aggregation, review & wrap-up tools', () => {
  it('migrates legacy SQLite v9 database safely to v10 with backup, sage sessions & task_wrapups cascade', async () => {
    const dir = await makeTempDir('orc-s51-v9-');
    const dbPath = path.join(dir, 'orc.db');

    // Seed a database and roll back v10 artifacts to simulate a real v9 database
    const seed = new SqliteStore({ dbPath });
    const domain = seed.getDomainBySlug('personal')!;
    const chatSes = seed.createSession({ domainId: domain.id, kind: 'chat', title: 'Legacy Chat', cwd: dir });
    const orchSes = seed.createSession({ domainId: domain.id, kind: 'orchestrator', title: 'Legacy Orch', cwd: dir });
    const legacyTask = seed.createTask({
      domainId: domain.id,
      domainSlug: domain.slug,
      title: 'Legacy Task',
      problem: 'Existing v9 task without workflow field',
      cwd: dir,
    });
    seed.db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS task_wrapups;
      CREATE TABLE sessions_v9 (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'orchestrator', 'task_orchestrator', 'subtask')),
        task_id TEXT,
        subtask_id TEXT,
        title TEXT NOT NULL,
        binding_json TEXT,
        acp_session_id TEXT,
        cwd TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO sessions_v9 SELECT * FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v9 RENAME TO sessions;
      DELETE FROM schema_migrations WHERE version >= 10;
      PRAGMA foreign_keys = ON;
    `);
    seed.close();

    // Open with v10 -> creates backup, preserves existing rows, enables 'sage' sessions and task_wrapups
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const backupStat = await fs.stat(`${dbPath}.bak-v9-to-v${LATEST_MIGRATION_VERSION}`);
      expect(backupStat.size).toBeGreaterThan(0);

      expect(app.store.getSession(chatSes.id)?.kind).toBe('chat');
      expect(app.store.getSession(orchSes.id)?.kind).toBe('orchestrator');

      const reloadedLegacy = app.store.getTaskById(legacyTask.id)!;
      expect(reloadedLegacy.title).toBe('Legacy Task');
      expect(reloadedLegacy.policy.workflow).toBeUndefined();

      const sageSes = app.chat.createSageSession({ domainSlug: 'personal', cwd: dir, taskId: legacyTask.id });
      expect(sageSes.kind).toBe('sage');
      expect(app.chat.listSageSessions('personal').some((s) => s.id === sageSes.id)).toBe(true);

      const wrapup = app.store.upsertTaskWrapup({
        taskId: legacyTask.id,
        domainId: domain.id,
        deliverySummary: 'Merged to main and verified.',
        knowledgeAdded: ['SQLite v10 adds task_wrapups'],
        followUps: [{ title: 'Add CLI wrapup listing', category: 'followup', priority: 'low' }],
      });
      expect(wrapup.taskCode).toBe(legacyTask.code);
      expect(wrapup.followUps).toHaveLength(1);

      // Deleting the task unlinks sage session without deleting it, and cascades task_wrapups
      app.store.deleteTask(legacyTask.id);
      const survivingSage = app.store.getSession(sageSes.id);
      expect(survivingSage).toBeDefined();
      expect(survivingSage?.taskId).toBeUndefined();
      expect(app.store.getTaskWrapup(legacyTask.id)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('builds comprehensive Sage context brief (workspace anchors, Council readiness, review prefs & prior wrap-up memory) and separates Orchestrator pure orchestration prompt', async () => {
    const dir = await makeTempDir('orc-s51-ctx-');
    await fs.writeFile(path.join(dir, 'README.md'), '# Demo Repo\n', 'utf8');
    await fs.writeFile(path.join(dir, 'AGENTS.md'), '# Agent Rules\n', 'utf8');
    await fs.mkdir(path.join(dir, 'docs', 'adr'), { recursive: true });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      addTestProvider(app);
      app.review.updatePreferences({ defaultEngine: 'acp', saveByDefault: true });
      app.roles.setCouncilSeat(
        'architect',
        { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
        { focus: 'architecture' },
      );

      const domain = app.domains.resolve('personal');
      const priorTask = app.planner.createTask({
        domainSlug: domain.slug,
        title: 'Prior auth migration',
        problem: 'Migrate session tokens',
        cwd: dir,
      });
      app.store.upsertTaskWrapup({
        taskId: priorTask.id,
        domainId: domain.id,
        deliverySummary: 'Shipped token migration.',
        knowledgeAdded: ['Session TTL defaults to 7d in auth config'],
        knowledgeCorrected: ['Old doc claimed tokens lived in Redis; actual store is SQLite'],
        lessonsLearned: ['Always test upgrade from previous schema version'],
        followUps: [
          {
            id: 'F-1',
            title: 'Backfill audit log retention test',
            category: 'gap',
            priority: 'high',
            status: 'open',
          },
        ],
      });

      const sageBundle = app.plugins.resolve({
        mode: 'sage',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_sage_1',
        cwd: dir,
        permissionMode: 'ask',
      });
      const orchBundle = app.plugins.resolve({
        mode: 'orchestrator',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_orch_1',
        cwd: dir,
        permissionMode: 'ask',
      });

      // Sage prompt aggregates all context & 5-stage loop
      expect(sageBundle.systemPrompt).toContain('Sage Mode (智者模式');
      expect(sageBundle.systemPrompt).toContain('`README.md`');
      expect(sageBundle.systemPrompt).toContain('`AGENTS.md`');
      expect(sageBundle.systemPrompt).toContain('`docs/adr/`');
      expect(sageBundle.systemPrompt).toContain('architect');
      expect(sageBundle.systemPrompt).toContain('engine=`acp`, save=on');
      expect(sageBundle.systemPrompt).toContain('Old doc claimed tokens lived in Redis');
      expect(sageBundle.systemPrompt).toContain('Session TTL defaults to 7d');
      expect(sageBundle.systemPrompt).toContain('Backfill audit log retention test');

      // Orchestrator prompt is pure orchestration without 智者 / Sage Mode copy
      expect(orchBundle.systemPrompt).toContain('Orchestrator Mode (编排模式');
      expect(orchBundle.systemPrompt).not.toContain('智者');
      expect(orchBundle.systemPrompt).not.toContain('Sage Context Snapshot');

      // Shared new tools exposed in both sage and orchestrator modes
      for (const toolName of [
        'orch_get_review_prefs',
        'orch_run_review',
        'orch_record_wrapup',
        'orch_list_wrapups',
        'orc_update_config',
        'todo_set_tree',
      ]) {
        expect(sageBundle.tools.some((t) => t.name === toolName)).toBe(true);
        expect(orchBundle.tools.some((t) => t.name === toolName)).toBe(true);
      }

      // orc_update_config accepts workMode='sage'
      const updateCfgTool = sageBundle.tools.find((t) => t.name === 'orc_update_config')!;
      const cfgRes = await updateCfgTool.execute(
        { preferences: { workMode: 'sage' } },
        { runId: 'r_cfg', sessionId: 'ses_sage_1', signal: new AbortController().signal },
      );
      expect(cfgRes.isError).toBe(false);
      expect(app.getUiPreferences().workMode).toBe('sage');
    } finally {
      await app.close();
    }
  });

  it('exposes orch_get_review_prefs and orch_run_review honoring user preferences and handling clean/ambiguous scopes safely', async () => {
    const repoDir = await makeTempDir('orc-s51-rev-');
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
    git(repoDir, ['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const answer = 41;\n', 'utf8');
    git(repoDir, ['add', 'app.ts']);
    git(repoDir, ['commit', '-m', 'init']);

    const bridge = new FakeBridge(async () => ({
      text: JSON.stringify({
        findings: [
          {
            path: 'app.ts',
            start_line: 1,
            end_line: 1,
            priority: 'P1',
            category: 'correctness',
            title: 'Check edge value',
            content: 'Answer changed from 41 to 42; verify callers.',
            evidence: { level: 'traced', detail: 'Observed in diff line 1.' },
          },
        ],
        summary: '1 P1 finding spotted.',
      }),
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: repoDir, bridge });
    try {
      addTestProvider(app);
      app.review.updatePreferences({ defaultEngine: 'builtin', saveByDefault: false });
      const domain = app.domains.resolve('personal');
      const bundle = app.plugins.resolve({
        mode: 'sage',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_rev',
        cwd: repoDir,
        permissionMode: 'readonly',
      });

      const prefsTool = bundle.tools.find((t) => t.name === 'orch_get_review_prefs')!;
      const runTool = bundle.tools.find((t) => t.name === 'orch_run_review')!;
      const execCtx = { runId: 'r_rev', sessionId: 'ses_rev', signal: new AbortController().signal };

      // Clean repo -> nothing_to_review (structured, non-throwing)
      const emptyRes = await runTool.execute({}, execCtx);
      expect(emptyRes.isError).toBe(false);
      const emptyParsed = JSON.parse(emptyRes.content);
      expect(emptyParsed.ok).toBe(false);
      expect(emptyParsed.reason).toBe('nothing_to_review');

      // Dirty change -> inspect + run builtin review cleanly
      await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const answer = 42;\n', 'utf8');
      const prefsRes = await prefsTool.execute({}, execCtx);
      const prefsParsed = JSON.parse(prefsRes.content);
      expect(prefsParsed.ok).toBe(true);
      expect(prefsParsed.preferences.defaultEngine).toBe('builtin');
      expect(prefsParsed.git.dirtyCount).toBe(1);
      expect(prefsParsed.git.recommendation).toBe('uncommitted');

      const reviewRes = await runTool.execute({ contextNote: 'Verify answer bump' }, execCtx);
      expect(reviewRes.isError).toBe(false);
      const reviewParsed = JSON.parse(reviewRes.content);
      expect(reviewParsed.ok).toBe(true);
      expect(reviewParsed.engine).toBe('builtin');
      expect(reviewParsed.counts.P1).toBe(1);
      expect(reviewParsed.findings).toHaveLength(1);
      expect(reviewParsed.findings[0].path).toBe('app.ts');

      // Ambiguous scope (feature branch ahead of main + dirty working tree) -> structured scope_ambiguous
      git(repoDir, ['checkout', '-b', 'feat/ambiguous']);
      git(repoDir, ['add', 'app.ts']);
      git(repoDir, ['commit', '-m', 'bump answer']);
      await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const answer = 43;\n', 'utf8');

      const ambigRes = await runTool.execute({}, execCtx);
      expect(ambigRes.isError).toBe(false);
      const ambigParsed = JSON.parse(ambigRes.content);
      expect(ambigParsed.ok).toBe(false);
      expect(ambigParsed.reason).toBe('scope_ambiguous');
      expect(ambigParsed.dirtyCount).toBe(1);
      expect(ambigParsed.aheadOfDefault).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('persists idempotent wrap-ups, clamps malformed entries, resolves prior domain follow-ups, and surfaces wrap-up in task overview', async () => {
    const dir = await makeTempDir('orc-s51-wrapup-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const domain = app.domains.resolve('personal');
      const task1 = app.planner.createTask({
        domainSlug: domain.slug,
        title: 'Task 1',
        problem: 'First task',
        cwd: dir,
      });
      const task2 = app.planner.createTask({
        domainSlug: domain.slug,
        title: 'Task 2',
        problem: 'Second task closing prior gap',
        cwd: dir,
      });

      const bundle = app.plugins.resolve({
        mode: 'sage',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_w',
        taskId: task1.id,
        taskCode: task1.code,
        cwd: dir,
        permissionMode: 'ask',
      });
      const recordTool = bundle.tools.find((t) => t.name === 'orch_record_wrapup')!;
      const listTool = bundle.tools.find((t) => t.name === 'orch_list_wrapups')!;
      const overviewTool = bundle.tools.find((t) => t.name === 'orch_get_task_overview')!;
      const execCtx = { runId: 'r_w', sessionId: 'ses_w', signal: new AbortController().signal };

      // Upsert twice on task1 -> idempotent single row, invalid category/status normalized safely
      await recordTool.execute(
        {
          deliverySummary: 'Initial summary',
          knowledgeAdded: ['Fact A', 'Fact A', '  '],
          followUps: [
            { id: 'F-1', title: 'Missing edge test', category: 'bogus_cat', status: 'bogus_status' },
          ],
        },
        execCtx,
      );
      const secondRes = await recordTool.execute(
        {
          deliverySummary: 'Final merged & pushed',
          knowledgeCorrected: ['Old cache assumption was false'],
          lessonsLearned: ['Verify migration backup filename'],
          followUps: [
            { id: 'F-1', title: 'Missing edge test', category: 'gap', priority: 'high', status: 'open' },
          ],
          externalSyncNotes: ['Updated README.md'],
        },
        execCtx,
      );
      const secondParsed = JSON.parse(secondRes.content);
      expect(secondParsed.ok).toBe(true);
      expect(secondParsed.wrapup.deliverySummary).toBe('Final merged & pushed');
      expect(secondParsed.wrapup.knowledgeAdded).toEqual(['Fact A']); // preserved from prior upsert

      // Overview includes wrapup
      const ovRes = await overviewTool.execute({ taskRef: task1.code }, execCtx);
      const ovParsed = JSON.parse(ovRes.content);
      expect(ovParsed.wrapup.deliverySummary).toBe('Final merged & pushed');
      expect(ovParsed.wrapup.followUps[0].id).toBe('F-1');

      // List open follow-ups sees task1
      const openBefore = JSON.parse((await listTool.execute({ onlyOpenFollowUps: true }, execCtx)).content);
      expect(openBefore.openFollowUpCount).toBe(1);
      expect(openBefore.wrapups).toHaveLength(1);

      // Task 2 resolves Task 1's F-1
      const resolveRes = await recordTool.execute(
        {
          taskRef: task2.code,
          deliverySummary: 'Closed missing edge test',
          resolveFromTaskRef: task1.code,
          resolveFollowUpIds: ['F-1'],
        },
        execCtx,
      );
      const resolveParsed = JSON.parse(resolveRes.content);
      expect(resolveParsed.resolvedPrior.taskCode).toBe(task1.code);
      expect(resolveParsed.resolvedPrior.followUps[0].status).toBe('resolved');
      expect(resolveParsed.resolvedPrior.followUps[0].linkedTaskCode).toBe(task2.code);

      const openAfter = JSON.parse((await listTool.execute({ onlyOpenFollowUps: true }, execCtx)).content);
      expect(openAfter.openFollowUpCount).toBe(0);
      expect(openAfter.wrapups).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('drives TUI Sage mode end-to-end: $switch 智者, exploring-first background dispatch, $task show wrapup, Ctrl+X return to Sage & restart persistence', async () => {
    const dir = await makeTempDir('orc-s51-tui-');
    const dbPath = path.join(dir, 'orc.db');
    let capturedSystemPrompt = '';

    const bridge = new FakeBridge(async (req) => {
      capturedSystemPrompt = req.systemPrompt ?? '';
      return {
        text: [
          '已只读摸底代码与文档。',
          '- [1] (推荐) 按最小方案实施',
          '- [2] 先补充更多边界条件',
        ].join('\n'),
      };
    });

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      addTestProvider(app1);
      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app1, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // Switch via Chinese alias `$switch 智者`
      await ctrl.handleSubmit('$switch 智者');
      expect(ctrl.getConversationMode()).toBe('sage');
      expect(app1.getUiPreferences().workMode).toBe('sage');
      const deckRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(deckRender).toContain('personal · Sage');
      const wideDeckRender = stripAnsi(ctrl.tui.render(140).join('\n'));
      expect(wideDeckRender).toContain('SAGE');

      // Submit an explicit Sage background task -> workflow='sage' & exploring first (plain prompts run directly in Sage session without regex hijacking)
      await ctrl.handleSubmit('$task bg --workflow sage 重构支付重试模块 :: 重构支付重试模块并补齐单测');
      const tasks = app1.planner.listTasks('personal');
      expect(tasks).toHaveLength(1);
      const sageTask = tasks[0]!;
      expect(sageTask.policy.workflow).toBe('sage');
      expect(sageTask.policy.requireExplore).toBe(true);

      await app1.backgroundTasks.waitForTasks([sageTask.id]);
      const afterTurn = app1.store.getTaskById(sageTask.id)!;
      // Stays in exploring (awaiting intent alignment), NEVER auto-completed or jumped straight to running
      expect(afterTurn.status).toBe('exploring');
      expect(capturedSystemPrompt).toContain('Sage Mode (智者模式');
      expect(capturedSystemPrompt).toContain('Sage Workflow Phase: Intent & Context Reconnaissance');
      expect(formatTaskPresetBadge(afterTurn.policy, afterTurn.status)).toMatch(/sage·align|智者·待对齐/u);
      expect(formatOutcomeLabel('awaiting_action', afterTurn.status, afterTurn.policy)).toMatch(
        /Align Intent|意图待对齐/u,
      );

      // Persist wrap-up and verify `$task show` renders it
      app1.store.upsertTaskWrapup({
        taskId: sageTask.id,
        domainId: sageTask.domainId,
        deliverySummary: 'Pending final push',
        knowledgeAdded: ['Retry uses exponential backoff'],
        followUps: [{ title: 'Add jitter metric', category: 'gap', status: 'open' }],
      });
      await ctrl.handleSubmit(`$task show ${sageTask.code}`);
      const showRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(showRender).toContain('Workflow: sage');
      expect(showRender).toContain('Wrap-up: +1 knowledge');
      expect(showRender).toContain('Add jitter metric');

      // Enter the Sage task and return via Ctrl+X -> returns to Sage main deck (not Orchestrator)
      await ctrl.handleSubmit(`$task use ${sageTask.code}`);
      expect(ctrl.getActiveTask()?.id).toBe(sageTask.id);
      expect(ctrl.getConversationMode()).toBe('sage');
      term.sendInput('\x18'); // Ctrl+X
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(ctrl.getConversationMode()).toBe('sage');
      ctrl.stop();
    } finally {
      await app1.close();
    }

    // Restarting orc remembers Sage mode
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const term2 = new MemoryTerminal(124, 36);
      const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
      expect(ctrl2.getConversationMode()).toBe('sage');
      expect(ctrl2.feed.getHideToolLogs()).toBe(true);
      ctrl2.stop();
    } finally {
      await app2.close();
    }
  });

  it('hides command/tool logs in Sage and Orchestrator main sessions by default while showing them inside task sessions, chat mode, council seats, and Ctrl+O expand toggle', async () => {
    // 1. Direct MessageFeedComponent behavior
    const feed = new MessageFeedComponent();
    const ast = feed.startAssistantMessage('acp:antigravity@gemini-4-neon');
    ast.thinking = 'Layout constraints force horizontal scrolling when expanding the sidebar';
    ast.tools.push(
      {
        id: 'tc_1',
        name: 'run_command',
        title: 'ls -la ~/code/repos/codeup/',
        status: 'ok',
        durationMs: 12,
        startedAt: Date.now() - 20,
      },
      {
        id: 'tc_2',
        name: 'read_file',
        title: 'File repos/codeup/hela/AGENTS.md',
        status: 'error',
        output: 'ENOENT: file not found',
        durationMs: 5,
        startedAt: Date.now() - 10,
      },
      {
        id: 'seat:architect',
        name: 'seat[architect]',
        title: 'native:openai@gpt-4o (architecture)',
        status: 'ok',
        durationMs: 420,
        startedAt: Date.now() - 420,
      },
    );
    ast.transitionNotes = [
      { afterToolCount: 1, message: '工具被门禁拦截（write_file），已自动只读续跑' },
    ];
    ast.text = '已完成分析，请确认方案。';
    ast.status = 'done';

    // Default (task / chat feed): shows tool logs
    const defaultOut = stripAnsi(feed.render(120).join('\n'));
    expect(defaultOut).toContain('run_command');
    expect(defaultOut).toContain('read_file');
    expect(defaultOut).toContain('ENOENT: file not found');

    // Main-session compact mode (hideToolLogs=true, expandDetails=false): hides normal tool logs, keeps thinking/notes/seats/text
    feed.setHideToolLogs(true);
    const mainCompactOut = stripAnsi(feed.render(120).join('\n'));
    expect(mainCompactOut).not.toContain('run_command');
    expect(mainCompactOut).not.toContain('read_file');
    expect(mainCompactOut).not.toContain('ENOENT: file not found');
    expect(mainCompactOut).toContain('Thinking');
    expect(mainCompactOut).toContain('↻ 工具被门禁拦截（write_file），已自动只读续跑');
    expect(mainCompactOut).toContain('seat[architect]');
    expect(mainCompactOut).toContain('已完成分析，请确认方案。');

    // Ctrl+O expanded mode (expandDetails=true): reveals hidden tool logs & outputs
    feed.setExpandDetails(true);
    const mainExpandedOut = stripAnsi(feed.render(120).join('\n'));
    expect(mainExpandedOut).toContain('run_command');
    expect(mainExpandedOut).toContain('read_file');
    expect(mainExpandedOut).toContain('ENOENT: file not found');

    // 2. OrcTuiController integration across Sage/Orchestrator main sessions vs task sessions, Ctrl+O ($expand), and Chat mode
    const dir = await makeTempDir('orc-s51-hide-tools-');
    const bridge = new FakeBridge(async (req) => {
      req.onEvent?.({ type: 'thought.delta', text: 'Inspecting layout constraints' });
      req.onEvent?.({
        type: 'tool.started',
        toolCallId: 'call_ls',
        toolName: 'run_command',
        title: 'ls -la src/',
        input: { command: 'ls -la src/' },
      });
      req.onEvent?.({
        type: 'tool.completed',
        toolCallId: 'call_ls',
        toolName: 'run_command',
        content: 'index.ts',
        isError: false,
      });
      return { text: '已定位布局问题。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      addTestProvider(app);
      const term = new MemoryTerminal(124, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // Sage main session hides tool logs by default (even on an inline Q&A turn emitting read-only tools)
      await ctrl.handleSubmit('$switch sage');
      expect(ctrl.feed.getHideToolLogs()).toBe(true);
      await ctrl.handleSubmit('解释一下当前目录里有什么文件？');
      const sageMainFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(sageMainFeed).toContain('已定位布局问题。');
      expect(sageMainFeed).toContain('Thinking');
      expect(sageMainFeed).not.toContain('run_command');
      expect(sageMainFeed).not.toContain('ls -la src/');

      // $expand (Ctrl+O) reveals the tool log in Sage main session, and toggling again hides it
      await ctrl.handleSubmit('$expand');
      const expandedMainFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(expandedMainFeed).toContain('run_command');
      expect(expandedMainFeed).toContain('ls -la src/');

      await ctrl.handleSubmit('$expand');
      const collapsedMainFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(collapsedMainFeed).not.toContain('run_command');
      expect(collapsedMainFeed).not.toContain('ls -la src/');

      // Dispatch an explicit Sage task, then enter it -> task session DOES show tool logs
      await ctrl.handleSubmit('$task bg --workflow sage 排查星门笔记宽度问题 :: 排查星门笔记宽度问题');
      const sageTask = app.planner.listTasks('personal')[0]!;
      await app.backgroundTasks.waitForTasks([sageTask.id]);

      await ctrl.handleSubmit(`$task use ${sageTask.code}`);
      expect(ctrl.feed.getHideToolLogs()).toBe(false);
      await ctrl.handleSubmit('继续分析宽度溢出原因');
      await app.backgroundTasks.waitForTasks([sageTask.id]);
      const sageTaskFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(sageTaskFeed).toContain('已定位布局问题。');
      expect(sageTaskFeed).toContain('run_command');
      expect(sageTaskFeed).toContain('ls -la src/');

      // Returning to Sage main via Ctrl+X re-enables Sage main-session tool hiding
      term.sendInput('\x18');
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(ctrl.feed.getHideToolLogs()).toBe(true);

      // Orchestrator is human-driven & transparent: shows full tool cards by default (both main session and tasks)
      await ctrl.handleSubmit('$switch orchestrator');
      expect(ctrl.feed.getHideToolLogs()).toBe(false);
      const orchMainAst = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
      orchMainAst.tools.push({
        id: 'tc_orch_main',
        name: 'run_command',
        title: 'git status',
        status: 'ok',
        startedAt: Date.now(),
      });
      orchMainAst.text = '主会话回复。';
      orchMainAst.status = 'done';
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('run_command');

      const orchTask = app.planner.createTask({
        domainSlug: 'personal',
        title: 'Orchestrator Task',
        problem: 'Inspect task tool rendering',
        cwd: dir,
      });
      await ctrl.handleSubmit(`$task use ${orchTask.code}`);
      expect(ctrl.feed.getHideToolLogs()).toBe(false);
      const orchTaskAst = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
      orchTaskAst.tools.push({
        id: 'tc_orch_task',
        name: 'run_command',
        title: 'git diff',
        status: 'ok',
        startedAt: Date.now(),
      });
      orchTaskAst.status = 'done';
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('run_command');

      // Chat mode keeps showing tool logs by default
      await ctrl.handleSubmit('$switch chat');
      expect(ctrl.feed.getHideToolLogs()).toBe(false);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

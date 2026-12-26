import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  constructor(columns = 124, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }
  start(): void {}
  stop(): void {}
  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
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

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    apiKey: 'unit-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('S21: SQLite v4 migration, gated task state machine & Orchestrator auto-creation / tracking', () => {
  it('migrates a v1 database with existing tasks/plans/subtasks to v4 with accurate tier/policy backfill', async () => {
    const dir = await makeTempDir('orc-v4-mig-');
    const dbPath = path.join(dir, 'orc.db');

    const v1 = new DatabaseSync(dbPath);
    v1.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-12-01T00:00:00.000Z');
      CREATE TABLE domains (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', default_cwd TEXT, system_prompt TEXT,
        default_binding_json TEXT, allowed_providers_json TEXT, env_passthrough_json TEXT,
        is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
        api_key_env TEXT, secret_ref TEXT, default_model TEXT NOT NULL, models_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'task_orchestrator', 'subtask')),
        task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT, acp_session_id TEXT,
        cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL, thinking TEXT, tool_calls_json TEXT, usage_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, problem TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft','planning','plan_ready','approved','running','paused','completed','failed','cancelled')),
        cwd TEXT NOT NULL, origin_session_id TEXT, orchestrator_session_id TEXT NOT NULL,
        active_plan_version INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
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
        session_id TEXT NOT NULL, summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]',
        error TEXT, attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_id, key)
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

      INSERT INTO domains VALUES ('dom_1', 'personal', 'Personal', '', NULL, NULL, NULL, NULL, NULL, 1, '2026-12-01', '2026-12-01');
      INSERT INTO sessions VALUES ('ses_t1', 'dom_1', 'task_orchestrator', 'tsk_1', NULL, 'T1', NULL, NULL, '/tmp', '2026-12-01', '2026-12-01');
      INSERT INTO sessions VALUES ('ses_t2', 'dom_1', 'task_orchestrator', 'tsk_2', NULL, 'T2', NULL, NULL, '/tmp', '2026-12-01', '2026-12-01');
      INSERT INTO sessions VALUES ('ses_s1', 'dom_1', 'subtask', 'tsk_2', 'sub_1', 'S1', NULL, NULL, '/tmp', '2026-12-01', '2026-12-01');
      INSERT INTO tasks VALUES ('tsk_1', 'dom_1', 'P-1', 'Lightweight legacy task', 'Simple task', 'draft', '/tmp', NULL, 'ses_t1', NULL, '2026-12-01', '2026-12-01');
      INSERT INTO tasks VALUES ('tsk_2', 'dom_1', 'P-2', 'Planned legacy task', 'Complex task', 'approved', '/tmp', NULL, 'ses_t2', 1, '2026-12-01', '2026-12-01');
      INSERT INTO task_plans VALUES ('pln_1', 'tsk_2', 1, '# Plan', '{"analysis":"a","steps":"b","risks":"c","acceptance":"d"}', 'approved', '2026-12-01');
      INSERT INTO subtasks VALUES ('sub_1', 'tsk_2', 'S1', 'Do part 1', 'obj', 'acc', '[]', NULL, 'pending', 'ses_s1', NULL, '[]', NULL, 0, NULL, NULL, '2026-12-01', '2026-12-01');
    `);
    v1.close();

    const app = createOrcApp({ dbPath, bridge: new FakeBridge() });
    try {
      const p1 = app.planner.getTask('P-1');
      const p2 = app.planner.getTask('P-2');

      expect(p1.tier).toBe('medium');
      expect(p1.policy.planMode).toBe('light');
      expect(p1.autoCreated).toBe(false);

      expect(p2.tier).toBe('complex');
      expect(p2.policy.planMode).toBe('formal');
      expect(p2.policy.executionMode).toBe('dag');
      expect(app.orchestrator.listSubtasks('P-2')).toHaveLength(1);

      // New v4 statuses ('exploring', 'verifying', 'blocked') are accepted in SQLite CHECK constraint
      const moved = app.planner.transitionTask('P-1', 'exploring', { reason: 'Initial check' });
      expect(moved.task.status).toBe('exploring');
      expect(app.planner.listTaskTransitions('P-1')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('enforces formal approval & strict verification gates, supports dynamic policy downgrade & direct execution without subtasks', async () => {
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nPatched config validation and ran focused tests.\n\nARTIFACTS: src/config.ts',
    }));
    const app = createOrcApp({ dbPath: ':memory:', bridge });
    try {
      seedProvider(app);

      // Complex task blocks running until formal plan is approved
      const complexTask = app.planner.createTask({
        title: 'Refactor Storage Engine',
        problem: 'Design schema migration and refactor storage layer',
        tier: 'complex',
      });
      await expect(app.orchestrator.runTask(complexTask.code)).rejects.toThrow(/planMode=formal/i);
      expect(() => app.planner.transitionTask(complexTask.code, 'running')).toThrow(
        /planMode=formal/i,
      );

      // Dynamically downgrade to simple after realizing it is a clean single-file fix
      const downgraded = app.planner.updateTaskPolicy(
        complexTask.code,
        { tier: 'simple' },
        { reason: 'Explorer verified this is a 1-file config fix', actor: 'orchestrator' },
      );
      expect(downgraded.tier).toBe('simple');
      expect(downgraded.policy.executionMode).toBe('direct');
      expect(downgraded.policy.planMode).toBe('none');

      // Direct execution runs cleanly with 0 subtasks and finishes!
      const directRes = await app.orchestrator.runTask(complexTask.code);
      expect(directRes.task.status).toBe('completed');
      expect(directRes.subtasks).toEqual([]);
      expect(directRes.directSummary).toContain('Patched config validation');
      expect(directRes.directArtifacts).toEqual(['src/config.ts']);

      // Medium task enforces strict verification gate on direct transition to completed
      const mediumTask = app.planner.createTask({
        title: 'Add health endpoint',
        problem: 'Add /health route and unit test',
        tier: 'medium',
      });
      app.planner.transitionTask(mediumTask.code, 'running', { reason: 'Start implementation' });
      expect(() => app.planner.transitionTask(mediumTask.code, 'completed')).toThrow(
        /verificationMode=strict/i,
      );

      const completed = app.planner.completeTask(mediumTask.code, {
        verificationSummary: 'pnpm vitest run tests/health.test.ts passed (4/4)',
      });
      expect(completed.status).toBe('completed');
      expect(completed.verificationSummary).toContain('4/4');
      const history = app.planner.listTaskTransitions(mediumTask.code);
      expect(history.map((h) => `${h.fromStatus}->${h.toStatus}`)).toEqual([
        'draft->running',
        'running->verifying',
        'verifying->completed',
      ]);
    } finally {
      await app.close();
    }
  });

  it('auto-creates and tracks long-horizon tasks in Orchestrator mode while strictly skipping Chat mode, pure Q&A, readonly mode, and disabled preference', async () => {
    const dir = await makeTempDir('orc-auto-track-');
    let seenSystemPrompt = '';
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes('## Role: Explorer')) {
        return { text: 'Located src/domain/types.ts and sqlite-store.ts.' };
      }
      seenSystemPrompt = req.systemPrompt ?? '';
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ctx = { runId: 'r_auto', sessionId: req.sessionId, signal: new AbortController().signal };

      if (req.input.includes('状态机') && tools.has('orch_consult_role')) {
        await tools.get('orch_consult_role')!.execute(
          { role: 'explorer', prompt: 'Inspect current task status transitions' },
          ctx,
        );
      }
      return { text: '已完成初步侦察，准备给出方案。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const domain = app.domains.resolve('personal');

      // 1. Chat mode with long complex prompt MUST NOT create any task
      const chatSes = app.chat.createChatSession({ domainSlug: 'personal', cwd: dir });
      const chatRes = await app.chat.sendMessage({
        sessionId: chatSes.id,
        agentMode: 'chat',
        input: '1. 为 task 分级并制定状态机；2. 自动创建任务并补齐全部迁移和单测',
      });
      expect(chatRes.autoCreatedTask).toBeUndefined();
      expect(app.planner.listTasks('personal')).toHaveLength(0);

      // 2. Orchestrator mode with pure Q&A MUST NOT create any task
      const orchSes = app.chat.getOrCreateOrchestratorSession(domain, dir);
      const qaRes = await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '解释一下 SQLite WAL 模式在这个项目里起什么作用？',
      });
      expect(qaRes.autoCreatedTask).toBeUndefined();
      expect(app.planner.listTasks('personal')).toHaveLength(0);

      // 3. Orchestrator mode under readonly permission MUST NOT auto-create
      const roRes = await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        permissionMode: 'readonly',
        input: '1. 重构认证模块；2. 补齐数据库迁移和集成测试',
      });
      expect(roRes.autoCreatedTask).toBeUndefined();
      expect(app.planner.listTasks('personal')).toHaveLength(0);

      // 4. Orchestrator mode with autoTrackOrchestratorTasks=false MUST NOT auto-create
      app.updateUiPreferences({ autoTrackOrchestratorTasks: false });
      const disabledRes = await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '1. 重构认证模块；2. 补齐数据库迁移和集成测试',
      });
      expect(disabledRes.autoCreatedTask).toBeUndefined();
      expect(app.planner.listTasks('personal')).toHaveLength(0);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });

      // 5. Orchestrator mode with long-horizon prompt -> auto-creates, binds session, advances exploring, auto-checkpoints!
      const trackedRes = await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '1. 为 task 分级并制定统一状态机与 SQLite 迁移；2. 在 Orchestrator 下自动创建任务并持续跟踪，补齐 TUI 和单测',
      });

      expect(trackedRes.autoCreatedTask).toBeDefined();
      const task = trackedRes.autoCreatedTask!;
      expect(task.autoCreated).toBe(true);
      expect(task.tier).toBe('complex');
      expect(trackedRes.session.taskId).toBe(task.id);
      expect(seenSystemPrompt).toContain(`Breakpoint Resume Snapshot: ${task.code}`);
      expect(seenSystemPrompt).toContain('Allowed Next Statuses:');

      // Because orch_consult_role('explorer') ran during the turn, tracker auto-advanced draft -> exploring!
      const latestTask = app.planner.getTask(task.id);
      expect(latestTask.status).toBe('exploring');

      // Auto post-turn checkpoint was persisted (v1 intent + v2 exploring progress)
      const checkpoints = app.checkpoints.list(task.id);
      expect(checkpoints.length).toBeGreaterThanOrEqual(2);
      expect(checkpoints[0]!.stage).toBe('exploring');
    } finally {
      await app.close();
    }
  });

  it('escalates ambiguous short prompts in-turn when todos/delegations trigger, migrates session todos, and prevents duplicate creation when agent calls orch_create_task first', async () => {
    const dir = await makeTempDir('orc-in-turn-esc-');

    // Scenario A: Short prompt -> agent creates 3 todos + delegates fixer -> fallback auto-creates task & migrates todos
    const bridgeA = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes('## Role: Fixer')) {
        return { text: 'Fixed login timeout retry loop.\nARTIFACTS: src/login.ts' };
      }
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ctx = { runId: 'r_esc', sessionId: req.sessionId, signal: new AbortController().signal };

      await tools.get('todo_set_tree')!.execute(
        {
          nodes: [
            { id: '1', title: '复现超时问题', status: 'completed' },
            { id: '2', title: '修复重试逻辑', status: 'in_progress' },
            { id: '3', title: '补充单测', status: 'pending' },
          ],
        },
        ctx,
      );
      await tools.get('orch_delegate_role')!.execute(
        { role: 'fixer', prompt: 'Fix login timeout in src/login.ts' },
        ctx,
      );
      return { text: '已委派修复并更新进度。' };
    });

    const appA = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: bridgeA });
    try {
      seedProvider(appA);
      appA.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const domain = appA.domains.resolve('personal');
      const orchSes = appA.chat.getOrCreateOrchestratorSession(domain, dir);

      const res = await appA.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '修一下登录超时',
      });

      expect(res.autoCreatedTask).toBeDefined();
      const autoTask = res.autoCreatedTask!;
      expect(autoTask.autoCreated).toBe(true);
      expect(res.activeTask?.status).toBe('running');
      expect(res.session.taskId).toBe(autoTask.id);

      // Todos originally written to session scope were seamlessly migrated to the auto-created task!
      expect(appA.todos.getTree('task', autoTask.id).summary.total).toBe(3);
      expect(appA.todos.getTree('session', orchSes.id).summary.total).toBe(0);

      // Delegation is linked to the auto-created task!
      const dlgs = appA.delegations.listDelegations({ taskId: autoTask.id });
      expect(dlgs).toHaveLength(1);
      expect(dlgs[0]!.roleId).toBe('fixer');
    } finally {
      await appA.close();
    }

    // Scenario B: Duplicate prevention — agent manually calls orch_create_task first, then todo_set_tree + orch_delegate_role
    const bridgeB = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes('## Role: Fixer')) {
        return { text: 'Updated config.' };
      }
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ctx = { runId: 'r_dedup', sessionId: req.sessionId, signal: new AbortController().signal };

      await tools.get('orch_create_task')!.execute(
        { title: 'Update Timeout Config', problem: 'Raise default timeout to 30s', tier: 'simple' },
        ctx,
      );
      await tools.get('todo_set_tree')!.execute(
        {
          nodes: [
            { id: '1', title: 'Edit config', status: 'in_progress' },
            { id: '2', title: 'Verify timeout', status: 'pending' },
          ],
        },
        ctx,
      );
      await tools.get('orch_delegate_role')!.execute(
        { role: 'fixer', prompt: 'Update timeout value' },
        ctx,
      );
      return { text: 'Done.' };
    });

    const appB = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: bridgeB });
    try {
      seedProvider(appB);
      const domain = appB.domains.resolve('personal');
      const orchSes = appB.chat.getOrCreateOrchestratorSession(domain, dir);

      const res = await appB.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '改下超时配置',
      });

      expect(res.autoCreatedTask).toBeUndefined();
      const tasks = appB.planner.listTasks('personal');
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.title).toBe('Update Timeout Config');
      expect(tasks[0]!.autoCreated).toBe(false);
      // Same-turn dynamic binding fix: todo_set_tree landed directly under the newly created task!
      expect(appB.todos.getTree('task', tasks[0]!.id).summary.total).toBe(2);
    } finally {
      await appB.close();
    }
  });

  it('supports CLI --json task tier/policy/transition/complete commands and TUI dynamic MissionStrip & Board width safety', async () => {
    const dir = await makeTempDir('orc-cli-tui-s21-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge(async () => ({
      text: '已收到长程需求，开始规划与推进。',
    }));

    const runCliJson = async (args: string[]): Promise<unknown> => {
      let stdout = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      try {
        const cli = buildCli(() =>
          createOrcApp({
            dbPath,
            homeDir: dir,
            secrets: new MemorySecretStore(),
            bridge,
          }),
        );
        await cli.parseAsync(['node', 'orc', ...args]);
      } finally {
        process.stdout.write = origWrite;
      }
      return JSON.parse(stdout);
    };

    // 1. CLI task new --tier complex + policy downgrade + transition + complete + show --json
    const created = (await runCliJson([
      'task',
      'new',
      'CLI Tiered Task',
      '--problem',
      'Test CLI tiered workflow',
      '--tier',
      'complex',
      '--json',
    ])) as { code: string; tier: string; policy: { planMode: string } };
    expect(created.code).toBe('P-1');
    expect(created.tier).toBe('complex');
    expect(created.policy.planMode).toBe('formal');

    const policyRes = (await runCliJson([
      'task',
      'policy',
      'P-1',
      '--plan-mode',
      'light',
      '--exec-mode',
      'direct',
      '--reason',
      'Smaller than expected',
      '--json',
    ])) as { task: { tier: string; policy: { planMode: string; executionMode: string } } };
    expect(policyRes.task.tier).toBe('medium');
    expect(policyRes.task.policy.planMode).toBe('light');
    expect(policyRes.task.policy.executionMode).toBe('direct');

    const transRes = (await runCliJson([
      'task',
      'transition',
      'P-1',
      'running',
      '--reason',
      'Starting implementation',
      '--json',
    ])) as { task: { status: string } };
    expect(transRes.task.status).toBe('running');

    const compRes = (await runCliJson([
      'task',
      'complete',
      'P-1',
      '--verification',
      'All unit checks passed',
      '--json',
    ])) as { status: string; verificationSummary: string };
    expect(compRes.status).toBe('completed');
    expect(compRes.verificationSummary).toBe('All unit checks passed');

    const overview = (await runCliJson(['task', 'show', 'P-1', '--json'])) as {
      task: { status: string; tier: string };
      transitions: Array<{ toStatus: string }>;
    };
    expect(overview.task.status).toBe('completed');
    expect(overview.transitions.length).toBeGreaterThanOrEqual(3);

    // 2. TUI Orchestrator mode (with opt-in `$task auto on`) auto-creates & displays dynamic MissionStrip + Board safely at 84 & 124 cols
    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      await ctrl.handleSubmit('$switch orchestrator');
      await ctrl.handleSubmit(
        '1. 实现新的任务状态机和 SQLite 迁移；2. 接入 TUI 看板和 CLI 验收测试',
      );

      const screen124 = ctrl.tui.render(124);
      const plain124 = stripAnsi(screen124.join('\n'));
      expect(plain124).toContain('P-2');
      expect(plain124).toContain('[complex]');
      expect(plain124).toContain('Auto-tracked task P-2');

      for (const width of [84, 124]) {
        const lines = ctrl.tui.render(width);
        for (const l of lines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }

      // Open Board -> verify tier badge & auto indicator fit within 84 & 124 cols
      await ctrl.handleSubmit('$board tasks');
      expect(capturedBoard).toBeDefined();
      for (const width of [84, 124]) {
        const bLines = capturedBoard!.render(width);
        for (const l of bLines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }
      const boardText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(boardText).toContain('P-2*');
      expect(boardText).toContain('[C]');
      ctrl.tui.hideOverlay();

      // Toggle $task auto off
      await ctrl.handleSubmit('$task auto off');
      expect(app.getUiPreferences().autoTrackOrchestratorTasks).toBe(false);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('auto-pauses running tasks on abort/cancel with checkpoint and starts a fresh auto-task after a completed task', async () => {
    const dir = await makeTempDir('orc-cancel-reopen-');
    let shouldCancel = true;
    const bridge = new FakeBridge(async (req) => {
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ctx = { runId: 'r_cancel', sessionId: req.sessionId, signal: new AbortController().signal };

      if (shouldCancel) {
        // Downgrade to simple so we can jump into running, then simulate user cancellation
        await tools.get('orch_update_task_policy')!.execute(
          { tier: 'simple', reason: 'Direct change' },
          ctx,
        );
        await tools.get('orch_transition_task')!.execute(
          { toStatus: 'running', reason: 'Executing patch' },
          ctx,
        );
        return { text: 'Interrupted mid-way', stopReason: 'cancelled' };
      }

      if (req.input.includes('完成并收口')) {
        await tools.get('orch_transition_task')!.execute({ toStatus: 'running' }, ctx);
        await tools.get('orch_complete_task')!.execute(
          { verificationSummary: 'Verified cleanly' },
          ctx,
        );
        return { text: 'Completed task 1.' };
      }

      return { text: 'Started tracking fresh task 2.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const domain = app.domains.resolve('personal');
      const orchSes = app.chat.getOrCreateOrchestratorSession(domain, dir);

      // 1. Long-horizon task gets auto-created, enters running, then cancels -> auto-paused + checkpoint saved!
      const res1 = await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '1. 重构配置加载器；2. 补充环境变量兼容与单元测试',
      });
      expect(res1.autoCreatedTask).toBeDefined();
      const t1 = app.planner.getTask(res1.autoCreatedTask!.id);
      expect(t1.status).toBe('paused');
      const latestChk = app.checkpoints.getLatest(t1.id);
      expect(latestChk?.stage).toBe('paused');
      expect(latestChk?.blockers).toContain('Turn cancelled by user');

      // 2. Complete task 1
      shouldCancel = false;
      await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '继续完成并收口',
      });
      expect(app.planner.getTask(t1.id).status).toBe('completed');

      // 3. Next distinct long-horizon prompt in same Orchestrator session auto-creates a NEW task P-2!
      const res3 = await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: '1. 新增任务状态导出接口；2. 补齐 CLI 表格输出与单测验证',
      });
      expect(res3.autoCreatedTask).toBeDefined();
      expect(res3.autoCreatedTask!.id).not.toBe(t1.id);
      expect(res3.autoCreatedTask!.code).toBe('P-2');
      expect(res3.session.taskId).toBe(res3.autoCreatedTask!.id);
    } finally {
      await app.close();
    }
  });
});

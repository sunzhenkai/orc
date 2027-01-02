import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { isWorkSessionWorkspaceWriteGated } from '../src/domain/types.js';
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

describe('S21: SQLite v1→v12 migration, gated 7-state WorkSession lifecycle & Main readonly auto-offload / cooperative dispatch', () => {
  it('migrates a v1 database with existing tasks/plans/subtasks all the way to v12 work_sessions & session_tasks with lossless data preservation', async () => {
    const dir = await makeTempDir('orc-v12-mig-');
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
      const p1 = app.workSessions.getWorkSession('P-1');
      const p2 = app.workSessions.getWorkSession('P-2');

      expect(p1.status).toBe('active');
      expect(p1.policy.verificationMode).toBe('strict');
      expect(p1.autoCreated).toBe(false);

      expect(p2.status).toBe('active');
      expect(p2.activePlanVersion).toBe(1);
      expect(app.workSessions.getActivePlan('P-2')?.status).toBe('approved');
      expect(app.sessionTasks.listTasks('P-2')).toHaveLength(1);
      expect(app.sessionTasks.listTasks('P-2')[0]?.key).toBe('S1');

      // New WorkSessions continue numbering seamlessly at S-3
      const nextWs = app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Post-migration session',
        goal: 'Verify numbering continuity',
      });
      expect(nextWs.code).toBe('S-3');

      // 7-state transitions persist in work_session_transitions
      const moved = app.workSessions.transitionWorkSession('P-1', 'waiting', {
        reason: 'Initial review',
      });
      expect(moved.session.status).toBe('waiting');
      expect(app.workSessions.listTransitions('P-1')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('enforces plan-approval & strict verification gates, supports dynamic policy adjustment & direct execution without tasks', async () => {
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nPatched config validation and ran focused tests.\n\n## Artifacts\n- src/config.ts',
    }));
    const app = createOrcApp({ dbPath: ':memory:', bridge });
    try {
      seedProvider(app);

      // Epic WorkSession locks workspace writes until plan approval and requires strict verification
      const epicWs = app.workSessions.createWorkSession({
        title: 'Refactor Storage Engine',
        goal: 'Design schema migration and refactor storage layer',
        preset: 'epic',
      });
      expect(epicWs.policy.phaseGate).toBe('plan_approval');
      expect(epicWs.policy.verificationMode).toBe('strict');
      expect(isWorkSessionWorkspaceWriteGated(epicWs, { hasApprovedPlan: false })).toBe(true);
      expect(() =>
        app.workSessions.transitionWorkSession(epicWs.code, 'done', { actor: 'agent' }),
      ).toThrow(/verificationSummary/i);

      // Dynamically downgrade to $ship after realizing it is a clean single-file fix
      const downgraded = app.workSessions.updateWorkSessionPolicy(
        epicWs.code,
        { preset: 'ship', phaseGate: 'none', verificationMode: 'quick' },
        { reason: 'Explorer verified this is a 1-file config fix', actor: 'agent' },
      );
      expect(downgraded.policy.preset).toBe('ship');
      expect(downgraded.policy.phaseGate).toBe('none');
      expect(downgraded.policy.verificationMode).toBe('quick');
      expect(isWorkSessionWorkspaceWriteGated(downgraded)).toBe(false);

      // Direct execution runs cleanly with 0 tasks and finishes!
      const directRes = await app.sessionTasks.runSessionTasks(epicWs.code);
      expect(directRes.session.status).toBe('done');
      expect(directRes.tasks).toEqual([]);
      expect(directRes.directReply).toContain('Patched config validation');

      // Strict WorkSession enforces verificationSummary gate on agent completion
      const strictWs = app.workSessions.createWorkSession({
        title: 'Add health endpoint',
        goal: 'Add /health route and unit test',
        preset: 'fix',
      });
      app.workSessions.transitionWorkSession(strictWs.code, 'waiting', {
        reason: 'Ready for verification',
      });
      expect(() =>
        app.workSessions.transitionWorkSession(strictWs.code, 'done', { actor: 'agent' }),
      ).toThrow(/verificationSummary/i);

      const completed = app.workSessions.completeWorkSession(strictWs.code, {
        verificationSummary: 'pnpm vitest run tests/health.test.ts passed (4/4)',
        actor: 'agent',
      });
      expect(completed.status).toBe('done');
      expect(completed.verificationSummary).toContain('4/4');
      const history = app.workSessions.listTransitions(strictWs.code);
      expect(history.map((h) => `${h.fromStatus}->${h.toStatus}`)).toEqual([
        'active->waiting',
        'waiting->done',
      ]);
    } finally {
      await app.close();
    }
  });

  it('keeps fast Q&A inline on Main while auto-offloading workspace writes and over-budget readonly loops into isolated WorkSessions', async () => {
    const dir = await makeTempDir('orc-main-offload-');
    const bridge = new FakeBridge(async (req) => {
      if (req.mainReadonlyGuard && req.input.includes('WRITE_ATTEMPT')) {
        const permHandler = buildPermissionHandler({
          mode: 'auto',
          mainReadonlyGuard: req.mainReadonlyGuard,
          ...(req.toolTierResolver ? { toolTierResolver: req.toolTierResolver } : {}),
        });
        const dec = await permHandler(
          { toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/auth.ts' } },
          req.signal ?? new AbortController().signal,
        );
        expect(dec.outcome).toBe('deny');
        expect(dec.reason).toBe('main_session_offload_triggered');
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      if (req.mainReadonlyGuard && req.input.includes('STEP_OVERFLOW')) {
        for (let i = 1; i <= 6; i += 1) {
          await req.onEvent?.({
            type: 'tool.started',
            runId: 'r_steps',
            timestamp: new Date().toISOString(),
            toolCallId: `tc_ro_${i}`,
            toolName: 'read_file',
            title: `file_${i}.ts`,
          });
          if (req.signal?.aborted) {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          }
        }
        return { text: 'unreachable' };
      }
      return { text: `ok: ${req.input.slice(0, 48)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ mainOffloadMaxReadonlySteps: 5 });

      // 1. Pure Q&A on Main stays inline and spawns ZERO WorkSessions
      const qaRes = await app.mainRunner.dispatchTurn({
        domainSlug: 'default',
        cwd: dir,
        input: '解释一下 SQLite WAL 模式在这个项目里起什么作用？',
      }).promise;
      expect(qaRes.outcome).toBe('completed');
      expect(qaRes.offloadedWorkSession).toBeUndefined();
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(0);

      // 2. Pre-execution workspace write intercept -> auto-offloads to S-1 even in auto mode
      const writeRes = await app.mainRunner.dispatchTurn({
        domainSlug: 'default',
        cwd: dir,
        permissionMode: 'auto',
        input: 'WRITE_ATTEMPT 重构认证模块并补充测试',
      }).promise;
      expect(writeRes.outcome).toBe('offloaded');
      expect(writeRes.offloadReason).toBe('workspace_write_attempt');
      expect(writeRes.offloadedWorkSession?.code).toBe('S-1');
      expect(writeRes.offloadedWorkSession?.autoCreated).toBe(true);
      await app.workSessionRunner.waitForSessions([writeRes.offloadedWorkSession!.id]);
      expect(app.workSessions.getWorkSession('S-1').status).toBe('waiting');

      // 3. Readonly step budget overflow (> 5 readonly steps) -> auto-offloads to S-2
      const stepRes = await app.mainRunner.dispatchTurn({
        domainSlug: 'default',
        cwd: dir,
        input: 'STEP_OVERFLOW 盘点仓库所有文件依赖关系',
      }).promise;
      expect(stepRes.outcome).toBe('offloaded');
      expect(stepRes.offloadReason).toBe('readonly_step_budget');
      expect(stepRes.offloadedWorkSession?.code).toBe('S-2');
      await app.workSessionRunner.waitForSessions([stepRes.offloadedWorkSession!.id]);
      expect(app.workSessions.getWorkSession('S-2').status).toBe('waiting');
    } finally {
      await app.close();
    }
  });

  it('rebinds Main lightweight tasks to a WorkSession cleanly and prevents duplicate offload when Main calls session_dispatch cooperatively', async () => {
    const dir = await makeTempDir('orc-coop-dispatch-');

    // Scenario A: Rebinding Main tasks to a WorkSession migrates the entire tree cleanly
    const appA = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(appA);
      const domain = appA.domains.resolve('default');
      const mainSes = appA.chat.getOrCreateMainSession(domain, dir);
      appA.sessionTasks.setTree('main', mainSes.id, [
        { id: '1', title: '复现超时问题', status: 'done' },
        { id: '2', title: '修复重试逻辑', status: 'in_progress' },
        { id: '3', title: '补充单测', status: 'pending' },
      ]);
      const ws = appA.workSessions.createWorkSession({
        domainSlug: 'default',
        title: '修一下登录超时',
        goal: 'Fix login timeout retry loop',
        cwd: dir,
      });

      const migratedCount = appA.sessionTasks.rebindScope('main', mainSes.id, 'work_session', ws.id);
      expect(migratedCount).toBe(3);
      expect(appA.sessionTasks.getTree('work_session', ws.id).summary.total).toBe(3);
      expect(appA.sessionTasks.getTree('main', mainSes.id).summary.total).toBe(0);
    } finally {
      await appA.close();
    }

    // Scenario B: Duplicate prevention — Main calls session_dispatch cooperatively, then emits >5 readonly tools -> strictly 1 WorkSession created
    const bridgeB = new FakeBridge(async (req) => {
      if (req.mainReadonlyGuard) {
        const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
        const ctx = {
          runId: 'r_dedup',
          sessionId: req.sessionId,
          signal: new AbortController().signal,
        };
        const dispRes = await tools.get('session_dispatch')!.execute(
          { title: 'Update Timeout Config', prompt: 'Raise default timeout to 30s', preset: 'ship' },
          ctx,
        );
        expect(dispRes.isError).toBe(false);

        // Even if additional readonly tools run afterwards, cooperative latch prevents spawning a second WorkSession
        for (let i = 1; i <= 6; i += 1) {
          await req.onEvent?.({
            type: 'tool.started',
            runId: 'r_dedup',
            timestamp: new Date().toISOString(),
            toolCallId: `tc_post_${i}`,
            toolName: 'read_file',
            title: `cfg_${i}.ts`,
          });
        }
        return { text: 'Dispatched S-1 to update timeout config.' };
      }
      return { text: 'Updated timeout config in S-1.' };
    });

    const appB = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: bridgeB });
    try {
      seedProvider(appB);
      appB.updateUiPreferences({ mainOffloadMaxReadonlySteps: 5 });

      const res = await appB.mainRunner.dispatchTurn({
        domainSlug: 'default',
        cwd: dir,
        input: '改下超时配置',
      }).promise;

      expect(res.outcome).toBe('completed');
      expect(res.offloadedWorkSession).toBeUndefined();
      await appB.workSessionRunner.waitForSessions();

      const sessions = appB.workSessions.listWorkSessions('default');
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.code).toBe('S-1');
      expect(sessions[0]!.title).toBe('Update Timeout Config');
      expect(sessions[0]!.autoCreated).toBe(false);
    } finally {
      await appB.close();
    }
  });

  it('supports CLI --json session preset/policy/transition/complete/show commands and TUI MissionStrip & Board width safety', async () => {
    const dir = await makeTempDir('orc-cli-tui-s21-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge(async () => ({
      text: '已收到工作会话指令，开始规划与推进。',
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

    // 1. CLI session new --preset epic + policy adjust + transition + complete + show --json
    const created = (await runCliJson([
      'session',
      'new',
      'CLI Epic Session',
      '--goal',
      'Test CLI WorkSession workflow',
      '--preset',
      'epic',
      '--cwd',
      dir,
      '--json',
    ])) as {
      code: string;
      policy: { preset: string; phaseGate: string; verificationMode: string };
    };
    expect(created.code).toBe('S-1');
    expect(created.policy.preset).toBe('epic');
    expect(created.policy.phaseGate).toBe('plan_approval');
    expect(created.policy.verificationMode).toBe('strict');

    const policyRes = (await runCliJson([
      'session',
      'policy',
      'S-1',
      '--style',
      'orchestrator',
      '--phase-gate',
      'none',
      '--verify-mode',
      'quick',
      '--reason',
      'Smaller than expected',
      '-y',
      '--json',
    ])) as {
      session: {
        policy: { style: string; phaseGate: string; verificationMode: string };
      };
    };
    expect(policyRes.session.policy.style).toBe('orchestrator');
    expect(policyRes.session.policy.phaseGate).toBe('none');
    expect(policyRes.session.policy.verificationMode).toBe('quick');

    const transRes = (await runCliJson([
      'session',
      'transition',
      'S-1',
      'waiting',
      '--reason',
      'Ready for review',
      '--json',
    ])) as { session: { status: string } };
    expect(transRes.session.status).toBe('waiting');

    const compRes = (await runCliJson([
      'session',
      'complete',
      'S-1',
      '--verification',
      'All unit checks passed',
      '--json',
    ])) as { status: string; verificationSummary: string };
    expect(compRes.status).toBe('done');
    expect(compRes.verificationSummary).toBe('All unit checks passed');

    const overview = (await runCliJson(['session', 'show', 'S-1', '--json'])) as {
      session: { status: string };
      transitions: Array<{ toStatus: string }>;
    };
    expect(overview.session.status).toBe('done');
    expect(overview.transitions.length).toBeGreaterThanOrEqual(3);

    // 2. TUI $epic launch + MissionStrip & Board width safety at 84 & 124 cols
    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      await ctrl.handleSubmit('$epic 实现新的工作会话状态机和 SQLite 迁移');
      await app.workSessionRunner.waitForSessions(['S-2']);
      await ctrl.handleSubmit('$session use S-2');

      const screen124 = ctrl.tui.render(124);
      const plain124 = stripAnsi(screen124.join('\n'));
      expect(plain124).toContain('S-2');

      for (const width of [84, 124]) {
        const lines = ctrl.tui.render(width);
        for (const l of lines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }

      // Open Board -> verify Sessions tab fits within 84 & 124 cols
      await ctrl.handleSubmit('$board sessions');
      expect(capturedBoard).toBeDefined();
      for (const width of [84, 124]) {
        const bLines = capturedBoard!.render(width);
        for (const l of bLines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }
      const boardText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(boardText).toContain('S-2');
      ctrl.tui.hideOverlay();

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('auto-pauses running WorkSessions on cancel/pause with checkpoint and allows dispatching fresh WorkSessions after completion', async () => {
    const dir = await makeTempDir('orc-cancel-reopen-');
    let holdFirst = true;
    const bridge = new FakeBridge(async (req) => {
      if (holdFirst && req.input.includes('重构配置加载器')) {
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('Aborted by user')), {
            once: true,
          });
          setTimeout(() => resolve({ text: 'late' }), 5000);
        });
      }
      return { text: `Completed: ${req.input.slice(0, 40)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // 1. Dispatch WorkSession S-1, then pause while active -> paused + checkpoint saved!
      const h1 = app.workSessionRunner.dispatchTurn({
        domainSlug: 'default',
        cwd: dir,
        preset: 'ship',
        input: '1. 重构配置加载器；2. 补充环境变量兼容与单元测试',
      });
      await new Promise((r) => setTimeout(r, 20));
      app.workSessionRunner.pauseOrCancelSession(h1.session.code, 'pause', 'Turn cancelled by user');
      await h1.promise;

      const s1 = app.workSessions.getWorkSession(h1.session.id);
      expect(s1.status).toBe('paused');
      const latestChk = app.checkpoints.getLatest(s1.id);
      expect(latestChk?.stage).toBe('paused');
      expect(latestChk?.blockers).toContain('Turn cancelled by user');

      // 2. Resume & complete S-1
      holdFirst = false;
      const resumed = app.workSessionRunner.dispatchResume({
        sessionRef: s1.id,
        userNote: '继续完成并收口',
      });
      await resumed.handle.promise;
      app.workSessions.completeWorkSession(s1.id, { verificationSummary: 'Verified cleanly' });
      expect(app.workSessions.getWorkSession(s1.id).status).toBe('done');

      // 3. Dispatching a fresh distinct WorkSession creates S-2 with isolated transcript!
      const h2 = app.workSessionRunner.dispatchTurn({
        domainSlug: 'default',
        cwd: dir,
        preset: 'ship',
        input: '1. 新增会话状态导出接口；2. 补齐 CLI 表格输出与单测验证',
      });
      await h2.promise;
      expect(h2.session.id).not.toBe(s1.id);
      expect(h2.session.code).toBe('S-2');
      expect(h2.session.transcriptSessionId).not.toBe(s1.transcriptSessionId);
    } finally {
      await app.close();
    }
  });
});

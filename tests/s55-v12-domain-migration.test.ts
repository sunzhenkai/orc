import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PermissionRequest } from 'harnix';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import {
  LATEST_MIGRATION_VERSION,
  SqliteStore,
} from '../src/adapters/storage/sqlite-store.js';
import {
  getRunnableSessionTasks,
  isSessionTaskBlockedByFailure,
  validateSessionTaskDag,
} from '../src/domain/dag.js';
import { isReadOnlyOrcSlashCommand } from '../src/domain/orc-command.js';
import {
  DEFAULT_UI_PREFERENCES,
  DEFAULT_WORK_SESSION_POLICY,
  buildDynamicStageRail,
  buildSessionWorktreeNames,
  evaluateWorkSessionTransition,
  extractSuggestedSessionTitle,
  findReferencedSessionCodes,
  mapLegacyTaskStatusToWorkSessionStatus,
  normalizeStoredWorkSessionPolicy,
  resolveWorkSessionPolicy,
  searchWorkSessionCandidates,
  shouldAutoProvisionWorktree,
  type PluginToolTier,
  type SessionTask,
  type WorkSession,
} from '../src/domain/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'orc-s55-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('S55 Slice 1 — 3-Layer Domain Model, Main Guard & SQLite v11→v12 Migration', () => {
  describe('7-state WorkSession state machine & policies', () => {
    it('maps all 12 legacy Task statuses losslessly into the 7 v12 WorkSession statuses', () => {
      expect(mapLegacyTaskStatusToWorkSessionStatus('draft')).toBe('active');
      expect(mapLegacyTaskStatusToWorkSessionStatus('exploring')).toBe('active');
      expect(mapLegacyTaskStatusToWorkSessionStatus('planning')).toBe('active');
      expect(mapLegacyTaskStatusToWorkSessionStatus('approved')).toBe('active');
      expect(mapLegacyTaskStatusToWorkSessionStatus('running')).toBe('active');
      expect(mapLegacyTaskStatusToWorkSessionStatus('plan_ready')).toBe('waiting');
      expect(mapLegacyTaskStatusToWorkSessionStatus('verifying')).toBe('waiting');
      expect(mapLegacyTaskStatusToWorkSessionStatus('paused')).toBe('paused');
      expect(mapLegacyTaskStatusToWorkSessionStatus('blocked')).toBe('blocked');
      expect(mapLegacyTaskStatusToWorkSessionStatus('completed')).toBe('done');
      expect(mapLegacyTaskStatusToWorkSessionStatus('failed')).toBe('failed');
      expect(mapLegacyTaskStatusToWorkSessionStatus('cancelled')).toBe('cancelled');
    });

    it('normalizes legacy policy JSON into WorkSessionPolicy cleanly', () => {
      const fromLegacyEpic = normalizeStoredWorkSessionPolicy({
        workflowMode: 'orchestrator',
        planGate: 'required',
        verifyGate: 'strict',
        preset: 'epic',
      });
      expect(fromLegacyEpic).toEqual({
        style: 'orchestrator',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      });

      const fromLegacyResearch = normalizeStoredWorkSessionPolicy({
        workflowMode: 'sage',
        planGate: 'none',
        verifyGate: 'none',
        preset: 'research',
      });
      expect(fromLegacyResearch).toEqual({
        style: 'sage',
        preset: 'research',
        phaseGate: 'readonly_only',
        verificationMode: 'quick',
        noWorktree: true,
      });
    });

    it('enforces strict verification gate and epic plan-approval gate on transitions', () => {
      const strictPolicy = resolveWorkSessionPolicy(DEFAULT_WORK_SESSION_POLICY, {
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      });

      const blockedNoVerify = evaluateWorkSessionTransition(
        { status: 'active', policy: strictPolicy },
        'done',
        { hasApprovedPlan: true },
      );
      expect(blockedNoVerify.allowed).toBe(false);
      expect(blockedNoVerify.reason).toContain('verification');

      const allowedWithVerify = evaluateWorkSessionTransition(
        { status: 'waiting', policy: strictPolicy },
        'done',
        { hasApprovedPlan: true, verificationSummary: 'pnpm test passed' },
      );
      expect(allowedWithVerify.allowed).toBe(true);

      const userOverride = evaluateWorkSessionTransition(
        { status: 'active', policy: strictPolicy },
        'done',
        { hasApprovedPlan: true, actor: 'user' },
      );
      expect(userOverride.allowed).toBe(true);

      const railPrePlan = buildDynamicStageRail(
        { status: 'waiting', policy: strictPolicy },
        { hasApprovedPlan: false },
      );
      expect(railPrePlan.map((n) => n.id)).toEqual(['plan', 'active', 'waiting', 'done']);
      expect(railPrePlan.find((n) => n.id === 'plan')?.state).toBe('current');

      const railApproved = buildDynamicStageRail(
        { status: 'waiting', policy: strictPolicy },
        { hasApprovedPlan: true },
      );
      expect(railApproved.find((n) => n.id === 'waiting')?.state).toBe('current');
    });
  });

  describe('SessionTask DAG & on-demand worktree policy', () => {
    const mkTask = (key: string, status: SessionTask['status'], dependsOn: string[] = []): SessionTask => ({
      id: `st_${key}`,
      scopeType: 'work_session',
      scopeId: 'wses_1',
      key,
      position: 0,
      title: `Task ${key}`,
      objective: `Do ${key}`,
      acceptance: '',
      dependsOn,
      status,
      artifacts: [],
      attempts: 0,
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    });

    it('validates cycles, missing deps, and computes runnable / blocked-by-failure tasks', () => {
      const cyclic = [mkTask('A', 'pending', ['B']), mkTask('B', 'pending', ['A'])];
      expect(validateSessionTaskDag(cyclic).valid).toBe(false);

      const unknown = [mkTask('A', 'pending', ['Z'])];
      expect(validateSessionTaskDag(unknown).valid).toBe(false);

      const dag = [
        mkTask('A', 'done'),
        mkTask('B', 'failed'),
        mkTask('C', 'pending', ['A']),
        mkTask('D', 'pending', ['A', 'B']),
      ];
      expect(validateSessionTaskDag(dag).valid).toBe(true);
      expect(getRunnableSessionTasks(dag).map((t) => t.key)).toEqual(['C']);
      expect(isSessionTaskBlockedByFailure(dag[3]!, dag)).toBe(true);
      expect(isSessionTaskBlockedByFailure(dag[2]!, dag)).toBe(false);
    });

    it('provisions Git worktree on demand: coding presets & write-offload yes, research/readonly no', () => {
      expect(
        shouldAutoProvisionWorktree(
          { ...DEFAULT_WORK_SESSION_POLICY, preset: 'ship' },
          { defaultEnabled: true },
        ),
      ).toBe(true);
      expect(
        shouldAutoProvisionWorktree(
          { ...DEFAULT_WORK_SESSION_POLICY, preset: 'fix' },
          { defaultEnabled: true },
        ),
      ).toBe(true);
      expect(
        shouldAutoProvisionWorktree(
          { ...DEFAULT_WORK_SESSION_POLICY, preset: 'research', phaseGate: 'readonly_only' },
          { defaultEnabled: true },
        ),
      ).toBe(false);
      expect(
        shouldAutoProvisionWorktree(DEFAULT_WORK_SESSION_POLICY, { defaultEnabled: true }),
      ).toBe(false);
      expect(
        shouldAutoProvisionWorktree(DEFAULT_WORK_SESSION_POLICY, {
          defaultEnabled: true,
          requireWorktree: true,
        }),
      ).toBe(true);
      expect(
        shouldAutoProvisionWorktree(
          { ...DEFAULT_WORK_SESSION_POLICY, preset: 'ship', noWorktree: true },
          { defaultEnabled: true, requireWorktree: true },
        ),
      ).toBe(false);

      const names = buildSessionWorktreeNames('S-35', 'Fix auth login');
      expect(names.branchName).toMatch(/^session\/s-35-/);
      expect(names.dirName).toMatch(/^s-35-/);
    });
  });

  describe('WorkSession search & reference resolution (S-n + legacy P-n)', () => {
    const sessions: WorkSession[] = [
      {
        id: 'wses_legacy1',
        domainId: 'dom_1',
        code: 'P-34',
        title: 'Legacy billing fix',
        goal: 'Fix invoice rounding',
        status: 'done',
        policy: DEFAULT_WORK_SESSION_POLICY,
        autoCreated: false,
        cwd: '/tmp/repo',
        transcriptSessionId: 'ses_legacy34',
        activePlanVersion: null,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'wses_new35',
        domainId: 'dom_1',
        code: 'S-35',
        title: '主会话三层架构重构',
        goal: 'Refactor orc into Main -> Session -> Task',
        status: 'active',
        policy: DEFAULT_WORK_SESSION_POLICY,
        autoCreated: false,
        cwd: '/tmp/repo',
        transcriptSessionId: 'ses_new35',
        activePlanVersion: null,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ];

    it('resolves S-n, P-n, compact codes, IDs, and CJK fuzzy queries', () => {
      expect(searchWorkSessionCandidates(sessions, 'S-35')[0]?.item.code).toBe('S-35');
      expect(searchWorkSessionCandidates(sessions, 'p34')[0]?.item.code).toBe('P-34');
      expect(searchWorkSessionCandidates(sessions, '三层架构')[0]?.item.code).toBe('S-35');
      expect(findReferencedSessionCodes('check P-34 and s-35 please', ['P-34', 'S-35'])).toEqual([
        'P-34',
        'S-35',
      ]);
      expect(extractSuggestedSessionTitle('帮我修复登录超时问题\n顺便加单测')).toBe('修复登录超时问题');
    });

    it('classifies v0.2 readonly slash commands accurately', () => {
      expect(isReadOnlyOrcSlashCommand('$session list')).toBe(true);
      expect(isReadOnlyOrcSlashCommand('$task list')).toBe(true);
      expect(isReadOnlyOrcSlashCommand('$main')).toBe(true);
      expect(isReadOnlyOrcSlashCommand('$main think low')).toBe(false);
      expect(isReadOnlyOrcSlashCommand('$orc config')).toBe(true);
      expect(isReadOnlyOrcSlashCommand('$orc fix bug')).toBe(false);
      expect(isReadOnlyOrcSlashCommand('$worktree status S-35')).toBe(true);
      expect(isReadOnlyOrcSlashCommand('$worktree clean S-35')).toBe(false);
    });
  });

  describe('MainReadonlyGuard pre-execution write interception (zero main checkout mutation)', () => {
    const toolTiers: Record<string, PluginToolTier> = {
      session_list: 'readonly',
      session_dispatch: 'orchestrator_plan',
      task_upsert: 'tracking',
      task_run: 'side_effect',
      orc_update_config: 'side_effect',
      orc_exec_command: 'side_effect',
    };
    const resolver = (name: string): PluginToolTier | undefined =>
      toolTiers[name.replace(/^.*__/u, '')];

    for (const mode of ['auto', 'ask'] as const) {
      it(`intercepts writes and non-readonly shell BEFORE execution in permissionMode=${mode}`, async () => {
        const attempts: Array<{ tool: string; reason: string }> = [];
        const onAsk = vi.fn(async () => 'allow_once' as const);
        const handler = buildPermissionHandler({
          mode,
          toolTierResolver: resolver,
          onAsk,
          mainReadonlyGuard: {
            onWriteAttempt: (req, reason) => {
              attempts.push({ tool: req.toolName, reason });
            },
          },
        });
        const ac = new AbortController();

        // 1. File edit must be intercepted & denied
        const writeReq: PermissionRequest = {
          toolName: 'edit_file',
          toolKind: 'edit',
          input: { path: 'src/index.ts' },
        };
        const writeDec = await handler(writeReq, ac.signal);
        expect(writeDec.outcome).toBe('deny');
        expect(writeDec.reason).toBe('main_session_offload_triggered');

        // 2. Non-readonly shell command must be intercepted & denied
        const shellMutReq: PermissionRequest = {
          toolName: 'bash',
          toolKind: 'execute',
          input: { command: 'pnpm test' },
        };
        const shellMutDec = await handler(shellMutReq, ac.signal);
        expect(shellMutDec.outcome).toBe('deny');
        expect(shellMutDec.reason).toBe('main_session_offload_triggered');

        // 3. Mutating side_effect plugin must be intercepted & denied
        const pluginMutReq: PermissionRequest = {
          toolName: 'mcp__orc__task_run',
          input: {},
        };
        const pluginMutDec = await handler(pluginMutReq, ac.signal);
        expect(pluginMutDec.outcome).toBe('deny');
        expect(pluginMutDec.reason).toBe('main_session_offload_triggered');

        expect(attempts).toHaveLength(3);
        expect(onAsk).not.toHaveBeenCalled();

        // 4. Safe readonly tools, safe readonly shell, dispatch/tracking/orc config must be ALLOWED
        const allowedRequests: PermissionRequest[] = [
          { toolName: 'read_file', toolKind: 'read', input: { path: 'README.md' } },
          { toolName: 'bash', toolKind: 'execute', input: { command: 'git status' } },
          { toolName: 'mcp__orc__session_list', input: {} },
          { toolName: 'mcp__orc__session_dispatch', input: { prompt: 'fix bug' } },
          { toolName: 'mcp__orc__task_upsert', input: { title: 'check logs' } },
          { toolName: 'mcp__orc__orc_update_config', input: { reasoningEffort: 'low' } },
          { toolName: 'mcp__orc__orc_exec_command', input: { command: '$session list' } },
        ];
        for (const req of allowedRequests) {
          const dec = await handler(req, ac.signal);
          expect(dec.outcome, `expected allow for ${req.toolName}`).toBe('allow');
        }
        // Still only the original 3 write attempts
        expect(attempts).toHaveLength(3);
      });
    }
  });

  describe('SQLite v11 → v12 lossless migration & v12 CRUD', () => {
    function seedSyntheticV11Database(
      dbPath: string,
      uiPrefsJson = '{"workMode":"sage","reasoningEffort":"high","permissionMode":"auto","lastBoardTab":"todos","showTaskSidebar":false,"useWorktree":true}',
    ): void {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES (1,'2026-01-01'),(2,'2026-01-01'),(3,'2026-01-01'),(4,'2026-01-01'),(5,'2026-01-01'),(6,'2026-01-01'),(7,'2026-01-01'),(8,'2026-01-01'),(9,'2026-01-01'),(10,'2026-01-01'),(11,'2026-01-01');

        CREATE TABLE domains (
          id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, cwd TEXT NOT NULL,
          description TEXT, default_binding_json TEXT, is_active INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO domains VALUES ('dom_p','personal','Personal','/tmp/p',NULL,NULL,1,'2026-01-01','2026-01-01');

        CREATE TABLE providers (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, base_url TEXT,
          default_model TEXT, models_json TEXT NOT NULL DEFAULT '[]', auth_type TEXT NOT NULL DEFAULT 'api_key',
          secret_ref TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );

        CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      `);
      db.prepare("INSERT INTO settings VALUES ('ui_preferences', ?, '2026-12-01T00:00:00.000Z')").run(
        uiPrefsJson,
      );
      db.exec(`

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('chat', 'orchestrator', 'task_orchestrator', 'subtask', 'sage')),
          task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT, acp_session_id TEXT,
          cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO sessions VALUES ('ses_chat1','dom_p','chat',NULL,NULL,'Main chat',NULL,NULL,'/tmp/p','2026-12-01','2026-12-02');
        INSERT INTO sessions VALUES ('ses_sage1','dom_p','sage',NULL,NULL,'Main sage',NULL,'acp_1','/tmp/p','2026-12-02','2026-12-05');
        INSERT INTO sessions VALUES ('ses_t34','dom_p','task_orchestrator','tsk_34',NULL,'[P-34] Ship auth',NULL,'acp_34','/tmp/p','2026-12-03','2026-12-04');
        INSERT INTO sessions VALUES ('ses_sub1','dom_p','subtask','tsk_34','sub_1','Subtask S1',NULL,NULL,'/tmp/p','2026-12-03','2026-12-04');

        CREATE TABLE messages (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL, content TEXT NOT NULL, metadata_json TEXT, created_at TEXT NOT NULL
        );
        INSERT INTO messages VALUES ('msg_1','ses_t34','user','Build auth',NULL,'2026-12-03T01:00:00Z');
        INSERT INTO messages VALUES ('msg_2','ses_t34','assistant','Done!',NULL,'2026-12-03T01:05:00Z');

        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
          code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, problem TEXT NOT NULL,
          status TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'standard',
          policy_json TEXT NOT NULL, permission_mode TEXT, auto_created INTEGER NOT NULL DEFAULT 0,
          route_reason TEXT, verification_summary TEXT, cwd TEXT NOT NULL,
          origin_session_id TEXT, orchestrator_session_id TEXT NOT NULL, active_plan_version INTEGER,
          archived_at TEXT, owner_pid INTEGER, owner_token TEXT, heartbeat_at TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, worktree_json TEXT
        );
        INSERT INTO tasks VALUES (
          'tsk_34','dom_p','P-34','Ship auth','Implement JWT auth','verifying','complex',
          '{"workflowMode":"orchestrator","planGate":"required","verifyGate":"strict","preset":"epic"}',
          'auto',0,'$epic','tests passed','/tmp/p','ses_sage1','ses_t34',1,
          NULL,NULL,NULL,NULL,'2026-12-03','2026-12-04',NULL
        );

        CREATE TABLE task_plans (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          version INTEGER NOT NULL, markdown TEXT NOT NULL, sections_json TEXT NOT NULL,
          status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id, version)
        );
        INSERT INTO task_plans VALUES ('pln_1','tsk_34',1,'# Plan','{"goal":"Auth","assumptions":[],"steps":[],"verification":[]}','approved','2026-12-03');

        CREATE TABLE subtasks (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          key TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, acceptance TEXT NOT NULL,
          depends_on_json TEXT NOT NULL DEFAULT '[]', role_id TEXT, binding_json TEXT, status TEXT NOT NULL,
          session_id TEXT, summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]', error TEXT,
          attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_id, key)
        );
        INSERT INTO subtasks VALUES (
          'sub_1','tsk_34','T1','Write tests','Cover JWT','All pass','[]','fixer',NULL,'completed',
          'ses_sub1','Green','["tests/jwt.test.ts"]',NULL,1,'2026-12-03','2026-12-04','2026-12-03','2026-12-04'
        );

        CREATE TABLE task_todos (
          id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
          parent_id TEXT REFERENCES task_todos(id) ON DELETE CASCADE, position INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL, status TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO task_todos VALUES ('td_1','task','tsk_34',NULL,0,'Verify prod config','completed','checked','2026-12-03','2026-12-04');
        INSERT INTO task_todos VALUES ('td_2','task','tsk_34','td_1',0,'Double check env','pending',NULL,'2026-12-03','2026-12-04');
        INSERT INTO task_todos VALUES ('td_m','session','ses_sage1',NULL,0,'Main scratch item','in_progress',NULL,'2026-12-05','2026-12-05');

        CREATE TABLE runs (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          task_id TEXT, subtask_id TEXT, harness_kind TEXT NOT NULL, agent_ref TEXT NOT NULL,
          model TEXT, status TEXT NOT NULL, usage_json TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
        );
        INSERT INTO runs VALUES ('run_1','ses_t34','tsk_34',NULL,'acp','codex','gpt-5','completed',NULL,NULL,'2026-12-03','2026-12-04');

        CREATE TABLE run_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
        );
        INSERT INTO run_events(run_id,type,payload_json,created_at) VALUES ('run_1','text.delta','{"text":"ok"}','2026-12-03');

        CREATE TABLE task_checkpoints (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          version INTEGER NOT NULL, stage TEXT NOT NULL, confirmed_intent TEXT, criterion TEXT,
          decisions_json TEXT NOT NULL DEFAULT '[]', blockers_json TEXT NOT NULL DEFAULT '[]',
          next_action TEXT NOT NULL DEFAULT '', context_summary TEXT NOT NULL DEFAULT '',
          active_subtask_keys_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, UNIQUE(task_id, version)
        );
        INSERT INTO task_checkpoints VALUES ('cp_1','tsk_34',1,'verifying','JWT','green','[]','[]','ship','ready','["T1"]','2026-12-04');

        CREATE TABLE task_transitions (
          id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          from_status TEXT NOT NULL, to_status TEXT NOT NULL, reason TEXT, actor TEXT NOT NULL, created_at TEXT NOT NULL
        );
        INSERT INTO task_transitions(task_id,from_status,to_status,reason,actor,created_at)
        VALUES ('tsk_34','running','verifying','ready','orchestrator','2026-12-04');

        CREATE TABLE role_delegations (
          id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
          parent_session_id TEXT, task_id TEXT, role_id TEXT NOT NULL, mode TEXT NOT NULL,
          prompt TEXT NOT NULL, binding_label TEXT NOT NULL, status TEXT NOT NULL,
          result_summary TEXT, result_content TEXT, council_payload_json TEXT, error TEXT,
          duration_ms INTEGER, owner_pid INTEGER, owner_token TEXT, heartbeat_at TEXT,
          started_at TEXT NOT NULL, finished_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO role_delegations VALUES (
          'rd_1','dom_p','ses_t34','tsk_34','oracle','sync','check jwt','codex','completed',
          'ok','looks good',NULL,NULL,100,NULL,NULL,NULL,'2026-12-03','2026-12-03','2026-12-03','2026-12-03'
        );

        CREATE TABLE task_handoffs (
          id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, origin_session_id TEXT,
          task_status TEXT NOT NULL, outcome TEXT NOT NULL, headline TEXT NOT NULL,
          summary_markdown TEXT NOT NULL, artifacts_json TEXT NOT NULL DEFAULT '[]',
          follow_up_hint TEXT, quick_actions_json TEXT NOT NULL DEFAULT '[]',
          summary_source TEXT NOT NULL, delivery_state TEXT NOT NULL DEFAULT 'pending',
          digested_session_id TEXT, digested_message_id TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO task_handoffs VALUES (
          'ho_1','dom_p','tsk_34','ses_sage1','verifying','awaiting_action','Ready to verify',
          'All tests pass','["tests/jwt.test.ts"]','confirm','[]','heuristic','pending',
          NULL,NULL,1200,'2026-12-04','2026-12-04'
        );

        CREATE TABLE task_wrapups (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
          domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
          delivery_summary TEXT NOT NULL DEFAULT '', knowledge_added_json TEXT NOT NULL DEFAULT '[]',
          knowledge_corrected_json TEXT NOT NULL DEFAULT '[]', lessons_learned_json TEXT NOT NULL DEFAULT '[]',
          follow_ups_json TEXT NOT NULL DEFAULT '[]', external_sync_notes_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO task_wrapups VALUES (
          'wr_1','tsk_34','dom_p','Shipped JWT','[]','[]','[]',
          '[{"id":"fu1","title":"Add refresh token","category":"next_step","priority":"medium","status":"open","linkedTaskCode":"P-34"}]',
          '[]','2026-12-04','2026-12-04'
        );
      `);
      db.close();
    }

    it('migrates v11 DB losslessly with VACUUM backup, FK check, S-35 continuation, and orphan worker cleanup', () => {
      const dir = makeTempDir();
      const dbPath = path.join(dir, 'orc.db');
      seedSyntheticV11Database(dbPath);

      const store = new SqliteStore({ dbPath });
      try {
        expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(12);
        expect(fs.existsSync(`${dbPath}.bak-v11-to-v${LATEST_MIGRATION_VERSION}`)).toBe(true);

        // Foreign key check must be clean and legacy tables dropped
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        const tables = (
          store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name);
        expect(tables).not.toContain('tasks');
        expect(tables).not.toContain('subtasks');
        expect(tables).not.toContain('task_todos');
        expect(tables).toContain('work_sessions');
        expect(tables).toContain('session_tasks');

        // WorkSession migrated with preserved P-34 code & transcriptSessionId resolution
        const ws = store.getWorkSessionByRef('P-34');
        expect(ws).toBeDefined();
        expect(ws?.id).toBe('tsk_34');
        expect(ws?.status).toBe('waiting');
        expect(ws?.policy).toEqual({
          style: 'orchestrator',
          preset: 'epic',
          phaseGate: 'plan_approval',
          verificationMode: 'strict',
        });
        expect(store.getWorkSessionByRef('ses_t34')?.id).toBe('tsk_34');

        // Sessions kind remapped cleanly
        expect(store.getSession('ses_chat1')?.kind).toBe('main');
        expect(store.getSession('ses_sage1')?.kind).toBe('main');
        expect(store.getSession('ses_t34')?.kind).toBe('work');
        expect(store.getSession('ses_sub1')?.kind).toBe('task_worker');
        expect(store.listMessages('ses_t34')).toHaveLength(2);

        // Unified session_tasks contains both migrated subtask and hierarchical todos
        const wsTasks = store.listSessionTasks('work_session', 'tsk_34');
        expect(wsTasks).toHaveLength(3);
        const migratedSub = wsTasks.find((t) => t.key === 'T1');
        expect(migratedSub?.status).toBe('done');
        expect(migratedSub?.workerSessionId).toBe('ses_sub1');
        const childTodo = wsTasks.find((t) => t.id === 'td_2');
        expect(childTodo?.parentId).toBe('td_1');
        expect(store.listSessionTasks('main', 'ses_sage1')).toHaveLength(1);

        // Child tables, runs, run_events, role_delegations, wrapups preserved
        expect(store.getSessionPlan('tsk_34', 1)?.status).toBe('approved');
        expect(store.getLatestSessionCheckpoint('tsk_34')?.stage).toBe('waiting');
        expect(store.listWorkSessionTransitions('tsk_34')[0]?.actor).toBe('agent');
        expect(store.listSessionHandoffs({ domainId: 'dom_p' })[0]?.sessionCode).toBe('P-34');
        expect(store.listRuns({ workSessionId: 'tsk_34' })[0]?.id).toBe('run_1');
        expect(store.listRunEvents('run_1')).toHaveLength(1);
        expect(store.listRoleDelegations({ workSessionId: 'tsk_34' })[0]?.id).toBe('rd_1');
        const wrapup = store.getSessionWrapup('tsk_34');
        expect(wrapup?.followUps[0]?.linkedSessionCode).toBe('P-34');

        // UI preferences migrated
        const prefs = store.getSetting<Record<string, unknown>>('ui_preferences');
        expect(prefs?.['defaultSessionStyle']).toBe('sage');
        expect(prefs?.['mainReasoningEffort']).toBe(DEFAULT_UI_PREFERENCES.mainReasoningEffort);
        expect(prefs?.['lastBoardTab']).toBe('tasks');
        expect(prefs?.['showSessionSidebar']).toBe(false);

        // Next WorkSession continues seamlessly at S-35
        const nextWs = store.createWorkSession({
          domainId: 'dom_p',
          title: 'New v0.2 session',
          goal: 'Verify numbering',
          cwd: '/tmp/p',
        });
        expect(nextWs.code).toBe('S-35');

        // Deleting a SessionTask with worker_session_id cleans up its orphan task_worker session
        expect(store.deleteSessionTask('sub_1')).toBe(true);
        expect(store.getSession('ses_sub1')).toBeUndefined();
      } finally {
        store.close();
      }
    });

    it('defaults ui_preferences.defaultSessionStyle to sage when legacy v11 only sets workMode="orchestrator", while preserving explicit defaultSessionStyle', () => {
      const legacyDir = makeTempDir();
      const legacyDbPath = path.join(legacyDir, 'orc.db');
      seedSyntheticV11Database(
        legacyDbPath,
        '{"workMode":"orchestrator","reasoningEffort":"medium"}',
      );
      const legacyStore = new SqliteStore({ dbPath: legacyDbPath });
      try {
        const prefs = legacyStore.getSetting<Record<string, unknown>>('ui_preferences');
        expect(prefs?.['defaultSessionStyle']).toBe('sage');
      } finally {
        legacyStore.close();
      }

      const explicitDir = makeTempDir();
      const explicitDbPath = path.join(explicitDir, 'orc.db');
      seedSyntheticV11Database(
        explicitDbPath,
        '{"defaultSessionStyle":"orchestrator","workMode":"sage"}',
      );
      const explicitStore = new SqliteStore({ dbPath: explicitDbPath });
      try {
        const prefs = explicitStore.getSetting<Record<string, unknown>>('ui_preferences');
        expect(prefs?.['defaultSessionStyle']).toBe('orchestrator');
      } finally {
        explicitStore.close();
      }
    });

    it('starts fresh v12 DB work sessions at S-1', () => {
      const store = new SqliteStore({ dbPath: ':memory:' });
      try {
        const domain = store.getActiveDomain();
        const ws1 = store.createWorkSession({
          domainId: domain.id,
          title: 'First',
          goal: 'Goal 1',
          cwd: domain.defaultCwd ?? '/tmp/fresh',
        });
        const ws2 = store.createWorkSession({
          domainId: domain.id,
          title: 'Second',
          goal: 'Goal 2',
          cwd: domain.defaultCwd ?? '/tmp/fresh',
        });
        expect(ws1.code).toBe('S-1');
        expect(ws2.code).toBe('S-2');
      } finally {
        store.close();
      }
    });
  });
});

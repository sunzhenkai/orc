/**
 * SQLite schema migrations (v1..latest) extracted from sqlite-store.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_UI_PREFERENCES,
  clampMainOffloadElapsedMs,
  clampMainOffloadSteps,
  isMainReasoningEffort,
  normalizePermissionMode,
  normalizeSessionStyle,
  normalizeStoredWorkSessionPolicy,
  type AgentBinding,
  type BoardTab,
  type UiPreferences,
} from '../../domain/types.js';

function nowIso(): string {
  return new Date().toISOString();
}

const LEGACY_V4_MEDIUM_POLICY_JSON = JSON.stringify({
  planMode: 'light',
  executionMode: 'direct',
  verificationMode: 'strict',
});

const LEGACY_V4_COMPLEX_POLICY_JSON = JSON.stringify({
  planMode: 'formal',
  executionMode: 'dag',
  verificationMode: 'strict',
  requireExplore: true,
});

const STATUS_TO_V12_SQL = (col: string): string => `
  CASE ${col}
    WHEN 'active' THEN 'active'
    WHEN 'waiting' THEN 'waiting'
    WHEN 'paused' THEN 'paused'
    WHEN 'blocked' THEN 'blocked'
    WHEN 'done' THEN 'done'
    WHEN 'failed' THEN 'failed'
    WHEN 'cancelled' THEN 'cancelled'
    WHEN 'plan_ready' THEN 'waiting'
    WHEN 'plan_review' THEN 'waiting'
    WHEN 'verifying' THEN 'waiting'
    WHEN 'completed' THEN 'done'
    ELSE 'active'
  END
`;

export const MIGRATIONS: readonly {
  readonly version: number;
  readonly disableForeignKeys?: boolean;
  readonly skipIfColumnExists?: { readonly table: string; readonly column: string };
  readonly ensureColumns?: readonly {
    readonly table: string;
    readonly column: string;
    readonly definition: string;
  }[];
  readonly sql: string;
  readonly afterSql?: (db: DatabaseSync) => void;
}[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS domains (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        default_cwd TEXT,
        system_prompt TEXT,
        default_binding_json TEXT,
        allowed_providers_json TEXT,
        env_passthrough_json TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('openai-compatible', 'anthropic')),
        base_url TEXT NOT NULL,
        api_key_env TEXT,
        secret_ref TEXT,
        default_model TEXT NOT NULL,
        models_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'task_orchestrator', 'subtask')),
        task_id TEXT,
        subtask_id TEXT,
        title TEXT NOT NULL,
        binding_json TEXT,
        acp_session_id TEXT,
        cwd TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_domain ON sessions(domain_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        thinking TEXT,
        tool_calls_json TEXT,
        usage_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        code TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        problem TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft','planning','plan_ready','approved','running','paused','completed','failed','cancelled')),
        cwd TEXT NOT NULL,
        origin_session_id TEXT,
        orchestrator_session_id TEXT NOT NULL,
        active_plan_version INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_domain ON tasks(domain_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS task_plans (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        markdown TEXT NOT NULL,
        sections_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'superseded')),
        created_at TEXT NOT NULL,
        UNIQUE(task_id, version)
      );

      CREATE TABLE IF NOT EXISTS subtasks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        acceptance TEXT NOT NULL DEFAULT '',
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        binding_json TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending','ready','running','waiting_approval','completed','failed','skipped')),
        session_id TEXT NOT NULL,
        summary TEXT,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(task_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_subtasks_task ON subtasks(task_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        task_id TEXT,
        subtask_id TEXT,
        harness_kind TEXT NOT NULL CHECK (harness_kind IN ('native', 'pi', 'acp')),
        agent_ref TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
        usage_json TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id, id ASC);
    `,
  },
  {
    version: 2,
    disableForeignKeys: true,
    sql: `
      CREATE TABLE sessions_v2 (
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
      INSERT INTO sessions_v2 (
        id, domain_id, kind, task_id, subtask_id, title, binding_json, acp_session_id, cwd, created_at, updated_at
      )
      SELECT id, domain_id, kind, task_id, subtask_id, title, binding_json, acp_session_id, cwd, created_at, updated_at
      FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v2 RENAME TO sessions;
      CREATE INDEX IF NOT EXISTS idx_sessions_domain ON sessions(domain_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS task_todos (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('task', 'session')),
        scope_id TEXT NOT NULL,
        parent_id TEXT REFERENCES task_todos(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'blocked', 'cancelled')),
        note TEXT,
        owner_subtask_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_todos_scope ON task_todos(scope_type, scope_id, position ASC);
      CREATE INDEX IF NOT EXISTS idx_task_todos_parent ON task_todos(parent_id, position ASC);

      CREATE TABLE IF NOT EXISTS task_checkpoints (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        stage TEXT NOT NULL,
        confirmed_intent TEXT,
        criterion TEXT,
        decisions_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        next_action TEXT NOT NULL DEFAULT '',
        context_summary TEXT NOT NULL DEFAULT '',
        active_subtask_keys_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(task_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_task_checkpoints_task ON task_checkpoints(task_id, version DESC);
    `,
  },
  {
    version: 3,
    ensureColumns: [{ table: 'subtasks', column: 'role_id', definition: 'TEXT' }],
    sql: `
      CREATE TABLE IF NOT EXISTS role_delegations (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        parent_session_id TEXT,
        task_id TEXT,
        role_id TEXT NOT NULL CHECK (role_id IN ('orchestrator','explorer','oracle','council','designer','fixer')),
        mode TEXT NOT NULL CHECK (mode IN ('sync','background','direct','council')),
        prompt TEXT NOT NULL,
        binding_label TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
        result_summary TEXT,
        result_content TEXT,
        council_payload_json TEXT,
        error TEXT,
        duration_ms INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_role_delegations_domain ON role_delegations(domain_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_role_delegations_task ON role_delegations(task_id, created_at DESC);
    `,
  },
  {
    version: 4,
    disableForeignKeys: true,
    sql: `
      CREATE TABLE tasks_v4 (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        code TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        problem TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft','exploring','planning','plan_ready','approved','running','verifying','paused','blocked','completed','failed','cancelled')),
        tier TEXT NOT NULL DEFAULT 'medium' CHECK (tier IN ('simple','medium','complex')),
        policy_json TEXT NOT NULL DEFAULT '${LEGACY_V4_MEDIUM_POLICY_JSON}',
        auto_created INTEGER NOT NULL DEFAULT 0,
        route_reason TEXT,
        verification_summary TEXT,
        cwd TEXT NOT NULL,
        origin_session_id TEXT,
        orchestrator_session_id TEXT NOT NULL,
        active_plan_version INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO tasks_v4 (
        id, domain_id, code, title, problem, status, tier, policy_json,
        auto_created, route_reason, verification_summary,
        cwd, origin_session_id, orchestrator_session_id, active_plan_version,
        created_at, updated_at
      )
      SELECT
        t.id,
        t.domain_id,
        t.code,
        t.title,
        t.problem,
        t.status,
        CASE
          WHEN t.active_plan_version IS NOT NULL
            OR EXISTS (SELECT 1 FROM subtasks s WHERE s.task_id = t.id)
          THEN 'complex'
          ELSE 'medium'
        END,
        CASE
          WHEN t.active_plan_version IS NOT NULL
            OR EXISTS (SELECT 1 FROM subtasks s WHERE s.task_id = t.id)
          THEN '${LEGACY_V4_COMPLEX_POLICY_JSON}'
          ELSE '${LEGACY_V4_MEDIUM_POLICY_JSON}'
        END,
        0,
        NULL,
        NULL,
        t.cwd,
        t.origin_session_id,
        t.orchestrator_session_id,
        t.active_plan_version,
        t.created_at,
        t.updated_at
      FROM tasks t;

      DROP TABLE tasks;
      ALTER TABLE tasks_v4 RENAME TO tasks;
      CREATE INDEX IF NOT EXISTS idx_tasks_domain ON tasks(domain_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS task_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        from_status TEXT NOT NULL,
        to_status TEXT NOT NULL,
        from_tier TEXT NOT NULL,
        to_tier TEXT NOT NULL,
        reason TEXT,
        actor TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_transitions_task ON task_transitions(task_id, id ASC);
    `,
  },
  {
    version: 5,
    skipIfColumnExists: { table: 'tasks', column: 'permission_mode' },
    sql: `
      ALTER TABLE tasks ADD COLUMN permission_mode TEXT CHECK (
        permission_mode IS NULL OR permission_mode IN ('readonly', 'ask', 'auto')
      );
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS task_handoffs (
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
      CREATE INDEX IF NOT EXISTS idx_task_handoffs_domain_state ON task_handoffs(domain_id, delivery_state, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_task_handoffs_task ON task_handoffs(task_id, created_at DESC);
    `,
  },
  {
    version: 7,
    skipIfColumnExists: { table: 'task_handoffs', column: 'quick_actions_json' },
    sql: `
      ALTER TABLE task_handoffs ADD COLUMN quick_actions_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 8,
    skipIfColumnExists: { table: 'tasks', column: 'archived_at' },
    sql: `
      ALTER TABLE tasks ADD COLUMN archived_at TEXT;
      CREATE INDEX IF NOT EXISTS idx_tasks_domain_archived ON tasks(domain_id, archived_at DESC, updated_at DESC);
    `,
  },
  {
    version: 9,
    ensureColumns: [
      { table: 'tasks', column: 'owner_pid', definition: 'INTEGER' },
      { table: 'tasks', column: 'owner_token', definition: 'TEXT' },
      { table: 'tasks', column: 'heartbeat_at', definition: 'TEXT' },
      { table: 'role_delegations', column: 'owner_pid', definition: 'INTEGER' },
      { table: 'role_delegations', column: 'owner_token', definition: 'TEXT' },
      { table: 'role_delegations', column: 'heartbeat_at', definition: 'TEXT' },
    ],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_tasks_owner_token ON tasks(owner_token);
      CREATE INDEX IF NOT EXISTS idx_role_delegations_owner_token ON role_delegations(owner_token);
    `,
  },
  {
    version: 10,
    disableForeignKeys: true,
    sql: `
      CREATE TABLE sessions_v10 (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'orchestrator', 'sage', 'task_orchestrator', 'subtask')),
        task_id TEXT,
        subtask_id TEXT,
        title TEXT NOT NULL,
        binding_json TEXT,
        acp_session_id TEXT,
        cwd TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO sessions_v10 (
        id, domain_id, kind, task_id, subtask_id, title, binding_json, acp_session_id, cwd, created_at, updated_at
      )
      SELECT id, domain_id, kind, task_id, subtask_id, title, binding_json, acp_session_id, cwd, created_at, updated_at
      FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v10 RENAME TO sessions;
      CREATE INDEX IF NOT EXISTS idx_sessions_domain ON sessions(domain_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS task_wrapups (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        delivery_summary TEXT NOT NULL DEFAULT '',
        knowledge_added_json TEXT NOT NULL DEFAULT '[]',
        knowledge_corrected_json TEXT NOT NULL DEFAULT '[]',
        lessons_learned_json TEXT NOT NULL DEFAULT '[]',
        follow_ups_json TEXT NOT NULL DEFAULT '[]',
        external_sync_notes_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_wrapups_domain ON task_wrapups(domain_id, updated_at DESC);
    `,
  },
  {
    version: 11,
    ensureColumns: [{ table: 'tasks', column: 'worktree_json', definition: 'TEXT' }],
    sql: '',
  },
  {
    version: 12,
    disableForeignKeys: true,
    sql: `
      -- 1. Rebuild sessions with 3-layer kinds ('main' | 'work' | 'task_worker')
      CREATE TABLE sessions_v12 (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('main', 'work', 'task_worker')),
        work_session_id TEXT,
        session_task_id TEXT,
        title TEXT NOT NULL,
        binding_json TEXT,
        acp_session_id TEXT,
        cwd TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO sessions_v12 (
        id, domain_id, kind, work_session_id, session_task_id, title, binding_json, acp_session_id, cwd, created_at, updated_at
      )
      SELECT
        id,
        domain_id,
        CASE
          WHEN kind IN ('chat', 'orchestrator', 'sage') THEN 'main'
          WHEN kind = 'task_orchestrator' THEN 'work'
          WHEN kind = 'subtask' THEN 'task_worker'
          ELSE 'main'
        END,
        CASE WHEN kind IN ('task_orchestrator', 'subtask') THEN task_id ELSE NULL END,
        subtask_id,
        title,
        binding_json,
        acp_session_id,
        cwd,
        created_at,
        updated_at
      FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v12 RENAME TO sessions;
      CREATE INDEX IF NOT EXISTS idx_sessions_domain ON sessions(domain_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_work ON sessions(work_session_id);

      -- 2. Create work_sessions (Layer 2, migrated losslessly from legacy tasks)
      CREATE TABLE work_sessions (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        code TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'paused', 'blocked', 'done', 'failed', 'cancelled')),
        policy_json TEXT NOT NULL,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('readonly', 'ask', 'auto')),
        auto_created INTEGER NOT NULL DEFAULT 0,
        route_reason TEXT,
        verification_summary TEXT,
        cwd TEXT NOT NULL,
        worktree_json TEXT,
        origin_session_id TEXT,
        transcript_session_id TEXT NOT NULL,
        active_plan_version INTEGER,
        archived_at TEXT,
        owner_pid INTEGER,
        owner_token TEXT,
        heartbeat_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO work_sessions (
        id, domain_id, code, title, goal, status, policy_json, permission_mode,
        auto_created, route_reason, verification_summary, cwd, worktree_json,
        origin_session_id, transcript_session_id, active_plan_version, archived_at,
        owner_pid, owner_token, heartbeat_at, created_at, updated_at
      )
      SELECT
        id,
        domain_id,
        code,
        title,
        problem,
        ${STATUS_TO_V12_SQL('status')},
        CASE
          WHEN json_valid(policy_json) AND json_extract(policy_json, '$.style') IS NULL
            THEN json_set(policy_json, '$.style', 'orchestrator')
          ELSE policy_json
        END,
        permission_mode,
        auto_created,
        route_reason,
        verification_summary,
        cwd,
        worktree_json,
        origin_session_id,
        orchestrator_session_id,
        active_plan_version,
        archived_at,
        owner_pid,
        owner_token,
        heartbeat_at,
        created_at,
        updated_at
      FROM tasks;
      CREATE INDEX IF NOT EXISTS idx_work_sessions_domain ON work_sessions(domain_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_work_sessions_domain_archived ON work_sessions(domain_id, archived_at DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_work_sessions_owner_token ON work_sessions(owner_token);
      CREATE INDEX IF NOT EXISTS idx_work_sessions_transcript ON work_sessions(transcript_session_id);

      -- 3. Create session_tasks (Layer 3, unifying legacy subtasks + task_todos)
      CREATE TABLE session_tasks (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('work_session', 'main')),
        scope_id TEXT NOT NULL,
        key TEXT,
        parent_id TEXT REFERENCES session_tasks(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        objective TEXT NOT NULL DEFAULT '',
        acceptance TEXT NOT NULL DEFAULT '',
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        role_id TEXT,
        binding_json TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'waiting_approval', 'done', 'failed', 'blocked', 'cancelled', 'skipped')),
        worker_session_id TEXT,
        note TEXT,
        summary TEXT,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO session_tasks (
        id, scope_type, scope_id, key, parent_id, position, title, objective, acceptance,
        depends_on_json, role_id, binding_json, status, worker_session_id, note,
        summary, artifacts_json, error, attempts, started_at, finished_at, created_at, updated_at
      )
      SELECT
        id,
        'work_session',
        task_id,
        key,
        NULL,
        0,
        title,
        objective,
        acceptance,
        depends_on_json,
        role_id,
        binding_json,
        CASE status
          WHEN 'pending' THEN 'pending'
          WHEN 'ready' THEN 'pending'
          WHEN 'running' THEN 'in_progress'
          WHEN 'waiting_approval' THEN 'waiting_approval'
          WHEN 'completed' THEN 'done'
          WHEN 'failed' THEN 'failed'
          WHEN 'skipped' THEN 'skipped'
          ELSE 'pending'
        END,
        session_id,
        NULL,
        summary,
        artifacts_json,
        error,
        attempts,
        started_at,
        finished_at,
        created_at,
        updated_at
      FROM subtasks;

      INSERT INTO session_tasks (
        id, scope_type, scope_id, key, parent_id, position, title, objective, acceptance,
        depends_on_json, role_id, binding_json, status, worker_session_id, note,
        summary, artifacts_json, error, attempts, started_at, finished_at, created_at, updated_at
      )
      SELECT
        id,
        CASE scope_type WHEN 'task' THEN 'work_session' ELSE 'main' END,
        scope_id,
        NULL,
        parent_id,
        position,
        title,
        '',
        '',
        '[]',
        NULL,
        NULL,
        CASE status WHEN 'completed' THEN 'done' ELSE status END,
        NULL,
        note,
        NULL,
        '[]',
        NULL,
        0,
        NULL,
        NULL,
        created_at,
        updated_at
      FROM task_todos;
      CREATE INDEX IF NOT EXISTS idx_session_tasks_scope ON session_tasks(scope_type, scope_id, position ASC);
      CREATE INDEX IF NOT EXISTS idx_session_tasks_parent ON session_tasks(parent_id, position ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_tasks_scope_key ON session_tasks(scope_type, scope_id, key) WHERE key IS NOT NULL;

      -- 4. Child tables bound to work_sessions(id)
      CREATE TABLE session_plans (
        id TEXT PRIMARY KEY,
        work_session_id TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        markdown TEXT NOT NULL,
        sections_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'superseded')),
        created_at TEXT NOT NULL,
        UNIQUE(work_session_id, version)
      );
      INSERT INTO session_plans (id, work_session_id, version, markdown, sections_json, status, created_at)
      SELECT id, task_id, version, markdown, sections_json, status, created_at FROM task_plans;

      CREATE TABLE session_checkpoints (
        id TEXT PRIMARY KEY,
        work_session_id TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('active', 'waiting', 'paused', 'blocked', 'done', 'failed', 'cancelled')),
        confirmed_intent TEXT,
        criterion TEXT,
        decisions_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        next_action TEXT NOT NULL DEFAULT '',
        context_summary TEXT NOT NULL DEFAULT '',
        active_task_keys_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(work_session_id, version)
      );
      INSERT INTO session_checkpoints (
        id, work_session_id, version, stage, confirmed_intent, criterion,
        decisions_json, blockers_json, next_action, context_summary, active_task_keys_json, created_at
      )
      SELECT
        id, task_id, version, ${STATUS_TO_V12_SQL('stage')}, confirmed_intent, criterion,
        decisions_json, blockers_json, next_action, context_summary, active_subtask_keys_json, created_at
      FROM task_checkpoints;
      CREATE INDEX IF NOT EXISTS idx_session_checkpoints_ws ON session_checkpoints(work_session_id, version DESC);

      CREATE TABLE session_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_session_id TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
        from_status TEXT NOT NULL,
        to_status TEXT NOT NULL,
        reason TEXT,
        actor TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL
      );
      INSERT INTO session_transitions (id, work_session_id, from_status, to_status, reason, actor, created_at)
      SELECT
        id,
        task_id,
        ${STATUS_TO_V12_SQL('from_status')},
        ${STATUS_TO_V12_SQL('to_status')},
        reason,
        CASE actor
          WHEN 'orchestrator' THEN 'agent'
          WHEN 'auto_tracker' THEN 'main_guard'
          ELSE actor
        END,
        created_at
      FROM task_transitions;
      CREATE INDEX IF NOT EXISTS idx_session_transitions_ws ON session_transitions(work_session_id, id ASC);

      CREATE TABLE session_handoffs (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        work_session_id TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
        origin_session_id TEXT,
        work_session_status TEXT NOT NULL CHECK (work_session_status IN ('active', 'waiting', 'paused', 'blocked', 'done', 'failed', 'cancelled')),
        outcome TEXT NOT NULL CHECK (outcome IN ('awaiting_action', 'done', 'failed', 'blocked')),
        headline TEXT NOT NULL,
        summary_markdown TEXT NOT NULL,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        follow_up_hint TEXT,
        quick_actions_json TEXT NOT NULL DEFAULT '[]',
        summary_source TEXT NOT NULL CHECK (summary_source IN ('llm', 'heuristic')),
        delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'digested', 'dismissed', 'superseded')),
        digested_session_id TEXT,
        digested_message_id TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO session_handoffs (
        id, domain_id, work_session_id, origin_session_id, work_session_status, outcome,
        headline, summary_markdown, artifacts_json, follow_up_hint, quick_actions_json,
        summary_source, delivery_state, digested_session_id, digested_message_id,
        duration_ms, created_at, updated_at
      )
      SELECT
        id,
        domain_id,
        task_id,
        origin_session_id,
        ${STATUS_TO_V12_SQL('task_status')},
        CASE outcome WHEN 'completed' THEN 'done' ELSE outcome END,
        headline,
        summary_markdown,
        artifacts_json,
        follow_up_hint,
        quick_actions_json,
        summary_source,
        delivery_state,
        digested_session_id,
        digested_message_id,
        duration_ms,
        created_at,
        updated_at
      FROM task_handoffs;
      CREATE INDEX IF NOT EXISTS idx_session_handoffs_domain_state ON session_handoffs(domain_id, delivery_state, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_handoffs_ws ON session_handoffs(work_session_id, created_at DESC);

      CREATE TABLE session_wrapups (
        id TEXT PRIMARY KEY,
        work_session_id TEXT NOT NULL UNIQUE REFERENCES work_sessions(id) ON DELETE CASCADE,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        delivery_summary TEXT NOT NULL DEFAULT '',
        knowledge_added_json TEXT NOT NULL DEFAULT '[]',
        knowledge_corrected_json TEXT NOT NULL DEFAULT '[]',
        lessons_learned_json TEXT NOT NULL DEFAULT '[]',
        follow_ups_json TEXT NOT NULL DEFAULT '[]',
        external_sync_notes_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO session_wrapups (
        id, work_session_id, domain_id, delivery_summary,
        knowledge_added_json, knowledge_corrected_json, lessons_learned_json,
        follow_ups_json, external_sync_notes_json, created_at, updated_at
      )
      SELECT
        id, task_id, domain_id, delivery_summary,
        knowledge_added_json, knowledge_corrected_json, lessons_learned_json,
        follow_ups_json, external_sync_notes_json, created_at, updated_at
      FROM task_wrapups;
      CREATE INDEX IF NOT EXISTS idx_session_wrapups_domain ON session_wrapups(domain_id, updated_at DESC);

      -- 5. Rebuild runs and role_delegations with v12 column names (preserving all IDs for run_events FK)
      CREATE TABLE runs_v12 (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        work_session_id TEXT,
        session_task_id TEXT,
        harness_kind TEXT NOT NULL CHECK (harness_kind IN ('native', 'pi', 'acp')),
        agent_ref TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
        usage_json TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      INSERT INTO runs_v12 (
        id, session_id, work_session_id, session_task_id, harness_kind, agent_ref, model, status, usage_json, error, started_at, finished_at
      )
      SELECT id, session_id, task_id, subtask_id, harness_kind, agent_ref, model, status, usage_json, error, started_at, finished_at
      FROM runs;
      DROP TABLE runs;
      ALTER TABLE runs_v12 RENAME TO runs;
      CREATE INDEX IF NOT EXISTS idx_runs_ws ON runs(work_session_id, started_at DESC);

      CREATE TABLE role_delegations_v12 (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        parent_session_id TEXT,
        work_session_id TEXT,
        role_id TEXT NOT NULL CHECK (role_id IN ('orchestrator','explorer','oracle','council','designer','fixer')),
        mode TEXT NOT NULL CHECK (mode IN ('sync','background','direct','council')),
        prompt TEXT NOT NULL,
        binding_label TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
        result_summary TEXT,
        result_content TEXT,
        council_payload_json TEXT,
        error TEXT,
        duration_ms INTEGER,
        owner_pid INTEGER,
        owner_token TEXT,
        heartbeat_at TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO role_delegations_v12 (
        id, domain_id, parent_session_id, work_session_id, role_id, mode, prompt, binding_label,
        status, result_summary, result_content, council_payload_json, error, duration_ms,
        owner_pid, owner_token, heartbeat_at, started_at, finished_at, created_at, updated_at
      )
      SELECT
        id, domain_id, parent_session_id, task_id, role_id, mode, prompt, binding_label,
        status, result_summary, result_content, council_payload_json, error, duration_ms,
        owner_pid, owner_token, heartbeat_at, started_at, finished_at, created_at, updated_at
      FROM role_delegations;
      DROP TABLE role_delegations;
      ALTER TABLE role_delegations_v12 RENAME TO role_delegations;
      CREATE INDEX IF NOT EXISTS idx_role_delegations_domain ON role_delegations(domain_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_role_delegations_ws ON role_delegations(work_session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_role_delegations_owner_token ON role_delegations(owner_token);

      -- 6. Drop superseded legacy tables
      DROP TABLE task_wrapups;
      DROP TABLE task_handoffs;
      DROP TABLE task_transitions;
      DROP TABLE task_checkpoints;
      DROP TABLE task_todos;
      DROP TABLE subtasks;
      DROP TABLE task_plans;
      DROP TABLE tasks;
    `,
    afterSql(db) {
      // Normalize policy_json on migrated work_sessions
      const wsRows = db
        .prepare('SELECT id, policy_json FROM work_sessions')
        .all() as Array<{ id: string; policy_json: string }>;
      const updWs = db.prepare('UPDATE work_sessions SET policy_json = ? WHERE id = ?');
      for (const row of wsRows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.policy_json);
        } catch {
          parsed = undefined;
        }
        const normalized = normalizeStoredWorkSessionPolicy(parsed);
        updWs.run(JSON.stringify(normalized), row.id);
      }

      // Normalize follow_ups_json.linkedTaskCode -> linkedSessionCode on migrated session_wrapups
      const wrpRows = db
        .prepare('SELECT id, follow_ups_json FROM session_wrapups')
        .all() as Array<{ id: string; follow_ups_json: string }>;
      const updWrp = db.prepare('UPDATE session_wrapups SET follow_ups_json = ? WHERE id = ?');
      for (const row of wrpRows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.follow_ups_json);
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;
        let changed = false;
        const next = parsed.map((item) => {
          if (!item || typeof item !== 'object') return item;
          const rec = { ...(item as Record<string, unknown>) };
          if (typeof rec['linkedTaskCode'] === 'string' && !rec['linkedSessionCode']) {
            rec['linkedSessionCode'] = rec['linkedTaskCode'];
            delete rec['linkedTaskCode'];
            changed = true;
          }
          return rec;
        });
        if (changed) {
          updWrp.run(JSON.stringify(next), row.id);
        }
      }

      // Migrate settings.ui_preferences cleanly to v12 shape
      const prefRow = db
        .prepare("SELECT value_json FROM settings WHERE key = 'ui_preferences'")
        .get() as { value_json?: string } | undefined;
      if (prefRow?.value_json) {
        try {
          const raw = JSON.parse(prefRow.value_json) as Record<string, unknown>;
          const style =
            normalizeSessionStyle(raw['defaultSessionStyle']) ??
            DEFAULT_UI_PREFERENCES.defaultSessionStyle;
          const rawTab = typeof raw['lastBoardTab'] === 'string' ? raw['lastBoardTab'] : '';
          const lastBoardTab: BoardTab =
            rawTab === 'archive'
              ? 'archive'
              : rawTab === 'todos' || rawTab === 'workers' || rawTab === 'tasks'
                ? 'tasks'
                : 'sessions';
          const showSessionSidebar =
            typeof raw['showSessionSidebar'] === 'boolean'
              ? raw['showSessionSidebar']
              : typeof raw['showTaskSidebar'] === 'boolean'
                ? raw['showTaskSidebar']
                : DEFAULT_UI_PREFERENCES.showSessionSidebar;
          const migrated: Partial<UiPreferences> = {
            ...DEFAULT_UI_PREFERENCES,
            ...(typeof raw['reasoningEffort'] === 'string'
              ? { reasoningEffort: raw['reasoningEffort'] as UiPreferences['reasoningEffort'] }
              : {}),
            mainReasoningEffort: isMainReasoningEffort(raw['mainReasoningEffort'])
              ? raw['mainReasoningEffort']
              : DEFAULT_UI_PREFERENCES.mainReasoningEffort,
            ...(raw['mainBinding'] && typeof raw['mainBinding'] === 'object'
              ? { mainBinding: raw['mainBinding'] as AgentBinding }
              : {}),
            mainOffloadMaxReadonlySteps: clampMainOffloadSteps(
              raw['mainOffloadMaxReadonlySteps'],
              DEFAULT_UI_PREFERENCES.mainOffloadMaxReadonlySteps,
            ),
            mainOffloadMaxElapsedMs: clampMainOffloadElapsedMs(
              raw['mainOffloadMaxElapsedMs'],
              DEFAULT_UI_PREFERENCES.mainOffloadMaxElapsedMs,
            ),
            ...(normalizePermissionMode(raw['permissionMode'])
              ? { permissionMode: normalizePermissionMode(raw['permissionMode'])! }
              : {}),
            ...(typeof raw['dangerGuard'] === 'boolean' ? { dangerGuard: raw['dangerGuard'] } : {}),
            ...(typeof raw['useWorktree'] === 'boolean' ? { useWorktree: raw['useWorktree'] } : {}),
            ...(typeof raw['outputMode'] === 'string'
              ? { outputMode: raw['outputMode'] as UiPreferences['outputMode'] }
              : {}),
            ...(typeof raw['language'] === 'string'
              ? { language: raw['language'] as UiPreferences['language'] }
              : {}),
            ...(typeof raw['injectWorkspaceContext'] === 'boolean'
              ? { injectWorkspaceContext: raw['injectWorkspaceContext'] }
              : {}),
            ...(typeof raw['expandDetails'] === 'boolean'
              ? { expandDetails: raw['expandDetails'] }
              : {}),
            ...(typeof raw['activeProviderId'] === 'string'
              ? { activeProviderId: raw['activeProviderId'] }
              : {}),
            ...(raw['llmHarnessKind'] === 'native' || raw['llmHarnessKind'] === 'pi'
              ? { llmHarnessKind: raw['llmHarnessKind'] }
              : {}),
            defaultSessionStyle: style,
            lastBoardTab,
            showSessionSidebar,
          };
          db.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE key = 'ui_preferences'").run(
            JSON.stringify(migrated),
            nowIso(),
          );
        } catch {
          // Leave malformed setting intact rather than aborting migration
        }
      }
    },
  },
  {
    version: 13,
    sql: `
      CREATE TABLE IF NOT EXISTS decision_logs (
        id TEXT PRIMARY KEY,
        domain_id TEXT REFERENCES domains(id) ON DELETE CASCADE,
        work_session_id TEXT REFERENCES work_sessions(id) ON DELETE SET NULL,
        session_id TEXT,
        scenario TEXT NOT NULL CHECK (scenario IN ('main_route', 'main_offload', 'handoff_distill', 'task_health', 'danger_guard')),
        source TEXT NOT NULL CHECK (source IN ('fast_path', 'decision_llm', 'inherited_agent', 'fallback')),
        binding_label TEXT,
        model TEXT,
        confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
        decision_json TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        signals_json TEXT NOT NULL DEFAULT '[]',
        latency_ms INTEGER NOT NULL DEFAULT 0,
        fallback_reason TEXT,
        feedback TEXT CHECK (feedback IS NULL OR feedback IN ('confirmed', 'overridden', 'false_positive', 'false_negative')),
        feedback_note TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_decision_logs_created ON decision_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_decision_logs_domain_scenario ON decision_logs(domain_id, scenario, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_decision_logs_session ON decision_logs(session_id, created_at DESC);
    `,
  },
  {
    version: 14,
    disableForeignKeys: true,
    sql: `
      CREATE TABLE role_delegations_v14 (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        parent_session_id TEXT,
        work_session_id TEXT,
        role_id TEXT NOT NULL CHECK (length(trim(role_id)) > 0),
        mode TEXT NOT NULL CHECK (mode IN ('sync','background','direct','council')),
        prompt TEXT NOT NULL,
        binding_label TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
        result_summary TEXT,
        result_content TEXT,
        council_payload_json TEXT,
        error TEXT,
        duration_ms INTEGER,
        owner_pid INTEGER,
        owner_token TEXT,
        heartbeat_at TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO role_delegations_v14 (
        id, domain_id, parent_session_id, work_session_id, role_id, mode, prompt, binding_label,
        status, result_summary, result_content, council_payload_json, error, duration_ms,
        owner_pid, owner_token, heartbeat_at, started_at, finished_at, created_at, updated_at
      )
      SELECT
        id, domain_id, parent_session_id, work_session_id, role_id, mode, prompt, binding_label,
        status, result_summary, result_content, council_payload_json, error, duration_ms,
        owner_pid, owner_token, heartbeat_at, started_at, finished_at, created_at, updated_at
      FROM role_delegations;
      DROP TABLE role_delegations;
      ALTER TABLE role_delegations_v14 RENAME TO role_delegations;
      CREATE INDEX IF NOT EXISTS idx_role_delegations_domain ON role_delegations(domain_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_role_delegations_ws ON role_delegations(work_session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_role_delegations_owner_token ON role_delegations(owner_token);
    `,
  },
  {
    version: 15,
    disableForeignKeys: true,
    sql: `
      CREATE TABLE decision_logs_v15 (
        id TEXT PRIMARY KEY,
        domain_id TEXT REFERENCES domains(id) ON DELETE CASCADE,
        work_session_id TEXT REFERENCES work_sessions(id) ON DELETE SET NULL,
        session_id TEXT,
        scenario TEXT NOT NULL CHECK (scenario IN ('main_route', 'main_offload', 'handoff_distill', 'task_health', 'danger_guard', 'session_title')),
        source TEXT NOT NULL CHECK (source IN ('fast_path', 'decision_llm', 'inherited_agent', 'fallback')),
        binding_label TEXT,
        model TEXT,
        confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
        decision_json TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        signals_json TEXT NOT NULL DEFAULT '[]',
        latency_ms INTEGER NOT NULL DEFAULT 0,
        fallback_reason TEXT,
        feedback TEXT CHECK (feedback IS NULL OR feedback IN ('confirmed', 'overridden', 'false_positive', 'false_negative')),
        feedback_note TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO decision_logs_v15 (
        id, domain_id, work_session_id, session_id, scenario, source, binding_label, model,
        confidence, decision_json, rationale, signals_json, latency_ms, fallback_reason,
        feedback, feedback_note, created_at
      )
      SELECT
        id, domain_id, work_session_id, session_id, scenario, source, binding_label, model,
        confidence, decision_json, rationale, signals_json, latency_ms, fallback_reason,
        feedback, feedback_note, created_at
      FROM decision_logs;
      DROP TABLE decision_logs;
      ALTER TABLE decision_logs_v15 RENAME TO decision_logs;
      CREATE INDEX IF NOT EXISTS idx_decision_logs_created ON decision_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_decision_logs_domain_scenario ON decision_logs(domain_id, scenario, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_decision_logs_session ON decision_logs(session_id, created_at DESC);
    `,
  },
  {
    version: 16,
    ensureColumns: [
      { table: 'work_sessions', column: 'workflow_steps_json', definition: 'TEXT' },
      { table: 'session_tasks', column: 'step_id', definition: 'TEXT' },
      {
        table: 'session_tasks',
        column: 'origin',
        definition: "TEXT NOT NULL DEFAULT 'planned'",
      },
      {
        table: 'session_tasks',
        column: 'task_kind',
        definition: "TEXT NOT NULL DEFAULT 'task'",
      },
      {
        table: 'session_tasks',
        column: 'priority',
        definition: 'INTEGER NOT NULL DEFAULT 0',
      },
      { table: 'session_tasks', column: 'proposed_by_task_id', definition: 'TEXT' },
    ],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_session_tasks_step ON session_tasks(scope_type, scope_id, step_id);
    `,
  },
  {
    version: 17,
    ensureColumns: [
      { table: 'session_handoffs', column: 'disposition_kind', definition: 'TEXT' },
      { table: 'session_handoffs', column: 'disposition_label', definition: 'TEXT' },
      { table: 'session_handoffs', column: 'disposition_detail', definition: 'TEXT' },
      { table: 'session_handoffs', column: 'disposed_at', definition: 'TEXT' },
    ],
    sql: '',
  },
  {
    version: 18,
    ensureColumns: [
      { table: 'session_tasks', column: 'reuse_worker_from_task_key', definition: 'TEXT' },
    ],
    sql: '',
  },
  {
    version: 19,
    disableForeignKeys: true,
    ensureColumns: [
      { table: 'work_sessions', column: 'knowledge_retrieval_json', definition: 'TEXT' },
    ],
    sql: `
      CREATE TABLE decision_logs_v19 (
        id TEXT PRIMARY KEY,
        domain_id TEXT REFERENCES domains(id) ON DELETE CASCADE,
        work_session_id TEXT REFERENCES work_sessions(id) ON DELETE SET NULL,
        session_id TEXT,
        scenario TEXT NOT NULL CHECK (scenario IN ('main_route', 'main_offload', 'handoff_distill', 'task_health', 'danger_guard', 'session_title', 'knowledge_query')),
        source TEXT NOT NULL CHECK (source IN ('fast_path', 'decision_llm', 'inherited_agent', 'fallback')),
        binding_label TEXT,
        model TEXT,
        confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
        decision_json TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        signals_json TEXT NOT NULL DEFAULT '[]',
        latency_ms INTEGER NOT NULL DEFAULT 0,
        fallback_reason TEXT,
        feedback TEXT CHECK (feedback IS NULL OR feedback IN ('confirmed', 'overridden', 'false_positive', 'false_negative')),
        feedback_note TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO decision_logs_v19 (
        id, domain_id, work_session_id, session_id, scenario, source, binding_label, model,
        confidence, decision_json, rationale, signals_json, latency_ms, fallback_reason,
        feedback, feedback_note, created_at
      )
      SELECT
        id, domain_id, work_session_id, session_id, scenario, source, binding_label, model,
        confidence, decision_json, rationale, signals_json, latency_ms, fallback_reason,
        feedback, feedback_note, created_at
      FROM decision_logs;
      DROP TABLE decision_logs;
      ALTER TABLE decision_logs_v19 RENAME TO decision_logs;
      CREATE INDEX IF NOT EXISTS idx_decision_logs_created ON decision_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_decision_logs_domain_scenario ON decision_logs(domain_id, scenario, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_decision_logs_session ON decision_logs(session_id, created_at DESC);
    `,
  },
  {
    version: 20,
    ensureColumns: [
      { table: 'domains', column: 'default_cwd', definition: 'TEXT' },
      { table: 'domains', column: 'policy_json', definition: 'TEXT' },
    ],
    sql: `
      CREATE TABLE IF NOT EXISTS local_domain_overrides (
        domain_slug TEXT PRIMARY KEY,
        default_cwd TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
      SELECT slug, default_cwd, is_active, updated_at
      FROM domains;
    `,
  },
  {
    version: 21,
    sql: `
      CREATE TABLE IF NOT EXISTS sync_entity_versions (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        domain_slug TEXT,
        version INTEGER NOT NULL DEFAULT 0,
        last_synced_hash TEXT,
        last_synced_at TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );

      CREATE TABLE IF NOT EXISTS sync_conflicts (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        domain_slug TEXT,
        base_version INTEGER NOT NULL,
        remote_version INTEGER NOT NULL,
        remote_op TEXT NOT NULL,
        local_payload_json TEXT,
        remote_payload_json TEXT,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolution TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sync_conflicts_entity
        ON sync_conflicts (entity_type, entity_id, resolved_at);
    `,
  },
  {
    version: 22,
    ensureColumns: [
      { table: 'work_sessions', column: 'role_failover_json', definition: 'TEXT' },
    ],
    sql: '',
  },
  {
    version: 23,
    ensureColumns: [
      { table: 'session_tasks', column: 'acceptance_spec_json', definition: 'TEXT' },
    ],
    sql: `
      CREATE TABLE IF NOT EXISTS task_acceptance_results (
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        result_kind TEXT NOT NULL,
        check_id TEXT NOT NULL DEFAULT '',
        work_session_id TEXT NOT NULL,
        run_ref TEXT,
        spec_version INTEGER NOT NULL DEFAULT 1,
        workspace_snapshot TEXT,
        status TEXT NOT NULL,
        verdict TEXT,
        error_kind TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, attempt, result_kind, check_id)
      );

      CREATE INDEX IF NOT EXISTS idx_task_acceptance_results_ws
        ON task_acceptance_results (work_session_id, task_id, attempt DESC);

      CREATE INDEX IF NOT EXISTS idx_task_acceptance_results_task
        ON task_acceptance_results (task_id, attempt DESC);

      CREATE TABLE IF NOT EXISTS review_findings (
        work_session_id TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        source_task_id TEXT NOT NULL,
        source_attempt INTEGER NOT NULL DEFAULT 1,
        local_id TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        summary TEXT NOT NULL DEFAULT '',
        target_keys_json TEXT NOT NULL DEFAULT '[]',
        case_ids_json TEXT NOT NULL DEFAULT '[]',
        remediation_task_id TEXT,
        review_task_id TEXT,
        evidence_ref TEXT,
        row_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (work_session_id, finding_id)
      );

      CREATE INDEX IF NOT EXISTS idx_review_findings_ws_status
        ON review_findings (work_session_id, status);

      CREATE INDEX IF NOT EXISTS idx_review_findings_source
        ON review_findings (source_task_id, source_attempt);
    `,
  },
  {
    version: 24,
    ensureColumns: [
      { table: 'session_handoffs', column: 'structured_summary_json', definition: 'TEXT' },
      { table: 'session_handoffs', column: 'distill_failure_reason', definition: 'TEXT' },
    ],
    sql: '',
  },
  {
    version: 25,
    ensureColumns: [
      { table: 'work_sessions', column: 'sync_origin_device_id', definition: 'TEXT' },
      { table: 'work_sessions', column: 'sync_origin_device_name', definition: 'TEXT' },
      { table: 'work_sessions', column: 'sync_remote_code', definition: 'TEXT' },
    ],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_work_sessions_sync_origin
        ON work_sessions (sync_origin_device_id);
    `,
  },
  {
    version: 26,
    ensureColumns: [
      { table: 'session_tasks', column: 'permission_denials_json', definition: 'TEXT' },
    ],
    sql: '',
  },
  {
    version: 27,
    ensureColumns: [
      { table: 'sessions', column: 'orc_version', definition: 'TEXT' },
      { table: 'sessions', column: 'orc_commit', definition: 'TEXT' },
      { table: 'sessions', column: 'last_orc_version', definition: 'TEXT' },
      { table: 'sessions', column: 'last_orc_commit', definition: 'TEXT' },
      { table: 'work_sessions', column: 'orc_version', definition: 'TEXT' },
      { table: 'work_sessions', column: 'orc_commit', definition: 'TEXT' },
      { table: 'work_sessions', column: 'last_orc_version', definition: 'TEXT' },
      { table: 'work_sessions', column: 'last_orc_commit', definition: 'TEXT' },
    ],
    sql: '',
  },
  {
    version: 28,
    sql: `
      CREATE TABLE IF NOT EXISTS config_audit_logs (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        action TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        source TEXT NOT NULL,
        actor TEXT,
        reason TEXT,
        batch_id TEXT,
        rollback_of_id TEXT,
        summary TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_config_audit_logs_created_seq
        ON config_audit_logs (created_at DESC, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_config_audit_logs_entity_seq
        ON config_audit_logs (entity_type, entity_key, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_config_audit_logs_batch
        ON config_audit_logs (batch_id);
    `,
  },
  {
    version: 29,
    ensureColumns: [
      {
        table: 'session_tasks',
        column: 'reuse_worker_opt_out',
        definition: 'INTEGER NOT NULL DEFAULT 0',
      },
    ],
    sql: '',
  },
];

export const LATEST_MIGRATION_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

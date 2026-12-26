import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { HarnessKind, HarnessUsage } from 'harnix';
import {
  DEFAULT_TASK_TIER,
  normalizePermissionMode,
  normalizeStoredTaskPolicy,
  normalizeStoredTaskWorktree,
  normalizeTaskTier,
  resolveTaskPolicy,
  TASK_TIER_PRESETS,
  type AgentBinding,
  type CouncilRunPayload,
  type CreateDomainInput,
  type Domain,
  type MessageRole,
  type PermissionMode,
  type PlanSections,
  type ProviderConfig,
  type ProviderKind,
  type RoleDelegationMode,
  type RoleDelegationRecord,
  type RoleDelegationStatus,
  type RoleId,
  type RunEventRecord,
  type RunRecord,
  type Session,
  type SessionKind,
  type SpecialistRoleId,
  type StoredMessage,
  type Subtask,
  type SubtaskStatus,
  type Task,
  type TaskArchiveFilter,
  type TaskCheckpoint,
  type TaskExecutionPolicy,
  TASK_QUICK_ACTION_KINDS,
  type TaskHandoffDeliveryState,
  type TaskHandoffOutcome,
  type TaskHandoffSummarySource,
  type TaskHandoffView,
  type TaskQuickAction,
  type TaskQuickActionKind,
  type TaskLifecycleStage,
  type TaskPlan,
  type TaskPlanStatus,
  type TaskStatus,
  type TaskTier,
  type TaskTransitionActor,
  type TaskTransitionRecord,
  type TaskWorktreeInfo,
  type TaskWrapupFollowUp,
  type TaskWrapupRecord,
  type TodoItem,
  type TodoScopeType,
  type TodoStatus,
  type UpdateDomainInput,
  type UpsertTaskWrapupInput,
  WRAPUP_FOLLOWUP_CATEGORIES,
  WRAPUP_FOLLOWUP_PRIORITIES,
  WRAPUP_FOLLOWUP_STATUSES,
  type WrapupFollowUpCategory,
  type WrapupFollowUpPriority,
  type WrapupFollowUpStatus,
} from '../../domain/types.js';
import { resolveOrcHome } from '../secrets/secret-store.js';

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function parseJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return JSON.parse(raw) as T;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asOptString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function asNumber(v: unknown): number {
  return typeof v === 'number' ? v : Number(v ?? 0);
}

export const LEASE_HEARTBEAT_INTERVAL_MS = 10_000;
export const LEASE_STALE_TTL_MS = 45_000;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    return code === 'EPERM';
  }
}

export function isLeaseActive(
  ownerPid: number | null | undefined,
  ownerToken: string | null | undefined,
  heartbeatAt: string | null | undefined,
  options?: { readonly selfToken?: string; readonly staleTtlMs?: number; readonly nowMs?: number },
): boolean {
  if (!ownerPid && !ownerToken) return false;
  if (options?.selfToken && ownerToken === options.selfToken) return true;
  const ttlMs = options?.staleTtlMs ?? LEASE_STALE_TTL_MS;
  const nowMs = options?.nowMs ?? Date.now();
  if (heartbeatAt) {
    const hbMs = Date.parse(heartbeatAt);
    if (!Number.isFinite(hbMs) || nowMs - hbMs > ttlMs) {
      return false;
    }
  } else {
    return false;
  }
  if (ownerPid !== null && ownerPid !== undefined) {
    return isPidAlive(ownerPid);
  }
  return false;
}

export class TaskLeaseConflictError extends Error {
  readonly code = 'TASK_LEASE_CONFLICT';
  readonly taskId: string;
  readonly taskCode: string;
  readonly holderPid?: number;
  readonly holderToken?: string;
  readonly heartbeatAt?: string;

  constructor(info: {
    readonly taskId: string;
    readonly taskCode: string;
    readonly holderPid?: number;
    readonly holderToken?: string;
    readonly heartbeatAt?: string;
  }) {
    const holder =
      info.holderPid !== undefined
        ? `PID ${info.holderPid}`
        : info.holderToken ?? 'another active runner';
    super(
      `Task '${info.taskCode}' is already running (held by ${holder}${info.heartbeatAt ? `, heartbeat ${info.heartbeatAt}` : ''}).`,
    );
    this.name = 'TaskLeaseConflictError';
    this.taskId = info.taskId;
    this.taskCode = info.taskCode;
    if (info.holderPid !== undefined) this.holderPid = info.holderPid;
    if (info.holderToken !== undefined) this.holderToken = info.holderToken;
    if (info.heartbeatAt !== undefined) this.heartbeatAt = info.heartbeatAt;
  }
}

const MIGRATIONS: readonly {
  readonly version: number;
  readonly disableForeignKeys?: boolean;
  readonly skipIfColumnExists?: { readonly table: string; readonly column: string };
  readonly ensureColumns?: readonly {
    readonly table: string;
    readonly column: string;
    readonly definition: string;
  }[];
  readonly sql: string;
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
        policy_json TEXT NOT NULL DEFAULT '${JSON.stringify(TASK_TIER_PRESETS.medium)}',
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
          THEN '${JSON.stringify(TASK_TIER_PRESETS.complex)}'
          ELSE '${JSON.stringify(TASK_TIER_PRESETS.medium)}'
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
];

export const LATEST_MIGRATION_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export interface SqliteStoreOptions {
  readonly dbPath?: string;
  readonly orcHome?: string;
}

export class SqliteStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(options: SqliteStoreOptions = {}) {
    if (options.dbPath === ':memory:') {
      this.dbPath = ':memory:';
      this.db = new DatabaseSync(':memory:');
    } else {
      const dir = options.dbPath ? path.dirname(options.dbPath) : resolveOrcHome(options.orcHome);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.dbPath = options.dbPath ?? path.join(dir, 'orc.db');
      this.db = new DatabaseSync(this.dbPath);
    }

    this.db.exec('PRAGMA foreign_keys = ON;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
    }
    this.migrate();
    this.seedDefaults();
  }

  close(): void {
    this.db.close();
  }

  private hasColumn(table: string, column: string): boolean {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    return cols.some((c) => c.name === column);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const initialRows = this.db
      .prepare('SELECT version FROM schema_migrations')
      .all() as Array<{ version: number }>;
    const initialApplied = new Set(initialRows.map((r) => asNumber(r.version)));
    const maxApplied = initialRows.reduce((max, r) => Math.max(max, asNumber(r.version)), 0);

    if (maxApplied > LATEST_MIGRATION_VERSION) {
      throw new Error(
        `Database schema version v${maxApplied} is newer than supported v${LATEST_MIGRATION_VERSION}. Upgrade orc before opening '${this.dbPath}'.`,
      );
    }

    const pendingMigrations = MIGRATIONS.filter((m) => !initialApplied.has(m.version));
    if (
      pendingMigrations.length > 0 &&
      initialApplied.size > 0 &&
      this.dbPath !== ':memory:' &&
      fs.existsSync(this.dbPath)
    ) {
      const backupPath = `${this.dbPath}.bak-v${maxApplied}-to-v${LATEST_MIGRATION_VERSION}`;
      if (!fs.existsSync(backupPath)) {
        try {
          const escaped = backupPath.replace(/'/gu, "''");
          this.db.exec(`VACUUM INTO '${escaped}';`);
        } catch (err) {
          if (!fs.existsSync(backupPath)) {
            throw err;
          }
        }
      }
    }

    for (const migration of pendingMigrations) {
      if (migration.disableForeignKeys) {
        this.db.exec('PRAGMA foreign_keys = OFF;');
      }
      this.db.exec('BEGIN IMMEDIATE;');
      let appliedNow = false;
      try {
        const alreadyRow = this.db
          .prepare('SELECT 1 AS found FROM schema_migrations WHERE version = ?')
          .get(migration.version) as { found?: number } | undefined;
        if (!alreadyRow) {
          if (migration.ensureColumns) {
            for (const col of migration.ensureColumns) {
              if (!this.hasColumn(col.table, col.column)) {
                this.db.exec(
                  `ALTER TABLE ${col.table} ADD COLUMN ${col.column} ${col.definition};`,
                );
              }
            }
          }
          let shouldRunSql = true;
          if (
            migration.skipIfColumnExists &&
            this.hasColumn(migration.skipIfColumnExists.table, migration.skipIfColumnExists.column)
          ) {
            shouldRunSql = false;
          }
          if (shouldRunSql && migration.sql.trim()) {
            this.db.exec(migration.sql);
          }
          this.db
            .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
            .run(migration.version, nowIso());
          appliedNow = true;
        }
        this.db.exec('COMMIT;');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Ignore secondary rollback failure if SQLite already rolled back.
        }
        throw err;
      } finally {
        if (migration.disableForeignKeys) {
          this.db.exec('PRAGMA foreign_keys = ON;');
        }
      }
      if (appliedNow && migration.disableForeignKeys) {
        const violations = this.db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new Error(`Foreign key check failed after migration v${migration.version}`);
        }
      }
    }
  }

  private seedDefaults(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM domains').get() as {
      cnt: number;
    };
    if (asNumber(countRow.cnt) > 0) return;

    const now = nowIso();
    const stmt = this.db.prepare(`
      INSERT INTO domains (id, slug, name, description, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(newId('dom'), 'personal', 'Personal', 'Personal projects, learning, and side tasks', 1, now, now);
    stmt.run(newId('dom'), 'work', 'Work', 'Engineering work tasks, planning, and delivery', 0, now, now);
  }

  // ---- Domains ----

  private mapDomain(row: Record<string, unknown>): Domain {
    const defaultCwd = asOptString(row['default_cwd']);
    const systemPrompt = asOptString(row['system_prompt']);
    const defaultBinding = parseJson<AgentBinding>(row['default_binding_json']);
    const allowedProviders = parseJson<string[]>(row['allowed_providers_json']);
    const envPassthrough = parseJson<string[]>(row['env_passthrough_json']);
    return {
      id: asString(row['id']),
      slug: asString(row['slug']),
      name: asString(row['name']),
      description: asString(row['description']),
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(defaultBinding !== undefined ? { defaultBinding } : {}),
      ...(allowedProviders !== undefined ? { allowedProviders } : {}),
      ...(envPassthrough !== undefined ? { envPassthrough } : {}),
      isActive: asNumber(row['is_active']) === 1,
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  listDomains(): Domain[] {
    const rows = this.db
      .prepare('SELECT * FROM domains ORDER BY is_active DESC, slug ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDomain(r));
  }

  getDomainBySlug(slug: string): Domain | undefined {
    const row = this.db.prepare('SELECT * FROM domains WHERE slug = ?').get(slug) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDomain(row) : undefined;
  }

  getDomainById(id: string): Domain | undefined {
    const row = this.db.prepare('SELECT * FROM domains WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDomain(row) : undefined;
  }

  getActiveDomain(): Domain {
    const row = this.db
      .prepare('SELECT * FROM domains WHERE is_active = 1 ORDER BY updated_at DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    if (row) return this.mapDomain(row);
    const first = this.db.prepare('SELECT * FROM domains ORDER BY slug ASC LIMIT 1').get() as
      | Record<string, unknown>
      | undefined;
    if (!first) {
      throw new Error('No domains exist in orc database');
    }
    return this.mapDomain(first);
  }

  setActiveDomain(slug: string): Domain {
    const target = this.getDomainBySlug(slug);
    if (!target) {
      throw new Error(`Domain '${slug}' not found`);
    }
    const now = nowIso();
    this.db.exec('BEGIN;');
    try {
      this.db.prepare('UPDATE domains SET is_active = 0').run();
      this.db.prepare('UPDATE domains SET is_active = 1, updated_at = ? WHERE id = ?').run(now, target.id);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.getDomainById(target.id)!;
  }

  createDomain(input: CreateDomainInput): Domain {
    const slug = input.slug.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(slug)) {
      throw new Error(`Invalid domain slug '${input.slug}'. Use 1-32 lowercase letters, digits, '-' or '_'.`);
    }
    if (this.getDomainBySlug(slug)) {
      throw new Error(`Domain '${slug}' already exists`);
    }
    const id = newId('dom');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO domains (
          id, slug, name, description, default_cwd, system_prompt,
          default_binding_json, allowed_providers_json, env_passthrough_json,
          is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `)
      .run(
        id,
        slug,
        input.name.trim(),
        input.description?.trim() ?? '',
        input.defaultCwd ?? null,
        input.systemPrompt ?? null,
        input.defaultBinding ? JSON.stringify(input.defaultBinding) : null,
        input.allowedProviders ? JSON.stringify(input.allowedProviders) : null,
        input.envPassthrough ? JSON.stringify(input.envPassthrough) : null,
        now,
        now,
      );
    return this.getDomainById(id)!;
  }

  updateDomain(slug: string, patch: UpdateDomainInput): Domain {
    const existing = this.getDomainBySlug(slug);
    if (!existing) {
      throw new Error(`Domain '${slug}' not found`);
    }
    const now = nowIso();
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextDesc = patch.description !== undefined ? patch.description.trim() : existing.description;
    const nextCwd =
      patch.defaultCwd === null
        ? null
        : patch.defaultCwd !== undefined
          ? patch.defaultCwd
          : (existing.defaultCwd ?? null);
    const nextPrompt =
      patch.systemPrompt === null
        ? null
        : patch.systemPrompt !== undefined
          ? patch.systemPrompt
          : (existing.systemPrompt ?? null);
    const nextBinding =
      patch.defaultBinding === null
        ? null
        : patch.defaultBinding !== undefined
          ? JSON.stringify(patch.defaultBinding)
          : existing.defaultBinding
            ? JSON.stringify(existing.defaultBinding)
            : null;
    const nextAllowed =
      patch.allowedProviders === null
        ? null
        : patch.allowedProviders !== undefined
          ? JSON.stringify(patch.allowedProviders)
          : existing.allowedProviders
            ? JSON.stringify(existing.allowedProviders)
            : null;
    const nextEnv =
      patch.envPassthrough === null
        ? null
        : patch.envPassthrough !== undefined
          ? JSON.stringify(patch.envPassthrough)
          : existing.envPassthrough
            ? JSON.stringify(existing.envPassthrough)
            : null;

    this.db
      .prepare(`
        UPDATE domains
        SET name = ?, description = ?, default_cwd = ?, system_prompt = ?,
            default_binding_json = ?, allowed_providers_json = ?, env_passthrough_json = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(nextName, nextDesc, nextCwd, nextPrompt, nextBinding, nextAllowed, nextEnv, now, existing.id);

    return this.getDomainById(existing.id)!;
  }

  // ---- Providers ----

  private mapProvider(row: Record<string, unknown>): ProviderConfig {
    const apiKeyEnv = asOptString(row['api_key_env']);
    const secretRef = asOptString(row['secret_ref']);
    return {
      id: asString(row['id']),
      name: asString(row['name']),
      kind: asString(row['kind']) as ProviderKind,
      baseUrl: asString(row['base_url']),
      ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
      ...(secretRef !== undefined ? { secretRef } : {}),
      defaultModel: asString(row['default_model']),
      models: parseJson<string[]>(row['models_json']) ?? [],
      enabled: asNumber(row['enabled']) === 1,
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  listProviders(): ProviderConfig[] {
    const rows = this.db
      .prepare('SELECT * FROM providers ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProvider(r));
  }

  getProvider(id: string): ProviderConfig | undefined {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProvider(row) : undefined;
  }

  upsertProvider(input: {
    readonly id: string;
    readonly name: string;
    readonly kind: ProviderKind;
    readonly baseUrl: string;
    readonly apiKeyEnv?: string;
    readonly secretRef?: string;
    readonly defaultModel: string;
    readonly models: readonly string[];
    readonly enabled: boolean;
  }): ProviderConfig {
    const now = nowIso();
    const existing = this.getProvider(input.id);
    if (existing) {
      this.db
        .prepare(`
          UPDATE providers
          SET name = ?, kind = ?, base_url = ?, api_key_env = ?, secret_ref = ?,
              default_model = ?, models_json = ?, enabled = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          input.name,
          input.kind,
          input.baseUrl,
          input.apiKeyEnv ?? null,
          input.secretRef ?? null,
          input.defaultModel,
          JSON.stringify(input.models),
          input.enabled ? 1 : 0,
          now,
          input.id,
        );
    } else {
      this.db
        .prepare(`
          INSERT INTO providers (
            id, name, kind, base_url, api_key_env, secret_ref,
            default_model, models_json, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.id,
          input.name,
          input.kind,
          input.baseUrl,
          input.apiKeyEnv ?? null,
          input.secretRef ?? null,
          input.defaultModel,
          JSON.stringify(input.models),
          input.enabled ? 1 : 0,
          now,
          now,
        );
    }
    return this.getProvider(input.id)!;
  }

  deleteProvider(id: string): boolean {
    const res = this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Settings ----

  getSetting<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return undefined;
    return JSON.parse(row.value_json) as T;
  }

  setSetting(key: string, value: unknown): void {
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `)
      .run(key, JSON.stringify(value), now);
  }

  // ---- Sessions & Messages ----

  private mapSession(row: Record<string, unknown>): Session {
    const taskId = asOptString(row['task_id']);
    const subtaskId = asOptString(row['subtask_id']);
    const binding = parseJson<AgentBinding>(row['binding_json']);
    const acpSessionId = asOptString(row['acp_session_id']);
    return {
      id: asString(row['id']),
      domainId: asString(row['domain_id']),
      kind: asString(row['kind']) as SessionKind,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(subtaskId !== undefined ? { subtaskId } : {}),
      title: asString(row['title']),
      ...(binding !== undefined ? { binding } : {}),
      ...(acpSessionId !== undefined ? { acpSessionId } : {}),
      cwd: asString(row['cwd']),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  createSession(input: {
    readonly domainId: string;
    readonly kind: SessionKind;
    readonly taskId?: string;
    readonly subtaskId?: string;
    readonly title: string;
    readonly binding?: AgentBinding;
    readonly cwd: string;
  }): Session {
    const id = newId('ses');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, domain_id, kind, task_id, subtask_id, title, binding_json, cwd, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.domainId,
        input.kind,
        input.taskId ?? null,
        input.subtaskId ?? null,
        input.title,
        input.binding ? JSON.stringify(input.binding) : null,
        input.cwd,
        now,
        now,
      );
    return this.getSession(id)!;
  }

  getSession(id: string): Session | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(domainId: string, kind?: SessionKind): Session[] {
    const rows = kind
      ? (this.db
          .prepare('SELECT * FROM sessions WHERE domain_id = ? AND kind = ? ORDER BY updated_at DESC')
          .all(domainId, kind) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM sessions WHERE domain_id = ? ORDER BY updated_at DESC')
          .all(domainId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSession(r));
  }

  updateSession(
    id: string,
    patch: {
      readonly title?: string;
      readonly taskId?: string | null;
      readonly binding?: AgentBinding | null;
      readonly acpSessionId?: string | null;
      readonly cwd?: string;
    },
  ): Session {
    const existing = this.getSession(id);
    if (!existing) throw new Error(`Session '${id}' not found`);
    const now = nowIso();
    const nextTitle = patch.title ?? existing.title;
    const nextTaskId =
      patch.taskId === null
        ? null
        : patch.taskId !== undefined
          ? patch.taskId
          : (existing.taskId ?? null);
    const nextBinding =
      patch.binding === null
        ? null
        : patch.binding !== undefined
          ? JSON.stringify(patch.binding)
          : existing.binding
            ? JSON.stringify(existing.binding)
            : null;
    const nextAcp =
      patch.acpSessionId === null
        ? null
        : patch.acpSessionId !== undefined
          ? patch.acpSessionId
          : (existing.acpSessionId ?? null);
    const nextCwd = patch.cwd ?? existing.cwd;
    this.db
      .prepare(`
        UPDATE sessions
        SET title = ?, task_id = ?, binding_json = ?, acp_session_id = ?, cwd = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(nextTitle, nextTaskId, nextBinding, nextAcp, nextCwd, now, id);
    return this.getSession(id)!;
  }

  appendMessage(input: {
    readonly sessionId: string;
    readonly role: MessageRole;
    readonly content: string;
    readonly thinking?: string;
    readonly toolCalls?: readonly unknown[];
    readonly usage?: HarnessUsage;
  }): StoredMessage {
    const id = newId('msg');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO messages (id, session_id, role, content, thinking, tool_calls_json, usage_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.sessionId,
        input.role,
        input.content,
        input.thinking ?? null,
        input.toolCalls ? JSON.stringify(input.toolCalls) : null,
        input.usage ? JSON.stringify(input.usage) : null,
        now,
      );
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, input.sessionId);
    return {
      id,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
      ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
      ...(input.usage !== undefined ? { usage: input.usage } : {}),
      createdAt: now,
    };
  }

  listMessages(sessionId: string): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const thinking = asOptString(row['thinking']);
      const toolCalls = parseJson<unknown[]>(row['tool_calls_json']);
      const usage = parseJson<HarnessUsage>(row['usage_json']);
      return {
        id: asString(row['id']),
        sessionId: asString(row['session_id']),
        role: asString(row['role']) as MessageRole,
        content: asString(row['content']),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(toolCalls !== undefined ? { toolCalls } : {}),
        ...(usage !== undefined ? { usage } : {}),
        createdAt: asString(row['created_at']),
      };
    });
  }

  // ---- Tasks & Plans ----

  private mapTask(row: Record<string, unknown>): Task {
    const originSessionId = asOptString(row['origin_session_id']);
    const routeReason = asOptString(row['route_reason']);
    const verificationSummary = asOptString(row['verification_summary']);
    const rawPlanVer = row['active_plan_version'];
    const tier = normalizeTaskTier(row['tier'], DEFAULT_TASK_TIER);
    const parsedPolicy = parseJson<Partial<TaskExecutionPolicy>>(row['policy_json']);
    const policy = normalizeStoredTaskPolicy(parsedPolicy, tier);
    const permissionMode = normalizePermissionMode(row['permission_mode']);
    const archivedAt = asOptString(row['archived_at']);
    const worktree = normalizeStoredTaskWorktree(parseJson<unknown>(row['worktree_json']));
    return {
      id: asString(row['id']),
      domainId: asString(row['domain_id']),
      code: asString(row['code']),
      title: asString(row['title']),
      problem: asString(row['problem']),
      status: asString(row['status']) as TaskStatus,
      tier,
      policy,
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      autoCreated: asNumber(row['auto_created']) === 1,
      ...(routeReason !== undefined ? { routeReason } : {}),
      ...(verificationSummary !== undefined ? { verificationSummary } : {}),
      cwd: asString(row['cwd']),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(originSessionId !== undefined ? { originSessionId } : {}),
      orchestratorSessionId: asString(row['orchestrator_session_id']),
      activePlanVersion: rawPlanVer === null || rawPlanVer === undefined ? null : asNumber(rawPlanVer),
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  private nextTaskCode(domainSlug: string): string {
    const prefix =
      domainSlug === 'personal'
        ? 'P'
        : domainSlug === 'work'
          ? 'W'
          : domainSlug.slice(0, 3).toUpperCase().replace(/[^A-Z0-9]/g, 'T');
    const rows = this.db
      .prepare('SELECT code FROM tasks WHERE code LIKE ?')
      .all(`${prefix}-%`) as Array<{ code: string }>;
    let maxNum = 0;
    for (const row of rows) {
      const num = Number.parseInt(row.code.slice(prefix.length + 1), 10);
      if (!Number.isNaN(num) && num > maxNum) maxNum = num;
    }
    return `${prefix}-${maxNum + 1}`;
  }

  createTask(input: {
    readonly domainId: string;
    readonly domainSlug: string;
    readonly title: string;
    readonly problem: string;
    readonly cwd: string;
    readonly worktree?: TaskWorktreeInfo;
    readonly tier?: TaskTier;
    readonly policy?: Partial<TaskExecutionPolicy>;
    readonly permissionMode?: PermissionMode;
    readonly autoCreated?: boolean;
    readonly routeReason?: string;
    readonly originSessionId?: string;
    readonly orchestratorBinding?: AgentBinding;
  }): Task {
    const id = newId('tsk');
    const code = this.nextTaskCode(input.domainSlug);
    const now = nowIso();
    const tier = input.tier ?? DEFAULT_TASK_TIER;
    const policy = resolveTaskPolicy(tier, input.policy);
    const permissionMode = input.permissionMode ?? null;
    const orchSession = this.createSession({
      domainId: input.domainId,
      kind: 'task_orchestrator',
      taskId: id,
      title: `[${code}] ${input.title}`,
      ...(input.orchestratorBinding ? { binding: input.orchestratorBinding } : {}),
      cwd: input.cwd,
    });

    this.db
      .prepare(`
        INSERT INTO tasks (
          id, domain_id, code, title, problem, status, tier, policy_json, permission_mode,
          auto_created, route_reason, verification_summary,
          cwd, worktree_json, origin_session_id, orchestrator_session_id, active_plan_version,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?)
      `)
      .run(
        id,
        input.domainId,
        code,
        input.title,
        input.problem,
        tier,
        JSON.stringify(policy),
        permissionMode,
        input.autoCreated ? 1 : 0,
        input.routeReason?.trim() || null,
        input.cwd,
        input.worktree ? JSON.stringify(input.worktree) : null,
        input.originSessionId ?? null,
        orchSession.id,
        now,
        now,
      );

    return this.getTaskById(id)!;
  }

  getTaskById(id: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  getTaskByRef(ref: string): Task | undefined {
    const trimmed = ref.trim();
    const byCode = this.db
      .prepare('SELECT * FROM tasks WHERE UPPER(code) = UPPER(?)')
      .get(trimmed) as Record<string, unknown> | undefined;
    if (byCode) return this.mapTask(byCode);
    return this.getTaskById(trimmed);
  }

  listTasks(
    domainId?: string,
    options?: { readonly archived?: TaskArchiveFilter },
  ): Task[] {
    const archived = options?.archived ?? 'exclude';
    const clauses: string[] = [];
    const params: string[] = [];
    if (domainId) {
      clauses.push('domain_id = ?');
      params.push(domainId);
    }
    if (archived === 'exclude') {
      clauses.push('archived_at IS NULL');
    } else if (archived === 'only') {
      clauses.push('archived_at IS NOT NULL');
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderSql =
      archived === 'only'
        ? 'ORDER BY archived_at DESC, updated_at DESC'
        : 'ORDER BY updated_at DESC';
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${whereSql} ${orderSql}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  updateTask(
    id: string,
    patch: {
      readonly title?: string;
      readonly problem?: string;
      readonly status?: TaskStatus;
      readonly tier?: TaskTier;
      readonly policy?: TaskExecutionPolicy;
      readonly permissionMode?: PermissionMode | null;
      readonly routeReason?: string | null;
      readonly verificationSummary?: string | null;
      readonly cwd?: string;
      readonly worktree?: TaskWorktreeInfo | null;
      readonly activePlanVersion?: number | null;
      readonly archivedAt?: string | null;
    },
  ): Task {
    const existing = this.getTaskById(id);
    if (!existing) throw new Error(`Task '${id}' not found`);
    const now = nowIso();
    const nextPlanVer =
      patch.activePlanVersion === undefined ? existing.activePlanVersion : patch.activePlanVersion;
    const nextTier = patch.tier ?? existing.tier;
    const nextPolicy = patch.policy ?? existing.policy;
    const nextPermissionMode =
      patch.permissionMode === null
        ? null
        : patch.permissionMode !== undefined
          ? patch.permissionMode
          : (existing.permissionMode ?? null);
    const nextRouteReason =
      patch.routeReason === null
        ? null
        : patch.routeReason !== undefined
          ? patch.routeReason
          : (existing.routeReason ?? null);
    const nextVerification =
      patch.verificationSummary === null
        ? null
        : patch.verificationSummary !== undefined
          ? patch.verificationSummary
          : (existing.verificationSummary ?? null);
    const nextArchivedAt =
      patch.archivedAt === null
        ? null
        : patch.archivedAt !== undefined
          ? patch.archivedAt
          : (existing.archivedAt ?? null);
    const nextWorktreeJson =
      patch.worktree === null
        ? null
        : patch.worktree !== undefined
          ? JSON.stringify(patch.worktree)
          : existing.worktree
            ? JSON.stringify(existing.worktree)
            : null;

    this.db
      .prepare(`
        UPDATE tasks
        SET title = ?, problem = ?, status = ?, tier = ?, policy_json = ?, permission_mode = ?,
            route_reason = ?, verification_summary = ?, cwd = ?, worktree_json = ?, active_plan_version = ?,
            archived_at = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.title ?? existing.title,
        patch.problem ?? existing.problem,
        patch.status ?? existing.status,
        nextTier,
        JSON.stringify(nextPolicy),
        nextPermissionMode,
        nextRouteReason,
        nextVerification,
        patch.cwd ?? existing.cwd,
        nextWorktreeJson,
        nextPlanVer,
        nextArchivedAt,
        now,
        id,
      );
    return this.getTaskById(id)!;
  }

  /**
   * Atomically updates a task's cwd & worktree binding along with all task-owned sessions
   * (`task_orchestrator` and `subtask`). Resets `acp_session_id` whenever `cwd` actually
   * changes so external ACP agents open a fresh session bound to the new working directory.
   */
  updateTaskWorktreeBinding(
    taskId: string,
    nextCwd: string,
    worktree: TaskWorktreeInfo | null,
  ): Task {
    const existing = this.getTaskById(taskId);
    if (!existing) throw new Error(`Task '${taskId}' not found`);
    const resolvedNextCwd = path.resolve(nextCwd);
    const cwdChanged = path.resolve(existing.cwd) !== resolvedNextCwd;
    const now = nowIso();
    const worktreeJson = worktree ? JSON.stringify(worktree) : null;

    this.db.exec('BEGIN;');
    try {
      this.db
        .prepare('UPDATE tasks SET cwd = ?, worktree_json = ?, updated_at = ? WHERE id = ?')
        .run(resolvedNextCwd, worktreeJson, now, taskId);

      if (cwdChanged) {
        this.db
          .prepare(
            "UPDATE sessions SET cwd = ?, acp_session_id = NULL, updated_at = ? WHERE id = ? OR (task_id = ? AND kind IN ('task_orchestrator', 'subtask'))",
          )
          .run(resolvedNextCwd, now, existing.orchestratorSessionId, taskId);
      } else {
        this.db
          .prepare(
            "UPDATE sessions SET cwd = ?, updated_at = ? WHERE id = ? OR (task_id = ? AND kind IN ('task_orchestrator', 'subtask'))",
          )
          .run(resolvedNextCwd, now, existing.orchestratorSessionId, taskId);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.getTaskById(taskId)!;
  }

  deleteTask(id: string): { readonly deleted: boolean; readonly ownedSessionIds: readonly string[] } {
    const existing = this.getTaskById(id);
    if (!existing) {
      return { deleted: false, ownedSessionIds: [] };
    }

    const ownedSessionIds = new Set<string>();
    if (existing.orchestratorSessionId) {
      ownedSessionIds.add(existing.orchestratorSessionId);
    }
    const subtaskRows = this.db
      .prepare('SELECT session_id FROM subtasks WHERE task_id = ?')
      .all(id) as Array<{ session_id: string }>;
    for (const row of subtaskRows) {
      if (row.session_id) ownedSessionIds.add(row.session_id);
    }
    const ownedSessionRows = this.db
      .prepare("SELECT id FROM sessions WHERE task_id = ? AND kind IN ('task_orchestrator', 'subtask')")
      .all(id) as Array<{ id: string }>;
    for (const row of ownedSessionRows) {
      if (row.id) ownedSessionIds.add(row.id);
    }

    const now = nowIso();
    this.db.exec('BEGIN;');
    try {
      // Unlink main chat/orchestrator/sage sessions pointing to this task (never delete main sessions)
      this.db
        .prepare("UPDATE sessions SET task_id = NULL, updated_at = ? WHERE task_id = ? AND kind IN ('chat', 'orchestrator', 'sage')")
        .run(now, id);

      // Remove task-scoped todos and any session-scoped todos on task-owned sessions
      this.db
        .prepare("DELETE FROM task_todos WHERE scope_type = 'task' AND scope_id = ?")
        .run(id);
      for (const sid of ownedSessionIds) {
        this.db
          .prepare("DELETE FROM task_todos WHERE scope_type = 'session' AND scope_id = ?")
          .run(sid);
      }

      // Remove delegations linked to this task
      this.db.prepare('DELETE FROM role_delegations WHERE task_id = ?').run(id);

      // Unlink runs on non-owned sessions (runs on owned sessions cascade-delete below)
      this.db
        .prepare('UPDATE runs SET task_id = NULL, subtask_id = NULL WHERE task_id = ?')
        .run(id);

      // Delete the task (cascades task_plans, subtasks, task_checkpoints, task_transitions)
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);

      // Delete task-owned sessions (cascades their messages, runs, run_events)
      for (const sid of ownedSessionIds) {
        this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    return {
      deleted: true,
      ownedSessionIds: [...ownedSessionIds],
    };
  }

  recordTaskTransition(input: {
    readonly taskId: string;
    readonly fromStatus: TaskStatus;
    readonly toStatus: TaskStatus;
    readonly fromTier: TaskTier;
    readonly toTier: TaskTier;
    readonly reason?: string;
    readonly actor?: TaskTransitionActor;
  }): TaskTransitionRecord {
    const now = nowIso();
    const res = this.db
      .prepare(`
        INSERT INTO task_transitions (
          task_id, from_status, to_status, from_tier, to_tier, reason, actor, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.taskId,
        input.fromStatus,
        input.toStatus,
        input.fromTier,
        input.toTier,
        input.reason?.trim() || null,
        input.actor ?? 'system',
        now,
      );
    const id = asNumber(res.lastInsertRowid);
    return {
      id,
      taskId: input.taskId,
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
      fromTier: input.fromTier,
      toTier: input.toTier,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      actor: input.actor ?? 'system',
      createdAt: now,
    };
  }

  listTaskTransitions(taskId: string, limit = 50): TaskTransitionRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM task_transitions WHERE task_id = ? ORDER BY id DESC LIMIT ?',
      )
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows
      .reverse()
      .map((row) => {
        const reason = asOptString(row['reason']);
        return {
          id: asNumber(row['id']),
          taskId: asString(row['task_id']),
          fromStatus: asString(row['from_status']) as TaskStatus,
          toStatus: asString(row['to_status']) as TaskStatus,
          fromTier: normalizeTaskTier(row['from_tier']),
          toTier: normalizeTaskTier(row['to_tier']),
          ...(reason !== undefined ? { reason } : {}),
          actor: (asOptString(row['actor']) ?? 'system') as TaskTransitionActor,
          createdAt: asString(row['created_at']),
        };
      });
  }

  private mapTaskPlan(row: Record<string, unknown>): TaskPlan {
    return {
      id: asString(row['id']),
      taskId: asString(row['task_id']),
      version: asNumber(row['version']),
      markdown: asString(row['markdown']),
      sections: parseJson<PlanSections>(row['sections_json'])!,
      status: asString(row['status']) as TaskPlanStatus,
      createdAt: asString(row['created_at']),
    };
  }

  createTaskPlan(input: {
    readonly taskId: string;
    readonly markdown: string;
    readonly sections: PlanSections;
  }): TaskPlan {
    const latest = this.db
      .prepare('SELECT MAX(version) AS mv FROM task_plans WHERE task_id = ?')
      .get(input.taskId) as { mv: number | null };
    const nextVersion = (latest.mv ?? 0) + 1;
    const id = newId('pln');
    const now = nowIso();

    this.db.exec('BEGIN;');
    try {
      this.db
        .prepare("UPDATE task_plans SET status = 'superseded' WHERE task_id = ? AND status = 'draft'")
        .run(input.taskId);
      this.db
        .prepare(`
          INSERT INTO task_plans (id, task_id, version, markdown, sections_json, status, created_at)
          VALUES (?, ?, ?, ?, ?, 'draft', ?)
        `)
        .run(id, input.taskId, nextVersion, input.markdown, JSON.stringify(input.sections), now);
      this.db
        .prepare('UPDATE tasks SET active_plan_version = ?, updated_at = ? WHERE id = ?')
        .run(nextVersion, now, input.taskId);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    return this.getTaskPlan(input.taskId, nextVersion)!;
  }

  getTaskPlan(taskId: string, version?: number): TaskPlan | undefined {
    const row =
      version !== undefined
        ? (this.db
            .prepare('SELECT * FROM task_plans WHERE task_id = ? AND version = ?')
            .get(taskId, version) as Record<string, unknown> | undefined)
        : (this.db
            .prepare('SELECT * FROM task_plans WHERE task_id = ? ORDER BY version DESC LIMIT 1')
            .get(taskId) as Record<string, unknown> | undefined);
    return row ? this.mapTaskPlan(row) : undefined;
  }

  listTaskPlans(taskId: string): TaskPlan[] {
    const rows = this.db
      .prepare('SELECT * FROM task_plans WHERE task_id = ? ORDER BY version DESC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskPlan(r));
  }

  approveTaskPlan(taskId: string, version: number): TaskPlan {
    const plan = this.getTaskPlan(taskId, version);
    if (!plan) throw new Error(`Plan v${version} for task '${taskId}' not found`);
    const now = nowIso();
    this.db.exec('BEGIN;');
    try {
      const taskRow = this.db
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(taskId) as { status?: string } | undefined;
      if (!taskRow?.status) {
        throw new Error(`Task '${taskId}' not found`);
      }
      const allowedForApproval = new Set([
        'draft',
        'exploring',
        'planning',
        'plan_ready',
        'approved',
        'paused',
        'blocked',
      ]);
      if (!allowedForApproval.has(taskRow.status)) {
        throw new Error(
          `Cannot approve plan for task '${taskId}' while status is '${taskRow.status}'.`,
        );
      }
      this.db
        .prepare("UPDATE task_plans SET status = 'superseded' WHERE task_id = ? AND version != ?")
        .run(taskId, version);
      this.db
        .prepare("UPDATE task_plans SET status = 'approved' WHERE task_id = ? AND version = ?")
        .run(taskId, version);
      this.db
        .prepare("UPDATE tasks SET status = 'approved', active_plan_version = ?, updated_at = ? WHERE id = ?")
        .run(version, now, taskId);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.getTaskPlan(taskId, version)!;
  }

  // ---- Subtasks ----

  private mapSubtask(row: Record<string, unknown>): Subtask {
    const roleId = asOptString(row['role_id']) as SpecialistRoleId | undefined;
    const binding = parseJson<AgentBinding>(row['binding_json']);
    const summary = asOptString(row['summary']);
    const error = asOptString(row['error']);
    const startedAt = asOptString(row['started_at']);
    const finishedAt = asOptString(row['finished_at']);
    return {
      id: asString(row['id']),
      taskId: asString(row['task_id']),
      key: asString(row['key']),
      title: asString(row['title']),
      objective: asString(row['objective']),
      acceptance: asString(row['acceptance']),
      dependsOn: parseJson<string[]>(row['depends_on_json']) ?? [],
      ...(roleId !== undefined ? { roleId } : {}),
      ...(binding !== undefined ? { binding } : {}),
      status: asString(row['status']) as SubtaskStatus,
      sessionId: asString(row['session_id']),
      ...(summary !== undefined ? { summary } : {}),
      artifacts: parseJson<string[]>(row['artifacts_json']) ?? [],
      ...(error !== undefined ? { error } : {}),
      attempts: asNumber(row['attempts']),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  createSubtask(input: {
    readonly taskId: string;
    readonly domainId: string;
    readonly taskCode: string;
    readonly key: string;
    readonly title: string;
    readonly objective: string;
    readonly acceptance: string;
    readonly dependsOn: readonly string[];
    readonly roleId?: SpecialistRoleId;
    readonly binding?: AgentBinding;
    readonly cwd: string;
  }): Subtask {
    const id = newId('sub');
    const now = nowIso();
    const session = this.createSession({
      domainId: input.domainId,
      kind: 'subtask',
      taskId: input.taskId,
      subtaskId: id,
      title: `[${input.taskCode}/${input.key}] ${input.title}`,
      ...(input.binding ? { binding: input.binding } : {}),
      cwd: input.cwd,
    });

    this.db
      .prepare(`
        INSERT INTO subtasks (
          id, task_id, key, title, objective, acceptance, depends_on_json,
          role_id, binding_json, status, session_id, artifacts_json, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, '[]', 0, ?, ?)
      `)
      .run(
        id,
        input.taskId,
        input.key,
        input.title,
        input.objective,
        input.acceptance,
        JSON.stringify(input.dependsOn),
        input.roleId ?? null,
        input.binding ? JSON.stringify(input.binding) : null,
        session.id,
        now,
        now,
      );

    return this.getSubtaskById(id)!;
  }

  getSubtaskById(id: string): Subtask | undefined {
    const row = this.db.prepare('SELECT * FROM subtasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSubtask(row) : undefined;
  }

  getSubtaskByKey(taskId: string, key: string): Subtask | undefined {
    const row = this.db
      .prepare('SELECT * FROM subtasks WHERE task_id = ? AND UPPER(key) = UPPER(?)')
      .get(taskId, key.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapSubtask(row) : undefined;
  }

  listSubtasks(taskId: string): Subtask[] {
    const rows = this.db
      .prepare('SELECT * FROM subtasks WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSubtask(r));
  }

  deleteSubtasksForTask(taskId: string): void {
    this.db.prepare('DELETE FROM subtasks WHERE task_id = ?').run(taskId);
  }

  updateSubtask(
    id: string,
    patch: {
      readonly title?: string;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly dependsOn?: readonly string[];
      readonly roleId?: SpecialistRoleId | null;
      readonly binding?: AgentBinding | null;
      readonly status?: SubtaskStatus;
      readonly summary?: string | null;
      readonly artifacts?: readonly string[];
      readonly error?: string | null;
      readonly attempts?: number;
      readonly startedAt?: string | null;
      readonly finishedAt?: string | null;
    },
  ): Subtask {
    const existing = this.getSubtaskById(id);
    if (!existing) throw new Error(`Subtask '${id}' not found`);
    const now = nowIso();
    const nextRoleId =
      patch.roleId === null
        ? null
        : patch.roleId !== undefined
          ? patch.roleId
          : (existing.roleId ?? null);
    const nextBinding =
      patch.binding === null
        ? null
        : patch.binding !== undefined
          ? JSON.stringify(patch.binding)
          : existing.binding
            ? JSON.stringify(existing.binding)
            : null;

    this.db
      .prepare(`
        UPDATE subtasks
        SET title = ?, objective = ?, acceptance = ?, depends_on_json = ?,
            role_id = ?, binding_json = ?, status = ?, summary = ?, artifacts_json = ?,
            error = ?, attempts = ?, started_at = ?, finished_at = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.title ?? existing.title,
        patch.objective ?? existing.objective,
        patch.acceptance ?? existing.acceptance,
        JSON.stringify(patch.dependsOn ?? existing.dependsOn),
        nextRoleId,
        nextBinding,
        patch.status ?? existing.status,
        patch.summary === null ? null : (patch.summary ?? existing.summary ?? null),
        JSON.stringify(patch.artifacts ?? existing.artifacts),
        patch.error === null ? null : (patch.error ?? existing.error ?? null),
        patch.attempts ?? existing.attempts,
        patch.startedAt === null ? null : (patch.startedAt ?? existing.startedAt ?? null),
        patch.finishedAt === null ? null : (patch.finishedAt ?? existing.finishedAt ?? null),
        now,
        id,
      );

    if (patch.binding !== undefined) {
      this.updateSession(existing.sessionId, { binding: patch.binding });
    }
    return this.getSubtaskById(id)!;
  }

  // ---- Runs & Run Events ----

  createRun(input: {
    readonly sessionId: string;
    readonly taskId?: string;
    readonly subtaskId?: string;
    readonly harnessKind: HarnessKind;
    readonly agentRef: string;
    readonly model?: string;
  }): RunRecord {
    const id = newId('run');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO runs (id, session_id, task_id, subtask_id, harness_kind, agent_ref, model, status, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)
      `)
      .run(
        id,
        input.sessionId,
        input.taskId ?? null,
        input.subtaskId ?? null,
        input.harnessKind,
        input.agentRef,
        input.model ?? null,
        now,
      );
    return {
      id,
      sessionId: input.sessionId,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.subtaskId !== undefined ? { subtaskId: input.subtaskId } : {}),
      harnessKind: input.harnessKind,
      agentRef: input.agentRef,
      ...(input.model !== undefined ? { model: input.model } : {}),
      status: 'running',
      startedAt: now,
    };
  }

  finishRun(
    runId: string,
    patch: {
      readonly status: 'completed' | 'failed' | 'cancelled';
      readonly usage?: HarnessUsage;
      readonly error?: string;
    },
  ): void {
    this.db
      .prepare('UPDATE runs SET status = ?, usage_json = ?, error = ?, finished_at = ? WHERE id = ?')
      .run(
        patch.status,
        patch.usage ? JSON.stringify(patch.usage) : null,
        patch.error ?? null,
        nowIso(),
        runId,
      );
  }

  linkRunToTask(runId: string, taskId: string): void {
    this.db.prepare('UPDATE runs SET task_id = ? WHERE id = ? AND task_id IS NULL').run(taskId, runId);
  }

  linkSessionDelegationsToTask(sessionId: string, taskId: string, sinceIso: string): number {
    const res = this.db
      .prepare(
        'UPDATE role_delegations SET task_id = ? WHERE parent_session_id = ? AND task_id IS NULL AND created_at >= ?',
      )
      .run(taskId, sessionId, sinceIso);
    return Number(res.changes);
  }

  appendRunEvent(runId: string, type: string, payload: Record<string, unknown>): void {
    this.db
      .prepare('INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(runId, type, JSON.stringify(payload), nowIso());
  }

  listRuns(filter: { readonly taskId?: string; readonly subtaskId?: string; readonly limit?: number }): RunRecord[] {
    const limit = filter.limit ?? 50;
    const rows = filter.subtaskId
      ? (this.db
          .prepare('SELECT * FROM runs WHERE subtask_id = ? ORDER BY started_at DESC LIMIT ?')
          .all(filter.subtaskId, limit) as Array<Record<string, unknown>>)
      : filter.taskId
        ? (this.db
            .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?')
            .all(filter.taskId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?')
            .all(limit) as Array<Record<string, unknown>>);

    return rows.map((row) => {
      const taskId = asOptString(row['task_id']);
      const subtaskId = asOptString(row['subtask_id']);
      const model = asOptString(row['model']);
      const usage = parseJson<HarnessUsage>(row['usage_json']);
      const error = asOptString(row['error']);
      const finishedAt = asOptString(row['finished_at']);
      return {
        id: asString(row['id']),
        sessionId: asString(row['session_id']),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(subtaskId !== undefined ? { subtaskId } : {}),
        harnessKind: asString(row['harness_kind']) as HarnessKind,
        agentRef: asString(row['agent_ref']),
        ...(model !== undefined ? { model } : {}),
        status: asString(row['status']) as RunRecord['status'],
        ...(usage !== undefined ? { usage } : {}),
        ...(error !== undefined ? { error } : {}),
        startedAt: asString(row['started_at']),
        ...(finishedAt !== undefined ? { finishedAt } : {}),
      };
    });
  }

  listRunEvents(runId: string): RunEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY id ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: asNumber(row['id']),
      runId: asString(row['run_id']),
      type: asString(row['type']),
      payload: parseJson<Record<string, unknown>>(row['payload_json']) ?? {},
      createdAt: asString(row['created_at']),
    }));
  }

  // ---- Multi-level Task/Session Todos (Agent Plugin Storage) ----

  private mapTodo(row: Record<string, unknown>): TodoItem {
    const parentId = asOptString(row['parent_id']);
    const note = asOptString(row['note']);
    const ownerSubtaskKey = asOptString(row['owner_subtask_key']);
    return {
      id: asString(row['id']),
      scopeType: asString(row['scope_type']) as TodoScopeType,
      scopeId: asString(row['scope_id']),
      ...(parentId !== undefined ? { parentId } : {}),
      position: asNumber(row['position']),
      title: asString(row['title']),
      status: asString(row['status']) as TodoStatus,
      ...(note !== undefined ? { note } : {}),
      ...(ownerSubtaskKey !== undefined ? { ownerSubtaskKey } : {}),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  listTodos(scopeType: TodoScopeType, scopeId: string): TodoItem[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM task_todos WHERE scope_type = ? AND scope_id = ? ORDER BY position ASC, created_at ASC, rowid ASC',
      )
      .all(scopeType, scopeId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTodo(r));
  }

  getTodoById(id: string): TodoItem | undefined {
    const row = this.db.prepare('SELECT * FROM task_todos WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTodo(row) : undefined;
  }

  createTodo(input: {
    readonly id?: string;
    readonly scopeType: TodoScopeType;
    readonly scopeId: string;
    readonly parentId?: string;
    readonly position?: number;
    readonly title: string;
    readonly status?: TodoStatus;
    readonly note?: string;
    readonly ownerSubtaskKey?: string;
  }): TodoItem {
    const id = input.id?.trim() || newId('todo');
    const now = nowIso();
    let position = input.position;
    if (position === undefined) {
      const row = input.parentId
        ? (this.db
            .prepare(
              'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM task_todos WHERE scope_type = ? AND scope_id = ? AND parent_id = ?',
            )
            .get(input.scopeType, input.scopeId, input.parentId) as { next_pos: number })
        : (this.db
            .prepare(
              'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM task_todos WHERE scope_type = ? AND scope_id = ? AND parent_id IS NULL',
            )
            .get(input.scopeType, input.scopeId) as { next_pos: number });
      position = asNumber(row.next_pos);
    }

    this.db
      .prepare(`
        INSERT INTO task_todos (
          id, scope_type, scope_id, parent_id, position, title, status, note, owner_subtask_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.scopeType,
        input.scopeId,
        input.parentId ?? null,
        position,
        input.title,
        input.status ?? 'pending',
        input.note ?? null,
        input.ownerSubtaskKey ?? null,
        now,
        now,
      );
    return this.getTodoById(id)!;
  }

  updateTodo(
    id: string,
    patch: {
      readonly parentId?: string | null;
      readonly position?: number;
      readonly title?: string;
      readonly status?: TodoStatus;
      readonly note?: string | null;
      readonly ownerSubtaskKey?: string | null;
    },
  ): TodoItem {
    const existing = this.getTodoById(id);
    if (!existing) throw new Error(`Todo '${id}' not found`);
    const now = nowIso();
    const nextParentId =
      patch.parentId === null
        ? null
        : patch.parentId !== undefined
          ? patch.parentId
          : (existing.parentId ?? null);
    const nextNote =
      patch.note === null ? null : patch.note !== undefined ? patch.note : (existing.note ?? null);
    const nextOwner =
      patch.ownerSubtaskKey === null
        ? null
        : patch.ownerSubtaskKey !== undefined
          ? patch.ownerSubtaskKey
          : (existing.ownerSubtaskKey ?? null);

    this.db
      .prepare(`
        UPDATE task_todos
        SET parent_id = ?, position = ?, title = ?, status = ?, note = ?, owner_subtask_key = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextParentId,
        patch.position ?? existing.position,
        patch.title ?? existing.title,
        patch.status ?? existing.status,
        nextNote,
        nextOwner,
        now,
        id,
      );
    return this.getTodoById(id)!;
  }

  deleteTodo(id: string): boolean {
    const res = this.db.prepare('DELETE FROM task_todos WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  replaceTodosForScope(
    scopeType: TodoScopeType,
    scopeId: string,
    items: readonly {
      readonly id: string;
      readonly parentId?: string;
      readonly position: number;
      readonly title: string;
      readonly status: TodoStatus;
      readonly note?: string;
      readonly ownerSubtaskKey?: string;
    }[],
  ): TodoItem[] {
    const now = nowIso();
    this.db.exec('BEGIN;');
    try {
      this.db
        .prepare('DELETE FROM task_todos WHERE scope_type = ? AND scope_id = ?')
        .run(scopeType, scopeId);
      const insert = this.db.prepare(`
        INSERT INTO task_todos (
          id, scope_type, scope_id, parent_id, position, title, status, note, owner_subtask_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of items) {
        insert.run(
          item.id,
          scopeType,
          scopeId,
          item.parentId ?? null,
          item.position,
          item.title,
          item.status,
          item.note ?? null,
          item.ownerSubtaskKey ?? null,
          now,
          now,
        );
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.listTodos(scopeType, scopeId);
  }

  rebindTodosScope(
    fromScopeType: TodoScopeType,
    fromScopeId: string,
    toScopeType: TodoScopeType,
    toScopeId: string,
  ): number {
    if (fromScopeType === toScopeType && fromScopeId === toScopeId) return 0;
    const now = nowIso();
    const res = this.db
      .prepare(
        'UPDATE task_todos SET scope_type = ?, scope_id = ?, updated_at = ? WHERE scope_type = ? AND scope_id = ?',
      )
      .run(toScopeType, toScopeId, now, fromScopeType, fromScopeId);
    return Number(res.changes);
  }

  // ---- Task Checkpoints (Persistent Breakpoint Resume) ----

  private mapCheckpoint(row: Record<string, unknown>): TaskCheckpoint {
    const confirmedIntent = asOptString(row['confirmed_intent']);
    const criterion = asOptString(row['criterion']);
    return {
      id: asString(row['id']),
      taskId: asString(row['task_id']),
      version: asNumber(row['version']),
      stage: asString(row['stage']) as TaskLifecycleStage,
      ...(confirmedIntent !== undefined ? { confirmedIntent } : {}),
      ...(criterion !== undefined ? { criterion } : {}),
      decisions: parseJson<string[]>(row['decisions_json']) ?? [],
      blockers: parseJson<string[]>(row['blockers_json']) ?? [],
      nextAction: asString(row['next_action']),
      contextSummary: asString(row['context_summary']),
      activeSubtaskKeys: parseJson<string[]>(row['active_subtask_keys_json']) ?? [],
      createdAt: asString(row['created_at']),
    };
  }

  createTaskCheckpoint(input: {
    readonly taskId: string;
    readonly stage: TaskLifecycleStage;
    readonly confirmedIntent?: string;
    readonly criterion?: string;
    readonly decisions?: readonly string[];
    readonly blockers?: readonly string[];
    readonly nextAction: string;
    readonly contextSummary: string;
    readonly activeSubtaskKeys?: readonly string[];
  }): TaskCheckpoint {
    const latest = this.db
      .prepare('SELECT MAX(version) AS mv FROM task_checkpoints WHERE task_id = ?')
      .get(input.taskId) as { mv: number | null };
    const nextVersion = (latest.mv ?? 0) + 1;
    const id = newId('chk');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO task_checkpoints (
          id, task_id, version, stage, confirmed_intent, criterion,
          decisions_json, blockers_json, next_action, context_summary, active_subtask_keys_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.taskId,
        nextVersion,
        input.stage,
        input.confirmedIntent ?? null,
        input.criterion ?? null,
        JSON.stringify(input.decisions ?? []),
        JSON.stringify(input.blockers ?? []),
        input.nextAction,
        input.contextSummary,
        JSON.stringify(input.activeSubtaskKeys ?? []),
        now,
      );
    return this.getLatestTaskCheckpoint(input.taskId)!;
  }

  getLatestTaskCheckpoint(taskId: string): TaskCheckpoint | undefined {
    const row = this.db
      .prepare('SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY version DESC LIMIT 1')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapCheckpoint(row) : undefined;
  }

  listTaskCheckpoints(taskId: string, limit = 20): TaskCheckpoint[] {
    const rows = this.db
      .prepare('SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY version DESC LIMIT ?')
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCheckpoint(r));
  }

  // ---- Role Delegations (Specialist & Council Executions) ----

  private mapRoleDelegation(row: Record<string, unknown>): RoleDelegationRecord {
    const parentSessionId = asOptString(row['parent_session_id']);
    const taskId = asOptString(row['task_id']);
    const resultSummary = asOptString(row['result_summary']);
    const resultContent = asOptString(row['result_content']);
    const councilPayload = parseJson<CouncilRunPayload>(row['council_payload_json']);
    const error = asOptString(row['error']);
    const durationRaw = row['duration_ms'];
    const durationMs =
      typeof durationRaw === 'number' && Number.isFinite(durationRaw) ? durationRaw : undefined;
    const finishedAt = asOptString(row['finished_at']);

    return {
      id: asString(row['id']),
      domainId: asString(row['domain_id']),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      roleId: asString(row['role_id']) as RoleId,
      mode: asString(row['mode']) as RoleDelegationMode,
      prompt: asString(row['prompt']),
      bindingLabel: asString(row['binding_label']),
      status: asString(row['status']) as RoleDelegationStatus,
      ...(resultSummary !== undefined ? { resultSummary } : {}),
      ...(resultContent !== undefined ? { resultContent } : {}),
      ...(councilPayload !== undefined ? { councilPayload } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      startedAt: asString(row['started_at']),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  createRoleDelegation(input: {
    readonly id?: string;
    readonly domainId: string;
    readonly parentSessionId?: string;
    readonly taskId?: string;
    readonly roleId: RoleId;
    readonly mode: RoleDelegationMode;
    readonly prompt: string;
    readonly bindingLabel: string;
    readonly status?: RoleDelegationStatus;
    readonly ownerPid?: number;
    readonly ownerToken?: string;
    readonly heartbeatAt?: string;
  }): RoleDelegationRecord {
    const id = input.id?.trim() || newId('dlg');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO role_delegations (
          id, domain_id, parent_session_id, task_id, role_id, mode, prompt,
          binding_label, status, owner_pid, owner_token, heartbeat_at, started_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.domainId,
        input.parentSessionId ?? null,
        input.taskId ?? null,
        input.roleId,
        input.mode,
        input.prompt,
        input.bindingLabel,
        input.status ?? 'running',
        input.ownerPid ?? null,
        input.ownerToken ?? null,
        input.heartbeatAt ?? (input.ownerPid !== undefined || input.ownerToken ? now : null),
        now,
        now,
        now,
      );
    return this.getRoleDelegation(id)!;
  }

  heartbeatRoleDelegationLease(id: string, ownerToken: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE role_delegations SET heartbeat_at = ? WHERE id = ? AND owner_token = ? AND status IN ('queued', 'running')",
      )
      .run(nowIso(), id, ownerToken);
    return Number(res.changes ?? 0) > 0;
  }

  getTaskLease(
    taskId: string,
    staleTtlMs = LEASE_STALE_TTL_MS,
  ): {
    readonly ownerPid?: number;
    readonly ownerToken?: string;
    readonly heartbeatAt?: string;
    readonly active: boolean;
  } {
    const row = this.db
      .prepare('SELECT owner_pid, owner_token, heartbeat_at FROM tasks WHERE id = ?')
      .get(taskId) as
      | { owner_pid?: number | null; owner_token?: string | null; heartbeat_at?: string | null }
      | undefined;
    if (!row) return { active: false };
    const ownerPid = typeof row.owner_pid === 'number' ? row.owner_pid : undefined;
    const ownerToken = asOptString(row.owner_token);
    const heartbeatAt = asOptString(row.heartbeat_at);
    const active = isLeaseActive(ownerPid, ownerToken, heartbeatAt, { staleTtlMs });
    return {
      ...(ownerPid !== undefined ? { ownerPid } : {}),
      ...(ownerToken ? { ownerToken } : {}),
      ...(heartbeatAt ? { heartbeatAt } : {}),
      active,
    };
  }

  acquireTaskLease(
    taskId: string,
    ownerPid: number,
    ownerToken: string,
    staleTtlMs = LEASE_STALE_TTL_MS,
  ):
    | { readonly acquired: true }
    | {
        readonly acquired: false;
        readonly holderPid?: number;
        readonly holderToken?: string;
        readonly heartbeatAt?: string;
      } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare('SELECT owner_pid, owner_token, heartbeat_at FROM tasks WHERE id = ?')
        .get(taskId) as
        | { owner_pid?: number | null; owner_token?: string | null; heartbeat_at?: string | null }
        | undefined;
      if (!row) {
        this.db.exec('ROLLBACK;');
        return { acquired: true };
      }
      const existingPid = typeof row.owner_pid === 'number' ? row.owner_pid : undefined;
      const existingToken = asOptString(row.owner_token);
      const existingHb = asOptString(row.heartbeat_at);
      if (
        existingToken &&
        existingToken !== ownerToken &&
        isLeaseActive(existingPid, existingToken, existingHb, { staleTtlMs })
      ) {
        this.db.exec('ROLLBACK;');
        return {
          acquired: false,
          ...(existingPid !== undefined ? { holderPid: existingPid } : {}),
          holderToken: existingToken,
          ...(existingHb ? { heartbeatAt: existingHb } : {}),
        };
      }
      this.db
        .prepare('UPDATE tasks SET owner_pid = ?, owner_token = ?, heartbeat_at = ? WHERE id = ?')
        .run(ownerPid, ownerToken, nowIso(), taskId);
      this.db.exec('COMMIT;');
      return { acquired: true };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore secondary rollback errors
      }
      throw err;
    }
  }

  heartbeatTaskLease(taskId: string, ownerToken: string): boolean {
    const res = this.db
      .prepare('UPDATE tasks SET heartbeat_at = ? WHERE id = ? AND owner_token = ?')
      .run(nowIso(), taskId, ownerToken);
    return Number(res.changes ?? 0) > 0;
  }

  releaseTaskLease(taskId: string, ownerToken?: string): void {
    if (ownerToken) {
      this.db
        .prepare(
          'UPDATE tasks SET owner_pid = NULL, owner_token = NULL, heartbeat_at = NULL WHERE id = ? AND owner_token = ?',
        )
        .run(taskId, ownerToken);
    } else {
      this.db
        .prepare(
          'UPDATE tasks SET owner_pid = NULL, owner_token = NULL, heartbeat_at = NULL WHERE id = ?',
        )
        .run(taskId);
    }
  }

  listStaleInFlightTasks(options?: {
    readonly activeTaskIds?: ReadonlySet<string>;
    readonly selfOwnerToken?: string;
    readonly staleTtlMs?: number;
  }): Task[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE status IN ('running', 'exploring', 'planning')")
      .all() as Array<Record<string, unknown>>;
    const stale: Task[] = [];
    for (const row of rows) {
      const id = asString(row['id']);
      if (options?.activeTaskIds?.has(id)) continue;
      const ownerPid = typeof row['owner_pid'] === 'number' ? (row['owner_pid'] as number) : undefined;
      const ownerToken = asOptString(row['owner_token']);
      const heartbeatAt = asOptString(row['heartbeat_at']);
      if (
        isLeaseActive(ownerPid, ownerToken, heartbeatAt, {
          ...(options?.selfOwnerToken ? { selfToken: options.selfOwnerToken } : {}),
          ...(options?.staleTtlMs !== undefined ? { staleTtlMs: options.staleTtlMs } : {}),
        })
      ) {
        continue;
      }
      stale.push(this.mapTask(row));
    }
    return stale;
  }

  getRoleDelegation(id: string): RoleDelegationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM role_delegations WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRoleDelegation(row) : undefined;
  }

  updateRoleDelegation(
    id: string,
    patch: {
      readonly bindingLabel?: string;
      readonly status?: RoleDelegationStatus;
      readonly resultSummary?: string | null;
      readonly resultContent?: string | null;
      readonly councilPayload?: CouncilRunPayload | null;
      readonly error?: string | null;
      readonly durationMs?: number | null;
      readonly finishedAt?: string | null;
    },
  ): RoleDelegationRecord {
    const existing = this.getRoleDelegation(id);
    if (!existing) throw new Error(`Role delegation '${id}' not found`);
    const now = nowIso();
    const nextStatus = patch.status ?? existing.status;
    const isTerminal =
      nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'cancelled';
    this.db
      .prepare(`
        UPDATE role_delegations
        SET binding_label = ?, status = ?, result_summary = ?, result_content = ?,
            council_payload_json = ?, error = ?, duration_ms = ?, finished_at = ?, updated_at = ?
            ${isTerminal ? ', owner_pid = NULL, owner_token = NULL, heartbeat_at = NULL' : ''}
        WHERE id = ?
      `)
      .run(
        patch.bindingLabel ?? existing.bindingLabel,
        nextStatus,
        patch.resultSummary === null ? null : (patch.resultSummary ?? existing.resultSummary ?? null),
        patch.resultContent === null ? null : (patch.resultContent ?? existing.resultContent ?? null),
        patch.councilPayload === null
          ? null
          : patch.councilPayload !== undefined
            ? JSON.stringify(patch.councilPayload)
            : existing.councilPayload
              ? JSON.stringify(existing.councilPayload)
              : null,
        patch.error === null ? null : (patch.error ?? existing.error ?? null),
        patch.durationMs === null ? null : (patch.durationMs ?? existing.durationMs ?? null),
        patch.finishedAt === null ? null : (patch.finishedAt ?? existing.finishedAt ?? null),
        now,
        id,
      );
    return this.getRoleDelegation(id)!;
  }

  listRoleDelegations(filter?: {
    readonly domainId?: string;
    readonly taskId?: string;
    readonly roleId?: RoleId;
    readonly limit?: number;
  }): RoleDelegationRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.domainId) {
      clauses.push('domain_id = ?');
      params.push(filter.domainId);
    }
    if (filter?.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter?.roleId) {
      clauses.push('role_id = ?');
      params.push(filter.roleId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ?? 30;
    const rows = this.db
      .prepare(`SELECT * FROM role_delegations ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRoleDelegation(r));
  }

  recoverStaleRoleDelegations(
    options?:
      | ReadonlySet<string>
      | {
          readonly activeIds?: ReadonlySet<string>;
          readonly selfOwnerToken?: string;
          readonly staleTtlMs?: number;
        },
  ): number {
    const opts:
      | {
          readonly activeIds?: ReadonlySet<string>;
          readonly selfOwnerToken?: string;
          readonly staleTtlMs?: number;
        }
      | undefined =
      options instanceof Set
        ? { activeIds: options }
        : (options as
            | {
                readonly activeIds?: ReadonlySet<string>;
                readonly selfOwnerToken?: string;
                readonly staleTtlMs?: number;
              }
            | undefined);
    const rows = this.db
      .prepare(
        "SELECT id, owner_pid, owner_token, heartbeat_at FROM role_delegations WHERE status IN ('queued', 'running')",
      )
      .all() as Array<{
      id: string;
      owner_pid?: number | null;
      owner_token?: string | null;
      heartbeat_at?: string | null;
    }>;
    const now = nowIso();
    let count = 0;
    for (const row of rows) {
      if (opts?.activeIds?.has(row.id)) continue;
      const ownerPid = typeof row.owner_pid === 'number' ? row.owner_pid : undefined;
      const ownerToken = asOptString(row.owner_token);
      const heartbeatAt = asOptString(row.heartbeat_at);
      if (
        isLeaseActive(ownerPid, ownerToken, heartbeatAt, {
          ...(opts?.selfOwnerToken ? { selfToken: opts.selfOwnerToken } : {}),
          ...(opts?.staleTtlMs !== undefined ? { staleTtlMs: opts.staleTtlMs } : {}),
        })
      ) {
        continue;
      }
      this.db
        .prepare(`
          UPDATE role_delegations
          SET status = 'cancelled',
              error = COALESCE(error, 'Interrupted by process restart'),
              owner_pid = NULL,
              owner_token = NULL,
              heartbeat_at = NULL,
              finished_at = ?,
              updated_at = ?
          WHERE id = ? AND status IN ('queued', 'running')
        `)
        .run(now, now, row.id);
      count += 1;
    }
    return count;
  }

  // ---- Task Handoffs (Post-Turn / Post-Run Human-Readable Inbox Reports) ----

  private parseQuickActions(raw: unknown): TaskQuickAction[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const validKinds = new Set<string>(TASK_QUICK_ACTION_KINDS);
    const out: TaskQuickAction[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
      const label = typeof rec['label'] === 'string' ? rec['label'].trim() : '';
      const kind = typeof rec['kind'] === 'string' ? rec['kind'].trim() : '';
      if (!id || !label || !validKinds.has(kind)) continue;
      const prompt = typeof rec['prompt'] === 'string' && rec['prompt'].trim() ? rec['prompt'].trim() : undefined;
      if (kind === 'reply' && !prompt) continue;
      const description =
        typeof rec['description'] === 'string' && rec['description'].trim()
          ? rec['description'].trim()
          : undefined;
      const recommended = rec['recommended'] === true;
      out.push({
        id,
        label,
        kind: kind as TaskQuickActionKind,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(recommended ? { recommended: true } : {}),
      });
    }
    return out;
  }

  private mapTaskHandoffView(row: Record<string, unknown>): TaskHandoffView {
    const originSessionId = asOptString(row['origin_session_id']);
    const followUpHint = asOptString(row['follow_up_hint']);
    const digestedSessionId = asOptString(row['digested_session_id']);
    const digestedMessageId = asOptString(row['digested_message_id']);
    const quickActions = this.parseQuickActions(row['quick_actions_json']);
    return {
      id: asString(row['id']),
      domainId: asString(row['domain_id']),
      taskId: asString(row['task_id']),
      ...(originSessionId !== undefined ? { originSessionId } : {}),
      taskStatus: asString(row['task_status']) as TaskStatus,
      outcome: asString(row['outcome']) as TaskHandoffOutcome,
      headline: asString(row['headline']),
      summaryMarkdown: asString(row['summary_markdown']),
      artifacts: parseJson<string[]>(row['artifacts_json']) ?? [],
      ...(followUpHint !== undefined ? { followUpHint } : {}),
      quickActions,
      summarySource: asString(row['summary_source']) as TaskHandoffSummarySource,
      deliveryState: asString(row['delivery_state']) as TaskHandoffDeliveryState,
      ...(digestedSessionId !== undefined ? { digestedSessionId } : {}),
      ...(digestedMessageId !== undefined ? { digestedMessageId } : {}),
      durationMs: asNumber(row['duration_ms']),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
      taskCode: asString(row['task_code']),
      taskTitle: asString(row['task_title']),
      taskTier: normalizeTaskTier(row['task_tier'], DEFAULT_TASK_TIER),
      currentTaskStatus: asString(row['current_task_status']) as TaskStatus,
      ...(typeof row['task_policy_json'] === 'string' && row['task_policy_json'].trim()
        ? {
            taskPolicy: normalizeStoredTaskPolicy(
              parseJson(row['task_policy_json']),
              normalizeTaskTier(row['task_tier'], DEFAULT_TASK_TIER),
            ),
          }
        : {}),
    };
  }

  createTaskHandoff(input: {
    readonly domainId: string;
    readonly taskId: string;
    readonly originSessionId?: string;
    readonly taskStatus: TaskStatus;
    readonly outcome: TaskHandoffOutcome;
    readonly headline: string;
    readonly summaryMarkdown: string;
    readonly artifacts?: readonly string[];
    readonly followUpHint?: string;
    readonly quickActions?: readonly TaskQuickAction[];
    readonly summarySource: TaskHandoffSummarySource;
    readonly deliveryState?: TaskHandoffDeliveryState;
    readonly durationMs?: number;
  }): TaskHandoffView {
    const id = newId('hof');
    const now = nowIso();
    const deliveryState: TaskHandoffDeliveryState = input.deliveryState ?? 'pending';
    this.db.exec('BEGIN;');
    try {
      if (deliveryState === 'pending') {
        this.db
          .prepare(
            "UPDATE task_handoffs SET delivery_state = 'superseded', updated_at = ? WHERE task_id = ? AND delivery_state = 'pending'",
          )
          .run(now, input.taskId);
      }
      this.db
        .prepare(`
          INSERT INTO task_handoffs (
            id, domain_id, task_id, origin_session_id, task_status, outcome,
            headline, summary_markdown, artifacts_json, follow_up_hint, quick_actions_json,
            summary_source, delivery_state, duration_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.domainId,
          input.taskId,
          input.originSessionId ?? null,
          input.taskStatus,
          input.outcome,
          input.headline,
          input.summaryMarkdown,
          JSON.stringify(input.artifacts ?? []),
          input.followUpHint ?? null,
          JSON.stringify(input.quickActions ?? []),
          input.summarySource,
          deliveryState,
          Math.max(0, Math.floor(input.durationMs ?? 0)),
          now,
          now,
        );
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.getTaskHandoffById(id)!;
  }

  getTaskHandoffById(id: string): TaskHandoffView | undefined {
    const row = this.db
      .prepare(`
        SELECT h.*, t.code AS task_code, t.title AS task_title, t.tier AS task_tier, t.status AS current_task_status, t.policy_json AS task_policy_json
        FROM task_handoffs h
        INNER JOIN tasks t ON t.id = h.task_id
        WHERE h.id = ?
      `)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTaskHandoffView(row) : undefined;
  }

  getLatestTaskHandoff(taskId: string): TaskHandoffView | undefined {
    const row = this.db
      .prepare(`
        SELECT h.*, t.code AS task_code, t.title AS task_title, t.tier AS task_tier, t.status AS current_task_status, t.policy_json AS task_policy_json
        FROM task_handoffs h
        INNER JOIN tasks t ON t.id = h.task_id
        WHERE h.task_id = ?
        ORDER BY h.created_at DESC, h.rowid DESC
        LIMIT 1
      `)
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTaskHandoffView(row) : undefined;
  }

  listTaskHandoffs(filter?: {
    readonly domainId?: string;
    readonly taskId?: string;
    readonly deliveryState?: TaskHandoffDeliveryState;
    readonly limit?: number;
  }): TaskHandoffView[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.domainId) {
      clauses.push('h.domain_id = ?');
      params.push(filter.domainId);
    }
    if (filter?.taskId) {
      clauses.push('h.task_id = ?');
      params.push(filter.taskId);
    }
    if (filter?.deliveryState) {
      clauses.push('h.delivery_state = ?');
      params.push(filter.deliveryState);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ?? 50;
    const rows = this.db
      .prepare(`
        SELECT h.*, t.code AS task_code, t.title AS task_title, t.tier AS task_tier, t.status AS current_task_status, t.policy_json AS task_policy_json
        FROM task_handoffs h
        INNER JOIN tasks t ON t.id = h.task_id
        ${where}
        ORDER BY h.created_at DESC, h.rowid DESC
        LIMIT ?
      `)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskHandoffView(r));
  }

  updateTaskHandoffState(
    ids: readonly string[],
    state: TaskHandoffDeliveryState,
    meta?: {
      readonly digestedSessionId?: string;
      readonly digestedMessageId?: string;
    },
  ): number {
    const uniqueIds = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const now = nowIso();
    let updated = 0;
    const stmt = this.db.prepare(`
      UPDATE task_handoffs
      SET delivery_state = ?,
          digested_session_id = COALESCE(?, digested_session_id),
          digested_message_id = COALESCE(?, digested_message_id),
          updated_at = ?
      WHERE id = ?
    `);
    this.db.exec('BEGIN;');
    try {
      for (const id of uniqueIds) {
        const res = stmt.run(
          state,
          meta?.digestedSessionId ?? null,
          meta?.digestedMessageId ?? null,
          now,
          id,
        );
        updated += Number(res.changes);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return updated;
  }

  markTaskHandoffsSummarized(
    ids: readonly string[],
    meta: {
      readonly digestedSessionId: string;
      readonly digestedMessageId?: string;
    },
  ): number {
    const uniqueIds = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const now = nowIso();
    let updated = 0;
    const stmt = this.db.prepare(`
      UPDATE task_handoffs
      SET digested_session_id = COALESCE(?, digested_session_id),
          digested_message_id = COALESCE(?, digested_message_id),
          updated_at = ?
      WHERE id = ? AND delivery_state = 'pending'
    `);
    this.db.exec('BEGIN;');
    try {
      for (const id of uniqueIds) {
        const res = stmt.run(meta.digestedSessionId, meta.digestedMessageId ?? null, now, id);
        updated += Number(res.changes);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return updated;
  }

  dismissPendingHandoffsForTask(taskId: string): number {
    const now = nowIso();
    const res = this.db
      .prepare(
        "UPDATE task_handoffs SET delivery_state = 'dismissed', updated_at = ? WHERE task_id = ? AND delivery_state = 'pending'",
      )
      .run(now, taskId);
    return Number(res.changes);
  }

  // ---- Task Wrapups (Structured Knowledge, Lessons & Follow-up Tracking) ----

  private normalizeWrapupStrings(
    items: readonly unknown[] | undefined,
    maxItems = 20,
    maxLen = 500,
  ): string[] {
    if (!Array.isArray(items)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of items) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw.replace(/\s+/gu, ' ').trim();
      if (!cleaned) continue;
      const clipped = cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
      if (seen.has(clipped)) continue;
      seen.add(clipped);
      out.push(clipped);
      if (out.length >= maxItems) break;
    }
    return out;
  }

  private normalizeWrapupFollowUps(
    items: readonly Partial<TaskWrapupFollowUp>[] | undefined,
    maxItems = 20,
  ): TaskWrapupFollowUp[] {
    if (!Array.isArray(items)) return [];
    const out: TaskWrapupFollowUp[] = [];
    const usedIds = new Set<string>();
    let seq = 1;
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const rawTitle = typeof raw.title === 'string' ? raw.title.replace(/\s+/gu, ' ').trim() : '';
      if (!rawTitle) continue;
      const title = rawTitle.length > 300 ? `${rawTitle.slice(0, 299)}…` : rawTitle;
      const rawCat = typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : 'followup';
      const category: WrapupFollowUpCategory = (
        WRAPUP_FOLLOWUP_CATEGORIES as readonly string[]
      ).includes(rawCat)
        ? (rawCat as WrapupFollowUpCategory)
        : 'followup';
      const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'open';
      const status: WrapupFollowUpStatus = (
        WRAPUP_FOLLOWUP_STATUSES as readonly string[]
      ).includes(rawStatus)
        ? (rawStatus as WrapupFollowUpStatus)
        : 'open';
      const rawPrio = typeof raw.priority === 'string' ? raw.priority.trim().toLowerCase() : '';
      const priority: WrapupFollowUpPriority | undefined = (
        WRAPUP_FOLLOWUP_PRIORITIES as readonly string[]
      ).includes(rawPrio)
        ? (rawPrio as WrapupFollowUpPriority)
        : undefined;
      let id =
        typeof raw.id === 'string' && raw.id.trim()
          ? raw.id.trim().slice(0, 32)
          : `F-${seq}`;
      while (usedIds.has(id)) {
        seq += 1;
        id = `F-${seq}`;
      }
      usedIds.add(id);
      seq += 1;
      const linkedTaskCode =
        typeof raw.linkedTaskCode === 'string' && raw.linkedTaskCode.trim()
          ? raw.linkedTaskCode.trim().slice(0, 32)
          : undefined;
      const rawNote = typeof raw.note === 'string' ? raw.note.replace(/\s+/gu, ' ').trim() : '';
      const note = rawNote
        ? rawNote.length > 400
          ? `${rawNote.slice(0, 399)}…`
          : rawNote
        : undefined;
      out.push({
        id,
        title,
        category,
        ...(priority ? { priority } : {}),
        status,
        ...(linkedTaskCode ? { linkedTaskCode } : {}),
        ...(note ? { note } : {}),
      });
      if (out.length >= maxItems) break;
    }
    return out;
  }

  private mapTaskWrapup(row: Record<string, unknown>): TaskWrapupRecord {
    const taskCode = asOptString(row['task_code']);
    const taskTitle = asOptString(row['task_title']);
    return {
      id: asString(row['id']),
      taskId: asString(row['task_id']),
      ...(taskCode ? { taskCode } : {}),
      ...(taskTitle ? { taskTitle } : {}),
      domainId: asString(row['domain_id']),
      deliverySummary: asString(row['delivery_summary']),
      knowledgeAdded: this.normalizeWrapupStrings(
        parseJson<unknown[]>(row['knowledge_added_json']),
      ),
      knowledgeCorrected: this.normalizeWrapupStrings(
        parseJson<unknown[]>(row['knowledge_corrected_json']),
      ),
      lessonsLearned: this.normalizeWrapupStrings(
        parseJson<unknown[]>(row['lessons_learned_json']),
      ),
      followUps: this.normalizeWrapupFollowUps(
        parseJson<Partial<TaskWrapupFollowUp>[]>(row['follow_ups_json']),
      ),
      externalSyncNotes: this.normalizeWrapupStrings(
        parseJson<unknown[]>(row['external_sync_notes_json']),
      ),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  private mergeWrapupFollowUps(
    existing: readonly TaskWrapupFollowUp[],
    incoming: readonly Partial<TaskWrapupFollowUp>[],
    maxItems = 30,
  ): TaskWrapupFollowUp[] {
    const merged: TaskWrapupFollowUp[] = [...existing];
    const usedIds = new Set(merged.map((f) => f.id));
    let seq = 1;
    for (const id of usedIds) {
      const m = /^F-(\d+)$/u.exec(id);
      if (m?.[1]) {
        const parsed = Number.parseInt(m[1], 10);
        if (Number.isFinite(parsed) && parsed >= seq) {
          seq = parsed + 1;
        }
      }
    }

    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object') continue;
      const rawTitle = typeof raw.title === 'string' ? raw.title.replace(/\s+/gu, ' ').trim() : '';
      if (!rawTitle) continue;
      const title = rawTitle.length > 300 ? `${rawTitle.slice(0, 299)}…` : rawTitle;
      const explicitId =
        typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 32) : undefined;
      const existingIdx = explicitId ? merged.findIndex((f) => f.id === explicitId) : -1;
      const prev = existingIdx >= 0 ? merged[existingIdx] : undefined;

      const rawCat =
        typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : undefined;
      const category: WrapupFollowUpCategory =
        rawCat && (WRAPUP_FOLLOWUP_CATEGORIES as readonly string[]).includes(rawCat)
          ? (rawCat as WrapupFollowUpCategory)
          : prev?.category ?? 'followup';

      const rawStatus =
        typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : undefined;
      const status: WrapupFollowUpStatus =
        rawStatus && (WRAPUP_FOLLOWUP_STATUSES as readonly string[]).includes(rawStatus)
          ? (rawStatus as WrapupFollowUpStatus)
          : prev?.status ?? 'open';

      const rawPrio =
        typeof raw.priority === 'string' ? raw.priority.trim().toLowerCase() : undefined;
      const priority: WrapupFollowUpPriority | undefined =
        rawPrio !== undefined
          ? (WRAPUP_FOLLOWUP_PRIORITIES as readonly string[]).includes(rawPrio)
            ? (rawPrio as WrapupFollowUpPriority)
            : undefined
          : prev?.priority;

      const linkedTaskCode =
        typeof raw.linkedTaskCode === 'string'
          ? raw.linkedTaskCode.trim().slice(0, 32) || undefined
          : prev?.linkedTaskCode;

      const note =
        typeof raw.note === 'string'
          ? (() => {
              const cleaned = raw.note.replace(/\s+/gu, ' ').trim();
              if (!cleaned) return undefined;
              return cleaned.length > 400 ? `${cleaned.slice(0, 399)}…` : cleaned;
            })()
          : prev?.note;

      if (existingIdx >= 0 && explicitId) {
        merged[existingIdx] = {
          id: explicitId,
          title,
          category,
          ...(priority ? { priority } : {}),
          status,
          ...(linkedTaskCode ? { linkedTaskCode } : {}),
          ...(note ? { note } : {}),
        };
        continue;
      }

      if (merged.length >= maxItems) break;

      let id = explicitId ?? `F-${seq}`;
      while (usedIds.has(id)) {
        seq += 1;
        id = `F-${seq}`;
      }
      usedIds.add(id);
      if (id === `F-${seq}`) seq += 1;

      merged.push({
        id,
        title,
        category,
        ...(priority ? { priority } : {}),
        status,
        ...(linkedTaskCode ? { linkedTaskCode } : {}),
        ...(note ? { note } : {}),
      });
    }
    return merged.slice(0, maxItems);
  }

  upsertTaskWrapup(input: UpsertTaskWrapupInput): TaskWrapupRecord {
    const existing = this.getTaskWrapup(input.taskId);
    const now = nowIso();
    const deliverySummaryRaw =
      input.deliverySummary !== undefined
        ? input.deliverySummary.replace(/\s+/gu, ' ').trim()
        : existing?.deliverySummary ?? '';
    const deliverySummary =
      deliverySummaryRaw.length > 1000
        ? `${deliverySummaryRaw.slice(0, 999)}…`
        : deliverySummaryRaw;
    const knowledgeAdded =
      input.knowledgeAdded !== undefined
        ? this.normalizeWrapupStrings(input.knowledgeAdded)
        : existing?.knowledgeAdded ?? [];
    const knowledgeCorrected =
      input.knowledgeCorrected !== undefined
        ? this.normalizeWrapupStrings(input.knowledgeCorrected)
        : existing?.knowledgeCorrected ?? [];
    const lessonsLearned =
      input.lessonsLearned !== undefined
        ? this.normalizeWrapupStrings(input.lessonsLearned)
        : existing?.lessonsLearned ?? [];
    const followUps =
      input.followUps !== undefined
        ? input.replaceFollowUps
          ? this.normalizeWrapupFollowUps(input.followUps)
          : this.mergeWrapupFollowUps(existing?.followUps ?? [], input.followUps)
        : existing?.followUps ?? [];
    const externalSyncNotes =
      input.externalSyncNotes !== undefined
        ? this.normalizeWrapupStrings(input.externalSyncNotes)
        : existing?.externalSyncNotes ?? [];

    if (existing) {
      this.db
        .prepare(`
          UPDATE task_wrapups
          SET delivery_summary = ?,
              knowledge_added_json = ?,
              knowledge_corrected_json = ?,
              lessons_learned_json = ?,
              follow_ups_json = ?,
              external_sync_notes_json = ?,
              updated_at = ?
          WHERE task_id = ?
        `)
        .run(
          deliverySummary,
          JSON.stringify(knowledgeAdded),
          JSON.stringify(knowledgeCorrected),
          JSON.stringify(lessonsLearned),
          JSON.stringify(followUps),
          JSON.stringify(externalSyncNotes),
          now,
          input.taskId,
        );
    } else {
      const id = newId('wrp');
      this.db
        .prepare(`
          INSERT INTO task_wrapups (
            id, task_id, domain_id, delivery_summary,
            knowledge_added_json, knowledge_corrected_json, lessons_learned_json,
            follow_ups_json, external_sync_notes_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.taskId,
          input.domainId,
          deliverySummary,
          JSON.stringify(knowledgeAdded),
          JSON.stringify(knowledgeCorrected),
          JSON.stringify(lessonsLearned),
          JSON.stringify(followUps),
          JSON.stringify(externalSyncNotes),
          now,
          now,
        );
    }
    return this.getTaskWrapup(input.taskId)!;
  }

  getTaskWrapup(taskId: string): TaskWrapupRecord | undefined {
    const row = this.db
      .prepare(`
        SELECT w.*, t.code AS task_code, t.title AS task_title
        FROM task_wrapups w
        INNER JOIN tasks t ON t.id = w.task_id
        WHERE w.task_id = ?
      `)
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTaskWrapup(row) : undefined;
  }

  deleteTaskWrapup(taskId: string): boolean {
    const res = this.db.prepare('DELETE FROM task_wrapups WHERE task_id = ?').run(taskId);
    return res.changes > 0;
  }

  listDomainTaskWrapups(
    domainId: string,
    options?: { readonly limit?: number; readonly onlyWithOpenFollowUps?: boolean },
  ): TaskWrapupRecord[] {
    const limit = Math.min(Math.max(options?.limit ?? 10, 1), 50);
    const rows = this.db
      .prepare(`
        SELECT w.*, t.code AS task_code, t.title AS task_title
        FROM task_wrapups w
        INNER JOIN tasks t ON t.id = w.task_id
        WHERE w.domain_id = ?
        ORDER BY w.updated_at DESC, w.rowid DESC
        LIMIT ?
      `)
      .all(domainId, options?.onlyWithOpenFollowUps ? Math.max(limit * 3, 30) : limit) as Array<
      Record<string, unknown>
    >;
    const mapped = rows.map((r) => this.mapTaskWrapup(r));
    if (!options?.onlyWithOpenFollowUps) return mapped;
    return mapped.filter((w) => w.followUps.some((f) => f.status === 'open')).slice(0, limit);
  }

  resolveTaskWrapupFollowUps(
    taskId: string,
    followUpIds: readonly string[],
    options?: { readonly status?: WrapupFollowUpStatus; readonly linkedTaskCode?: string; readonly note?: string },
  ): TaskWrapupRecord | undefined {
    const existing = this.getTaskWrapup(taskId);
    if (!existing) return undefined;
    const idSet = new Set(followUpIds.map((id) => id.trim().toLowerCase()).filter(Boolean));
    if (idSet.size === 0) return existing;
    const targetStatus: WrapupFollowUpStatus = options?.status ?? 'resolved';
    let changed = false;
    const updatedFollowUps = existing.followUps.map((f) => {
      if (!idSet.has(f.id.toLowerCase())) return f;
      changed = true;
      return {
        ...f,
        status: targetStatus,
        ...(options?.linkedTaskCode ? { linkedTaskCode: options.linkedTaskCode } : {}),
        ...(options?.note
          ? { note: f.note ? `${f.note} · ${options.note}` : options.note }
          : {}),
      };
    });
    if (!changed) return existing;
    return this.upsertTaskWrapup({
      taskId: existing.taskId,
      domainId: existing.domainId,
      followUps: updatedFollowUps,
    });
  }
}

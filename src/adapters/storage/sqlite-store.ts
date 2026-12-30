import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { HarnessKind } from 'harnix';
import { normalizeLanguagePreference } from '../../domain/i18n.js';
import { normalizeOutputMode } from '../../domain/output-mode.js';
import {
  DEFAULT_UI_PREFERENCES,
  DEFAULT_WORK_SESSION_POLICY,
  SESSION_QUICK_ACTION_KINDS,
  WRAPUP_FOLLOWUP_CATEGORIES,
  WRAPUP_FOLLOWUP_PRIORITIES,
  WRAPUP_FOLLOWUP_STATUSES,
  clampMainOffloadElapsedMs,
  clampMainOffloadSteps,
  isMainReasoningEffort,
  isSessionHandoffDispositionKind,
  mapLegacyTaskStatusToWorkSessionStatus,
  normalizeDeliveryMode,
  normalizePermissionMode,
  normalizeSafeReadonlyScripts,
  normalizeSessionStyle,
  normalizeSessionTaskKind,
  normalizeSessionTaskOrigin,
  normalizeSessionTaskStatus,
  normalizeStoredDomainPolicy,
  normalizeStoredKnowledgeRetrievalSnapshot,
  normalizeStoredRoleFailoverState,
  normalizeStoredWorkflowSteps,
  normalizeStoredWorkSessionPolicy,
  normalizeStoredWorktree,
  resolveWorkSessionPolicy,
  validateDomainPolicy,
  type AgentBinding,
  type BoardTab,
  type CouncilRunPayload,
  type CreateDecisionLogInput,
  type CreateDomainInput,
  type DecisionConfidence,
  type DecisionFeedback,
  type DecisionLogRecord,
  type DecisionScenario,
  type DecisionScenarioStats,
  type DecisionSource,
  type DecisionStatsSummary,
  type DeleteDomainOptions,
  type DeleteDomainResult,
  type Domain,
  type DomainPolicy,
  DECISION_CONFIDENCES,
  DECISION_SCENARIOS,
  DECISION_SOURCES,
  type MessageRole,
  type PermissionMode,
  type PlanSections,
  type ProviderConfig,
  type ProviderKind,
  type ReviewFindingRecord,
  type ReviewFindingSeverity,
  type ReviewFindingStatus,
  type RoleDelegationMode,
  type RoleDelegationRecord,
  type RoleDelegationStatus,
  type RoleId,
  type RoleSessionFailoverState,
  type RunEventRecord,
  type RunRecord,
  type SingleBindingRoleId,
  type Session,
  type SessionArchiveFilter,
  type SessionCheckpoint,
  type SessionHandoffDeliveryState,
  type SessionHandoffDispositionInput,
  type SessionHandoffDispositionKind,
  type SessionHandoffOutcome,
  type SessionHandoffSummarySource,
  type SessionHandoffView,
  type SessionKind,
  type SessionPlan,
  type SessionPlanStatus,
  type SessionQuickAction,
  type SessionQuickActionKind,
  type SessionTask,
  type SessionTaskKind,
  type SessionTaskOrigin,
  type SessionTaskScopeType,
  type SessionTaskStatus,
  type SessionWrapupFollowUp,
  type SessionWrapupRecord,
  type SpecialistRoleId,
  type StoredMessage,
  type StoredUsage,
  type TaskAcceptanceResultKind,
  type TaskAcceptanceResultRecord,
  type TaskAcceptanceSpec,
  type UiPreferences,
  type UpdateDomainInput,
  type UpsertSessionWrapupInput,
  type WorkflowStep,
  type WorkSession,
  type WorkSessionKnowledgeRetrievalSnapshot,
  type WorkSessionPolicy,
  type WorkSessionPolicyPatch,
  type WorkSessionStatus,
  type WorkSessionTransitionActor,
  type WorkSessionTransitionRecord,
  type WorktreeInfo,
  type WrapupFollowUpCategory,
  type WrapupFollowUpPriority,
  type WrapupFollowUpStatus,
} from '../../domain/types.js';
import {
  extractFinishedRunIntervals,
  type DurationInterval,
  type WorkSessionDurationSummary,
} from '../../domain/session-duration.js';
import {
  aggregateTokenUsage,
  EMPTY_TOKEN_USAGE_STATS,
  EMPTY_WORK_SESSION_TOKEN_USAGE_SUMMARY,
  mergeTokenUsageStats,
  normalizeUsageRecord,
  type TokenUsageStats,
  type WorkSessionTokenUsageSummary,
} from '../../domain/token-usage.js';
import {
  computeVerifiableModelCostUsd,
  DEFAULT_MODEL_PRICING_RATES,
  PRICING_TABLE_VERSION,
  type CostVerificationStatus,
  type FixedWindowActivityCounts,
  type FixedWindowContextWarmth,
  type FixedWindowHandoffCounts,
  type FixedWindowRunCategory,
  type FixedWindowTokenMetrics,
  type FixedWindowUsageGroup,
  type FixedWindowUsageOptions,
  type FixedWindowUsageReport,
  type LocalTokenUsageReport,
  type LocalTokenUsageRow,
  type LocalUsageCostSummary,
  type LocalUsageRunBreakdown,
  type LocalUsageTopDriver,
  type ModelPricingRate,
} from '../../domain/usage-command.js';
import { resolveOrcHome } from '../secrets/secret-store.js';
import type {
  SyncConflictReason,
  SyncConflictRecord,
  SyncConflictResolution,
  SyncEntityPayload,
  SyncEntityType,
  SyncEntityVersionRecord,
  SyncOp,
} from '../../domain/sync.js';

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

function parseJsonSafe<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function parseStoredUsage(raw: unknown): StoredUsage | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as StoredUsage) : undefined;
  } catch {
    return undefined;
  }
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

const GENERIC_MCP_WRAPPER_TOOLS = new Set([
  'call_mcp_tool',
  'mcp_call',
  'use_mcp_tool',
  'invoke_mcp_tool',
  'mcp_tool',
]);

function normalizeToolLeafName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parenIdx = trimmed.indexOf('(');
  const base = parenIdx >= 0 ? trimmed.slice(0, parenIdx).trim() : trimmed;
  const parts = base.split(/__|[:./]/u).filter(Boolean);
  return (parts[parts.length - 1] ?? base).toLowerCase();
}

function isTaskWaitToolEvent(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  const rawToolName = typeof payload['toolName'] === 'string' ? payload['toolName'] : '';
  const leaf = normalizeToolLeafName(rawToolName);
  if (leaf === 'task_wait') return true;
  if (GENERIC_MCP_WRAPPER_TOOLS.has(leaf)) {
    const input = payload['input'];
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const rec = input as Record<string, unknown>;
      for (const key of ['ToolName', 'toolName', 'tool_name', 'name']) {
        const val = rec[key];
        if (typeof val === 'string' && normalizeToolLeafName(val) === 'task_wait') {
          return true;
        }
      }
    }
    const title = payload['title'];
    if (typeof title === 'string' && /\btask_wait\b/iu.test(title)) {
      return true;
    }
  }
  return false;
}

function hasKnownTokenUsage(stats: TokenUsageStats): boolean {
  return (
    stats.runCount > 0 &&
    (stats.totalTokens > 0 ||
      stats.inputTokens > 0 ||
      stats.outputTokens > 0 ||
      stats.cacheReadTokens > 0 ||
      stats.cacheWriteTokens > 0 ||
      stats.thoughtTokens > 0)
  );
}

function buildFixedWindowTokenMetrics(
  knownUsages: readonly TokenUsageStats[],
  unknownUsageRunCount: number,
): FixedWindowTokenMetrics {
  const knownUsageRunCount = knownUsages.length;
  const totalRunCount = knownUsageRunCount + unknownUsageRunCount;

  if (totalRunCount === 0) {
    return {
      totalRunCount: 0,
      knownUsageRunCount: 0,
      unknownUsageRunCount: 0,
      usageCoverage: 'empty',
      inputTokens: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
    };
  }

  if (knownUsageRunCount === 0) {
    return {
      totalRunCount,
      knownUsageRunCount: 0,
      unknownUsageRunCount,
      usageCoverage: 'unknown',
      inputTokens: null,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      thoughtTokens: null,
      totalTokens: null,
    };
  }

  const agg = aggregateTokenUsage(knownUsages);
  return {
    totalRunCount,
    knownUsageRunCount,
    unknownUsageRunCount,
    usageCoverage: unknownUsageRunCount > 0 ? 'partial' : 'complete',
    knownUsage: agg,
    inputTokens: agg.inputTokens,
    uncachedInputTokens: agg.uncachedInputTokens,
    cacheReadTokens: agg.cacheReadTokens,
    cacheWriteTokens: agg.cacheWriteTokens,
    outputTokens: agg.outputTokens,
    thoughtTokens: agg.thoughtTokens,
    totalTokens: agg.totalTokens,
    ...(agg.cacheHitRate !== undefined ? { cacheHitRate: agg.cacheHitRate } : {}),
  };
}

function normalizeWindowTimestamp(raw: string | undefined, label: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ${label} timestamp '${raw}': expected an ISO-8601 date/time string.`);
  }
  return new Date(ms).toISOString();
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

export class WorkSessionLeaseConflictError extends Error {
  readonly code = 'WORK_SESSION_LEASE_CONFLICT';
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly holderPid?: number;
  readonly holderToken?: string;
  readonly heartbeatAt?: string;

  constructor(info: {
    readonly workSessionId: string;
    readonly sessionCode: string;
    readonly holderPid?: number;
    readonly holderToken?: string;
    readonly heartbeatAt?: string;
  }) {
    const holder =
      info.holderPid !== undefined
        ? `PID ${info.holderPid}`
        : info.holderToken ?? 'another active runner';
    super(
      `Work session '${info.sessionCode}' is already running (held by ${holder}${info.heartbeatAt ? `, heartbeat ${info.heartbeatAt}` : ''}).`,
    );
    this.name = 'WorkSessionLeaseConflictError';
    this.workSessionId = info.workSessionId;
    this.sessionCode = info.sessionCode;
    if (info.holderPid !== undefined) this.holderPid = info.holderPid;
    if (info.holderToken !== undefined) this.holderToken = info.holderToken;
    if (info.heartbeatAt !== undefined) this.heartbeatAt = info.heartbeatAt;
  }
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
];

export const LATEST_MIGRATION_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export const DEFAULT_RUN_EVENTS_RETENTION_DAYS = 14;
export const DEFAULT_RUN_EVENTS_MAX_ROWS = 20_000;
export const DEFAULT_DECISION_LOGS_RETENTION_DAYS = 14;
export const DEFAULT_DECISION_LOGS_MAX_ROWS = 5_000;
export const DEFAULT_MIGRATION_BACKUP_KEEP = 2;
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const STARTUP_VACUUM_BUSY_TIMEOUT_MS = 250;
export const DEFAULT_VACUUM_MIN_FREELIST_BYTES = 20 * 1024 * 1024;
export const DEFAULT_VACUUM_MIN_FREELIST_RATIO = 0.3;

export interface CompactDatabaseResult {
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly freelistPages: number;
  readonly vacuumed: boolean;
}

export interface SqliteStoreOptions {
  readonly dbPath?: string;
  readonly orcHome?: string;
  readonly runEventsRetentionDays?: number;
  readonly runEventsMaxRows?: number;
  readonly decisionLogsRetentionDays?: number;
  readonly decisionLogsMaxRows?: number;
  readonly maxMigrationBackups?: number;
  readonly vacuumMinFreelistBytes?: number;
  readonly vacuumMinFreelistRatio?: number;
  readonly skipAutoMaintenance?: boolean;
}

export class SqliteStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private inWriteTransaction = false;
  private savepointSeq = 0;
  private readonly runEventsRetentionDays: number;
  private readonly runEventsMaxRows: number;
  private readonly decisionLogsRetentionDays: number;
  private readonly decisionLogsMaxRows: number;
  private readonly maxMigrationBackups: number;
  private readonly vacuumMinFreelistBytes: number;
  private readonly vacuumMinFreelistRatio: number;
  private readonly stmtCache = new Map<string, StatementSync>();
  private inImmediateTransaction = false;

  constructor(options: SqliteStoreOptions = {}) {
    this.runEventsRetentionDays =
      options.runEventsRetentionDays ?? DEFAULT_RUN_EVENTS_RETENTION_DAYS;
    this.runEventsMaxRows = options.runEventsMaxRows ?? DEFAULT_RUN_EVENTS_MAX_ROWS;
    this.decisionLogsRetentionDays =
      options.decisionLogsRetentionDays ?? DEFAULT_DECISION_LOGS_RETENTION_DAYS;
    this.decisionLogsMaxRows = options.decisionLogsMaxRows ?? DEFAULT_DECISION_LOGS_MAX_ROWS;
    this.maxMigrationBackups = options.maxMigrationBackups ?? DEFAULT_MIGRATION_BACKUP_KEEP;
    this.vacuumMinFreelistBytes =
      options.vacuumMinFreelistBytes ?? DEFAULT_VACUUM_MIN_FREELIST_BYTES;
    this.vacuumMinFreelistRatio =
      options.vacuumMinFreelistRatio ?? DEFAULT_VACUUM_MIN_FREELIST_RATIO;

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
      this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA temp_store = MEMORY;');
      this.db.exec('PRAGMA cache_size = -16384;');
    }

    const didUpgradeExistingDb = this.migrate();
    this.seedDefaults();
    if (!didUpgradeExistingDb && !options.skipAutoMaintenance && this.dbPath !== ':memory:') {
      try {
        this.pruneOldRunEvents();
      } catch {
        // Non-fatal startup maintenance
      }
      try {
        this.pruneOldDecisionLogs();
      } catch {
        // Non-fatal startup maintenance
      }
      try {
        this.rotateMigrationBackups(this.maxMigrationBackups);
      } catch {
        // Non-fatal startup maintenance
      }
      try {
        this.reclaimFreelistIfNeeded({ busyTimeoutMs: STARTUP_VACUUM_BUSY_TIMEOUT_MS });
      } catch {
        // Non-fatal startup maintenance
      }
    }
  }

  close(): void {
    this.stmtCache.clear();
    this.db.close();
  }

  private prepareCached(sql: string): StatementSync {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  private hasColumn(table: string, column: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === column);
  }

  private migrate(): boolean {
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
      this.rotateMigrationBackups(this.maxMigrationBackups);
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
          if (shouldRunSql && migration.afterSql) {
            migration.afterSql(this.db);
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
          throw new Error(
            `Foreign key check failed after migration v${migration.version}: ${JSON.stringify(violations.slice(0, 5))}`,
          );
        }
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_runs_work_session ON runs(work_session_id);
      CREATE INDEX IF NOT EXISTS idx_runs_session_task ON runs(session_task_id);
    `);
    return pendingMigrations.length > 0 && initialApplied.size > 0;
  }

  private seedDefaults(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM domains').get() as {
      cnt: number;
    };
    if (asNumber(countRow.cnt) > 0) return;

    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const recheck = this.db.prepare('SELECT COUNT(*) AS cnt FROM domains').get() as {
        cnt: number;
      };
      if (asNumber(recheck.cnt) === 0) {
        this.db
          .prepare(`
            INSERT INTO domains (id, slug, name, description, is_active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(newId('dom'), 'default', 'Default', 'Default workspace domain', 1, now, now);
        this.db
          .prepare(`
            INSERT INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(domain_slug) DO UPDATE SET
              default_cwd = excluded.default_cwd,
              is_active = excluded.is_active,
              updated_at = excluded.updated_at
          `)
          .run('default', null, 1, now);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  // ---- Domains ----

  private static readonly DOMAIN_SELECT_SQL = `
    SELECT
      d.*,
      CASE WHEN l.domain_slug IS NOT NULL THEN l.default_cwd ELSE d.default_cwd END AS effective_default_cwd,
      CASE WHEN l.domain_slug IS NOT NULL THEN l.is_active ELSE d.is_active END AS effective_is_active,
      COALESCE(l.updated_at, d.updated_at) AS effective_local_updated_at
    FROM domains d
    LEFT JOIN local_domain_overrides l ON l.domain_slug = d.slug
  `;

  private mapDomain(row: Record<string, unknown>): Domain {
    const rawDefaultCwd =
      'effective_default_cwd' in row ? row['effective_default_cwd'] : row['default_cwd'];
    const rawIsActive =
      'effective_is_active' in row ? row['effective_is_active'] : row['is_active'];
    const defaultCwd = asOptString(rawDefaultCwd);
    const systemPrompt = asOptString(row['system_prompt']);
    const defaultBinding = parseJson<AgentBinding>(row['default_binding_json']);
    const allowedProviders = parseJson<string[]>(row['allowed_providers_json']);
    const envPassthrough = parseJson<string[]>(row['env_passthrough_json']);
    const policy = normalizeStoredDomainPolicy(parseJson<unknown>(row['policy_json']));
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
      ...(policy !== undefined ? { policy } : {}),
      isActive: asNumber(rawIsActive) === 1,
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  getLocalDomainOverride(slug: string):
    | {
        readonly domainSlug: string;
        readonly defaultCwd?: string;
        readonly isActive: boolean;
        readonly updatedAt: string;
      }
    | undefined {
    const row = this.db
      .prepare('SELECT * FROM local_domain_overrides WHERE domain_slug = ?')
      .get(slug.trim().toLowerCase()) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const defaultCwd = asOptString(row['default_cwd']);
    return {
      domainSlug: asString(row['domain_slug']),
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      isActive: asNumber(row['is_active']) === 1,
      updatedAt: asString(row['updated_at']),
    };
  }

  getDomainLinkedCounts(domainId: string): {
    readonly workSessions: number;
    readonly sessions: number;
  } {
    const wsRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM work_sessions WHERE domain_id = ?')
      .get(domainId) as { cnt: number };
    const sesRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE domain_id = ?')
      .get(domainId) as { cnt: number };
    return {
      workSessions: asNumber(wsRow.cnt),
      sessions: asNumber(sesRow.cnt),
    };
  }

  listDomains(): Domain[] {
    const rows = this.db
      .prepare(`${SqliteStore.DOMAIN_SELECT_SQL} ORDER BY effective_is_active DESC, d.slug ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDomain(r));
  }

  getDomainBySlug(slug: string): Domain | undefined {
    const row = this.db
      .prepare(`${SqliteStore.DOMAIN_SELECT_SQL} WHERE d.slug = ?`)
      .get(slug) as Record<string, unknown> | undefined;
    return row ? this.mapDomain(row) : undefined;
  }

  getDomainById(id: string): Domain | undefined {
    const row = this.prepareCached(`${SqliteStore.DOMAIN_SELECT_SQL} WHERE d.id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDomain(row) : undefined;
  }

  getActiveDomain(): Domain {
    const row = this.db
      .prepare(
        `${SqliteStore.DOMAIN_SELECT_SQL}
         WHERE (CASE WHEN l.domain_slug IS NOT NULL THEN l.is_active ELSE d.is_active END) = 1
         ORDER BY effective_local_updated_at DESC
         LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined;
    if (row) return this.mapDomain(row);
    const first = this.db
      .prepare(`${SqliteStore.DOMAIN_SELECT_SQL} ORDER BY d.slug ASC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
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
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.prepare('UPDATE domains SET is_active = 0').run();
      this.db
        .prepare('UPDATE domains SET is_active = 1, updated_at = ? WHERE id = ?')
        .run(now, target.id);
      this.db.prepare('UPDATE local_domain_overrides SET is_active = 0').run();
      this.db
        .prepare(`
          INSERT INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
          VALUES (?, ?, 1, ?)
          ON CONFLICT(domain_slug) DO UPDATE SET
            is_active = 1,
            updated_at = excluded.updated_at
        `)
        .run(target.slug, target.defaultCwd ?? null, now);
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
    return this.getDomainById(target.id)!;
  }

  createDomain(input: CreateDomainInput): Domain {
    const slug = input.slug.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(slug)) {
      throw new Error(
        `Invalid domain slug '${input.slug}'. Use 1-32 lowercase letters, digits, '-' or '_'.`,
      );
    }
    if (this.getDomainBySlug(slug)) {
      throw new Error(`Domain '${slug}' already exists`);
    }
    const validatedPolicy =
      input.policy !== undefined ? validateDomainPolicy(input.policy) : undefined;
    const id = newId('dom');
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          INSERT INTO domains (
            id, slug, name, description, default_cwd, system_prompt,
            default_binding_json, allowed_providers_json, env_passthrough_json,
            policy_json, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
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
          validatedPolicy ? JSON.stringify(validatedPolicy) : null,
          now,
          now,
        );
      this.db
        .prepare(`
          INSERT INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
          VALUES (?, ?, 0, ?)
          ON CONFLICT(domain_slug) DO UPDATE SET
            default_cwd = excluded.default_cwd,
            is_active = excluded.is_active,
            updated_at = excluded.updated_at
        `)
        .run(slug, input.defaultCwd ?? null, now);
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
    return this.getDomainById(id)!;
  }

  updateDomain(slug: string, patch: UpdateDomainInput): Domain {
    const existing = this.getDomainBySlug(slug);
    if (!existing) {
      throw new Error(`Domain '${slug}' not found`);
    }
    const now = nowIso();
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextDesc =
      patch.description !== undefined ? patch.description.trim() : existing.description;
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
    let nextPolicyObj: DomainPolicy | undefined;
    if (patch.policy === null) {
      nextPolicyObj = undefined;
    } else if (patch.policy !== undefined) {
      nextPolicyObj = validateDomainPolicy(patch.policy);
    } else {
      nextPolicyObj = existing.policy;
    }
    const nextPolicy = nextPolicyObj ? JSON.stringify(nextPolicyObj) : null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          UPDATE domains
          SET name = ?, description = ?, default_cwd = ?, system_prompt = ?,
              default_binding_json = ?, allowed_providers_json = ?, env_passthrough_json = ?,
              policy_json = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          nextName,
          nextDesc,
          nextCwd,
          nextPrompt,
          nextBinding,
          nextAllowed,
          nextEnv,
          nextPolicy,
          now,
          existing.id,
        );
      this.db
        .prepare(`
          INSERT INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(domain_slug) DO UPDATE SET
            default_cwd = excluded.default_cwd,
            updated_at = excluded.updated_at
        `)
        .run(existing.slug, nextCwd, existing.isActive ? 1 : 0, now);
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return this.getDomainById(existing.id)!;
  }

  deleteDomain(slug: string, options: DeleteDomainOptions = {}): DeleteDomainResult {
    const normalizedSlug = slug.trim().toLowerCase();
    const target = this.getDomainBySlug(normalizedSlug);
    if (!target) {
      throw new Error(`Domain '${slug}' not found`);
    }

    const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM domains').get() as {
      cnt: number;
    };
    if (asNumber(totalRow.cnt) <= 1) {
      throw new Error(
        `Cannot delete the last remaining domain '${target.slug}'. Create another domain first.`,
      );
    }

    if (target.isActive) {
      throw new Error(
        `Cannot delete active domain '${target.slug}'. Switch to another domain first (e.g. 'orc domain use <slug>').`,
      );
    }

    let dest: Domain | undefined;
    if (options.reassignTo !== undefined && options.reassignTo.trim().length > 0) {
      const destSlug = options.reassignTo.trim().toLowerCase();
      if (destSlug === target.slug) {
        throw new Error(`Cannot reassign domain '${target.slug}' to itself.`);
      }
      dest = this.getDomainBySlug(destSlug);
      if (!dest) {
        throw new Error(`Reassign target domain '${options.reassignTo}' not found`);
      }
    }

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const counts = this.getDomainLinkedCounts(target.id);
      if ((counts.workSessions > 0 || counts.sessions > 0) && !dest && !options.force) {
        throw new Error(
          `Domain '${target.slug}' still has ${counts.workSessions} work session(s) and ${counts.sessions} session(s). Reassign them with '--reassign-to <slug>' or pass '--force' to cascade delete.`,
        );
      }

      if (dest) {
        this.db
          .prepare('UPDATE work_sessions SET domain_id = ? WHERE domain_id = ?')
          .run(dest.id, target.id);
        this.db
          .prepare('UPDATE sessions SET domain_id = ? WHERE domain_id = ?')
          .run(dest.id, target.id);
        this.db
          .prepare('UPDATE session_handoffs SET domain_id = ? WHERE domain_id = ?')
          .run(dest.id, target.id);
        this.db
          .prepare('UPDATE session_wrapups SET domain_id = ? WHERE domain_id = ?')
          .run(dest.id, target.id);
        this.db
          .prepare('UPDATE role_delegations SET domain_id = ? WHERE domain_id = ?')
          .run(dest.id, target.id);
        this.db
          .prepare('UPDATE decision_logs SET domain_id = ? WHERE domain_id = ?')
          .run(dest.id, target.id);
      } else {
        this.db
          .prepare(`
            DELETE FROM session_tasks
            WHERE (scope_type = 'work_session' AND scope_id IN (SELECT id FROM work_sessions WHERE domain_id = ?))
               OR (scope_type = 'main' AND scope_id IN (SELECT id FROM sessions WHERE domain_id = ?))
          `)
          .run(target.id, target.id);
      }

      this.db
        .prepare('DELETE FROM local_domain_overrides WHERE domain_slug = ?')
        .run(target.slug);
      this.db.prepare('DELETE FROM domains WHERE id = ?').run(target.id);
      this.db.exec('COMMIT;');

      return {
        deletedSlug: target.slug,
        deletedId: target.id,
        ...(dest ? { reassignedToSlug: dest.slug } : {}),
        reassignedWorkSessions: dest ? counts.workSessions : 0,
        reassignedSessions: dest ? counts.sessions : 0,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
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

  deleteSetting(key: string): boolean {
    const res = this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    return Number(res.changes) > 0;
  }

  getUiPreferences(): UiPreferences {
    const raw = this.getSetting<Partial<UiPreferences>>('ui_preferences');
    return {
      ...DEFAULT_UI_PREFERENCES,
      ...(raw ?? {}),
      deliveryMode: normalizeDeliveryMode(
        raw?.deliveryMode,
        DEFAULT_UI_PREFERENCES.deliveryMode,
      ),
      dangerGuard:
        typeof raw?.dangerGuard === 'boolean'
          ? raw.dangerGuard
          : DEFAULT_UI_PREFERENCES.dangerGuard,
      safeReadonlyScripts: normalizeSafeReadonlyScripts(raw?.safeReadonlyScripts),
      useWorktree:
        typeof raw?.useWorktree === 'boolean'
          ? raw.useWorktree
          : DEFAULT_UI_PREFERENCES.useWorktree,
      defaultSessionStyle:
        normalizeSessionStyle(raw?.defaultSessionStyle) ??
        DEFAULT_UI_PREFERENCES.defaultSessionStyle,
      mainReasoningEffort: isMainReasoningEffort(raw?.mainReasoningEffort)
        ? raw.mainReasoningEffort
        : DEFAULT_UI_PREFERENCES.mainReasoningEffort,
      mainOffloadMaxReadonlySteps: clampMainOffloadSteps(
        raw?.mainOffloadMaxReadonlySteps,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxReadonlySteps,
      ),
      mainOffloadMaxElapsedMs: clampMainOffloadElapsedMs(
        raw?.mainOffloadMaxElapsedMs,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxElapsedMs,
      ),
      showSessionSidebar:
        typeof raw?.showSessionSidebar === 'boolean'
          ? raw.showSessionSidebar
          : DEFAULT_UI_PREFERENCES.showSessionSidebar,
      outputMode: normalizeOutputMode(raw?.outputMode),
      language: normalizeLanguagePreference(raw?.language),
    };
  }

  updateUiPreferences(
    patch: Partial<Omit<UiPreferences, 'mainBinding'>> & {
      readonly mainBinding?: AgentBinding | undefined;
    },
  ): UiPreferences {
    const current = this.getUiPreferences();
    const merged: Record<string, unknown> = {
      ...current,
      ...patch,
    };
    if ('mainBinding' in patch && patch.mainBinding === undefined) {
      delete merged['mainBinding'];
    }
    const next: UiPreferences = {
      ...(merged as unknown as UiPreferences),
      deliveryMode: normalizeDeliveryMode(
        merged['deliveryMode'],
        DEFAULT_UI_PREFERENCES.deliveryMode,
      ),
      safeReadonlyScripts: normalizeSafeReadonlyScripts(merged['safeReadonlyScripts']),
      defaultSessionStyle:
        normalizeSessionStyle(merged['defaultSessionStyle']) ??
        DEFAULT_UI_PREFERENCES.defaultSessionStyle,
      mainReasoningEffort: isMainReasoningEffort(merged['mainReasoningEffort'])
        ? merged['mainReasoningEffort']
        : DEFAULT_UI_PREFERENCES.mainReasoningEffort,
      mainOffloadMaxReadonlySteps: clampMainOffloadSteps(
        merged['mainOffloadMaxReadonlySteps'],
        DEFAULT_UI_PREFERENCES.mainOffloadMaxReadonlySteps,
      ),
      mainOffloadMaxElapsedMs: clampMainOffloadElapsedMs(
        merged['mainOffloadMaxElapsedMs'],
        DEFAULT_UI_PREFERENCES.mainOffloadMaxElapsedMs,
      ),
      outputMode: normalizeOutputMode(merged['outputMode'] as string | undefined),
      language: normalizeLanguagePreference(merged['language'] as string | undefined),
    };
    this.setSetting('ui_preferences', next);
    return next;
  }

  // ---- Transcript Sessions & Messages ----

  private mapSession(row: Record<string, unknown>): Session {
    const workSessionId = asOptString(row['work_session_id']);
    const sessionTaskId = asOptString(row['session_task_id']);
    const binding = parseJson<AgentBinding>(row['binding_json']);
    const acpSessionId = asOptString(row['acp_session_id']);
    return {
      id: asString(row['id']),
      domainId: asString(row['domain_id']),
      kind: asString(row['kind']) as SessionKind,
      ...(workSessionId !== undefined ? { workSessionId } : {}),
      ...(sessionTaskId !== undefined ? { sessionTaskId } : {}),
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
    readonly workSessionId?: string;
    readonly sessionTaskId?: string;
    readonly title: string;
    readonly binding?: AgentBinding;
    readonly cwd: string;
  }): Session {
    const id = newId('ses');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, domain_id, kind, work_session_id, session_task_id, title, binding_json, cwd, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.domainId,
        input.kind,
        input.workSessionId ?? null,
        input.sessionTaskId ?? null,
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
          .prepare('SELECT * FROM sessions WHERE domain_id = ? AND kind = ? ORDER BY updated_at DESC, rowid DESC')
          .all(domainId, kind) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM sessions WHERE domain_id = ? ORDER BY updated_at DESC, rowid DESC')
          .all(domainId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSession(r));
  }

  updateSession(
    id: string,
    patch: {
      readonly title?: string;
      readonly workSessionId?: string | null;
      readonly sessionTaskId?: string | null;
      readonly binding?: AgentBinding | null;
      readonly acpSessionId?: string | null;
      readonly cwd?: string;
    },
  ): Session {
    const existing = this.getSession(id);
    if (!existing) throw new Error(`Session '${id}' not found`);
    const now = nowIso();
    const nextTitle = patch.title ?? existing.title;
    const nextWsId =
      patch.workSessionId === null
        ? null
        : patch.workSessionId !== undefined
          ? patch.workSessionId
          : (existing.workSessionId ?? null);
    const nextTaskId =
      patch.sessionTaskId === null
        ? null
        : patch.sessionTaskId !== undefined
          ? patch.sessionTaskId
          : (existing.sessionTaskId ?? null);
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
        SET title = ?, work_session_id = ?, session_task_id = ?, binding_json = ?, acp_session_id = ?, cwd = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(nextTitle, nextWsId, nextTaskId, nextBinding, nextAcp, nextCwd, now, id);
    return this.getSession(id)!;
  }

  appendMessage(input: {
    readonly sessionId: string;
    readonly role: MessageRole;
    readonly content: string;
    readonly thinking?: string;
    readonly toolCalls?: readonly unknown[];
    readonly usage?: StoredUsage;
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
      const usage = parseJson<StoredUsage>(row['usage_json']);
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

  // ---- Work Sessions (Layer 2) & Plans ----

  private mapWorkSession(row: Record<string, unknown>): WorkSession {
    const originSessionId = asOptString(row['origin_session_id']);
    const routeReason = asOptString(row['route_reason']);
    const verificationSummary = asOptString(row['verification_summary']);
    const permissionMode = normalizePermissionMode(row['permission_mode']);
    const archivedAt = asOptString(row['archived_at']);
    const activePlanVersion =
      row['active_plan_version'] === null || row['active_plan_version'] === undefined
        ? null
        : asNumber(row['active_plan_version']);
    const policy = normalizeStoredWorkSessionPolicy(parseJson(row['policy_json']));
    const workflowSteps = normalizeStoredWorkflowSteps(parseJson(row['workflow_steps_json']));
    const worktree = normalizeStoredWorktree(parseJson(row['worktree_json']));
    const knowledgeRetrieval = normalizeStoredKnowledgeRetrievalSnapshot(
      parseJsonSafe(row['knowledge_retrieval_json']),
    );
    const roleFailoverState = normalizeStoredRoleFailoverState(
      parseJsonSafe(row['role_failover_json']),
    );

    return {
      id: asString(row['id']),
      domainId: asString(row['domain_id']),
      code: asString(row['code']),
      title: asString(row['title']),
      goal: asString(row['goal']),
      status: mapLegacyTaskStatusToWorkSessionStatus(row['status']),
      policy,
      ...(workflowSteps !== undefined ? { workflowSteps } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      autoCreated: asNumber(row['auto_created']) === 1,
      ...(routeReason !== undefined ? { routeReason } : {}),
      ...(verificationSummary !== undefined ? { verificationSummary } : {}),
      cwd: asString(row['cwd']),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(knowledgeRetrieval !== undefined ? { knowledgeRetrieval } : {}),
      ...(roleFailoverState !== undefined ? { roleFailoverState } : {}),
      ...(originSessionId !== undefined ? { originSessionId } : {}),
      transcriptSessionId: asString(row['transcript_session_id']),
      activePlanVersion,
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  /**
   * Allocates the next globally monotonic `S-n` code, scanning all existing codes
   * (including migrated `P-1..P-34` / `W-*`) so numbering continues seamlessly (`S-35`, ...).
   */
  private nextWorkSessionCode(): string {
    const rows = this.db
      .prepare('SELECT code FROM work_sessions')
      .all() as Array<{ code: string }>;
    let maxNum = 0;
    for (const row of rows) {
      const m = /^[A-Z0-9]+-(\d+)$/iu.exec(row.code.trim());
      if (m?.[1]) {
        const num = Number.parseInt(m[1], 10);
        if (!Number.isNaN(num) && num > maxNum) maxNum = num;
      }
    }
    return `S-${maxNum + 1}`;
  }

  createWorkSession(input: {
    readonly domainId: string;
    readonly title: string;
    readonly goal: string;
    readonly cwd: string;
    readonly status?: WorkSessionStatus;
    readonly worktree?: WorktreeInfo;
    readonly policy?: WorkSessionPolicyPatch;
    readonly workflowSteps?: readonly WorkflowStep[];
    readonly permissionMode?: PermissionMode;
    readonly autoCreated?: boolean;
    readonly routeReason?: string;
    readonly roleFailoverState?: Readonly<Partial<Record<SingleBindingRoleId, RoleSessionFailoverState>>>;
    readonly originSessionId?: string;
    readonly binding?: AgentBinding;
  }): WorkSession {
    const id = newId('wses');
    const code = this.nextWorkSessionCode();
    const now = nowIso();
    const policy = resolveWorkSessionPolicy(DEFAULT_WORK_SESSION_POLICY, input.policy);
    const permissionMode = input.permissionMode ?? null;
    const status: WorkSessionStatus = input.status ?? 'active';
    const normalizedRoleFailover = input.roleFailoverState
      ? normalizeStoredRoleFailoverState(input.roleFailoverState)
      : undefined;

    const transcript = this.createSession({
      domainId: input.domainId,
      kind: 'work',
      workSessionId: id,
      title: `[${code}] ${input.title}`,
      ...(input.binding ? { binding: input.binding } : {}),
      cwd: input.cwd,
    });

    this.db
      .prepare(`
        INSERT INTO work_sessions (
          id, domain_id, code, title, goal, status, policy_json, workflow_steps_json, permission_mode,
          auto_created, route_reason, verification_summary,
          cwd, worktree_json, role_failover_json, origin_session_id, transcript_session_id, active_plan_version,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?)
      `)
      .run(
        id,
        input.domainId,
        code,
        input.title,
        input.goal,
        status,
        JSON.stringify(policy),
        input.workflowSteps && input.workflowSteps.length > 0
          ? JSON.stringify(input.workflowSteps)
          : null,
        permissionMode,
        input.autoCreated ? 1 : 0,
        input.routeReason?.trim() || null,
        input.cwd,
        input.worktree ? JSON.stringify(input.worktree) : null,
        normalizedRoleFailover ? JSON.stringify(normalizedRoleFailover) : null,
        input.originSessionId ?? null,
        transcript.id,
        now,
        now,
      );

    return this.getWorkSessionById(id)!;
  }

  getWorkSessionById(id: string): WorkSession | undefined {
    const row = this.prepareCached('SELECT * FROM work_sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWorkSession(row) : undefined;
  }

  getWorkSessionByTranscriptSessionId(transcriptSessionId: string): WorkSession | undefined {
    const row = this.db
      .prepare('SELECT * FROM work_sessions WHERE transcript_session_id = ?')
      .get(transcriptSessionId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkSession(row) : undefined;
  }

  getWorkSessionByRef(ref: string): WorkSession | undefined {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    const byCode = this.db
      .prepare('SELECT * FROM work_sessions WHERE UPPER(code) = UPPER(?)')
      .get(trimmed) as Record<string, unknown> | undefined;
    if (byCode) return this.mapWorkSession(byCode);
    const byId = this.getWorkSessionById(trimmed);
    if (byId) return byId;
    return this.getWorkSessionByTranscriptSessionId(trimmed);
  }

  listWorkSessions(
    domainId?: string,
    options?: { readonly archived?: SessionArchiveFilter },
  ): WorkSession[] {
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
        : 'ORDER BY updated_at DESC, rowid DESC';
    const rows = this.db
      .prepare(`SELECT * FROM work_sessions ${whereSql} ${orderSql}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkSession(r));
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.inImmediateTransaction) {
      return fn();
    }
    this.inImmediateTransaction = true;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if transaction was already closed
      }
      throw err;
    } finally {
      this.inImmediateTransaction = false;
    }
  }

  updateWorkSession(
    id: string,
    patch: {
      readonly title?: string;
      readonly goal?: string;
      readonly status?: WorkSessionStatus;
      readonly policy?: WorkSessionPolicy;
      readonly workflowSteps?: readonly WorkflowStep[] | null;
      readonly permissionMode?: PermissionMode | null;
      readonly routeReason?: string | null;
      readonly verificationSummary?: string | null;
      readonly cwd?: string;
      readonly worktree?: WorktreeInfo | null;
      readonly knowledgeRetrieval?: WorkSessionKnowledgeRetrievalSnapshot | null;
      readonly roleFailoverState?: Readonly<Partial<Record<SingleBindingRoleId, RoleSessionFailoverState>>> | null;
      readonly activePlanVersion?: number | null;
      readonly archivedAt?: string | null;
    },
  ): WorkSession {
    const existing = this.getWorkSessionById(id);
    if (!existing) throw new Error(`Work session '${id}' not found`);
    const now = nowIso();
    const nextPlanVer =
      patch.activePlanVersion === undefined ? existing.activePlanVersion : patch.activePlanVersion;
    const nextPolicy = patch.policy ?? existing.policy;
    const nextWorkflowStepsJson =
      patch.workflowSteps === null
        ? null
        : patch.workflowSteps !== undefined
          ? patch.workflowSteps.length > 0
            ? JSON.stringify(patch.workflowSteps)
            : null
          : existing.workflowSteps && existing.workflowSteps.length > 0
            ? JSON.stringify(existing.workflowSteps)
            : null;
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
    const nextKnowledgeRetrievalJson =
      patch.knowledgeRetrieval === null
        ? null
        : patch.knowledgeRetrieval !== undefined
          ? JSON.stringify(patch.knowledgeRetrieval)
          : existing.knowledgeRetrieval
            ? JSON.stringify(existing.knowledgeRetrieval)
            : null;
    const nextRoleFailoverJson =
      patch.roleFailoverState === null
        ? null
        : patch.roleFailoverState !== undefined
          ? (() => {
              const normalized = normalizeStoredRoleFailoverState(patch.roleFailoverState);
              return normalized ? JSON.stringify(normalized) : null;
            })()
          : existing.roleFailoverState && Object.keys(existing.roleFailoverState).length > 0
            ? JSON.stringify(existing.roleFailoverState)
            : null;

    this.db
      .prepare(`
        UPDATE work_sessions
        SET title = ?, goal = ?, status = ?, policy_json = ?, workflow_steps_json = ?, permission_mode = ?,
            route_reason = ?, verification_summary = ?, cwd = ?, worktree_json = ?,
            knowledge_retrieval_json = ?, role_failover_json = ?, active_plan_version = ?, archived_at = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.title ?? existing.title,
        patch.goal ?? existing.goal,
        patch.status ?? existing.status,
        JSON.stringify(nextPolicy),
        nextWorkflowStepsJson,
        nextPermissionMode,
        nextRouteReason,
        nextVerification,
        patch.cwd ?? existing.cwd,
        nextWorktreeJson,
        nextKnowledgeRetrievalJson,
        nextRoleFailoverJson,
        nextPlanVer,
        nextArchivedAt,
        now,
        id,
      );
    return this.getWorkSessionById(id)!;
  }

  updateWorkSessionWorktreeBinding(
    workSessionId: string,
    nextCwd: string,
    worktree: WorktreeInfo | null,
  ): WorkSession {
    const existing = this.getWorkSessionById(workSessionId);
    if (!existing) throw new Error(`Work session '${workSessionId}' not found`);
    const resolvedNextCwd = path.resolve(nextCwd);
    const cwdChanged = path.resolve(existing.cwd) !== resolvedNextCwd;
    const now = nowIso();
    const worktreeJson = worktree ? JSON.stringify(worktree) : null;

    this.db.exec('BEGIN;');
    try {
      this.db
        .prepare('UPDATE work_sessions SET cwd = ?, worktree_json = ?, updated_at = ? WHERE id = ?')
        .run(resolvedNextCwd, worktreeJson, now, workSessionId);

      if (cwdChanged) {
        this.db
          .prepare(
            "UPDATE sessions SET cwd = ?, acp_session_id = NULL, updated_at = ? WHERE id = ? OR (work_session_id = ? AND kind IN ('work', 'task_worker'))",
          )
          .run(resolvedNextCwd, now, existing.transcriptSessionId, workSessionId);
      } else {
        this.db
          .prepare(
            "UPDATE sessions SET cwd = ?, updated_at = ? WHERE id = ? OR (work_session_id = ? AND kind IN ('work', 'task_worker'))",
          )
          .run(resolvedNextCwd, now, existing.transcriptSessionId, workSessionId);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.getWorkSessionById(workSessionId)!;
  }

  deleteWorkSession(id: string): {
    readonly deleted: boolean;
    readonly ownedSessionIds: readonly string[];
  } {
    const existing = this.getWorkSessionById(id);
    if (!existing) {
      return { deleted: false, ownedSessionIds: [] };
    }

    const ownedSessionIds = new Set<string>();
    if (existing.transcriptSessionId) {
      ownedSessionIds.add(existing.transcriptSessionId);
    }
    const taskWorkerRows = this.db
      .prepare(
        "SELECT worker_session_id FROM session_tasks WHERE scope_type = 'work_session' AND scope_id = ? AND worker_session_id IS NOT NULL",
      )
      .all(id) as Array<{ worker_session_id: string }>;
    for (const row of taskWorkerRows) {
      if (row.worker_session_id) ownedSessionIds.add(row.worker_session_id);
    }
    const ownedSessionRows = this.db
      .prepare("SELECT id FROM sessions WHERE work_session_id = ? AND kind IN ('work', 'task_worker')")
      .all(id) as Array<{ id: string }>;
    for (const row of ownedSessionRows) {
      if (row.id) ownedSessionIds.add(row.id);
    }

    const now = nowIso();
    this.db.exec('BEGIN;');
    try {
      this.db
        .prepare("UPDATE sessions SET work_session_id = NULL, updated_at = ? WHERE work_session_id = ? AND kind = 'main'")
        .run(now, id);

      this.db
        .prepare("DELETE FROM session_tasks WHERE scope_type = 'work_session' AND scope_id = ?")
        .run(id);
      this.db.prepare('DELETE FROM role_delegations WHERE work_session_id = ?').run(id);
      this.db
        .prepare('UPDATE runs SET work_session_id = NULL, session_task_id = NULL WHERE work_session_id = ?')
        .run(id);

      this.db.prepare('DELETE FROM work_sessions WHERE id = ?').run(id);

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

  recordWorkSessionTransition(input: {
    readonly workSessionId: string;
    readonly fromStatus: WorkSessionStatus;
    readonly toStatus: WorkSessionStatus;
    readonly reason?: string;
    readonly actor?: WorkSessionTransitionActor;
  }): WorkSessionTransitionRecord {
    const now = nowIso();
    const res = this.db
      .prepare(`
        INSERT INTO session_transitions (
          work_session_id, from_status, to_status, reason, actor, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.workSessionId,
        input.fromStatus,
        input.toStatus,
        input.reason?.trim() || null,
        input.actor ?? 'system',
        now,
      );
    return {
      id: asNumber(res.lastInsertRowid),
      workSessionId: input.workSessionId,
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      actor: input.actor ?? 'system',
      createdAt: now,
    };
  }

  listWorkSessionTransitions(workSessionId: string, limit = 50): WorkSessionTransitionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM session_transitions WHERE work_session_id = ? ORDER BY id DESC LIMIT ?')
      .all(workSessionId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => {
      const reason = asOptString(row['reason']);
      return {
        id: asNumber(row['id']),
        workSessionId: asString(row['work_session_id']),
        fromStatus: mapLegacyTaskStatusToWorkSessionStatus(row['from_status']),
        toStatus: mapLegacyTaskStatusToWorkSessionStatus(row['to_status']),
        ...(reason !== undefined ? { reason } : {}),
        actor: (asOptString(row['actor']) ?? 'system') as WorkSessionTransitionActor,
        createdAt: asString(row['created_at']),
      };
    });
  }

  private mapSessionPlan(row: Record<string, unknown>): SessionPlan {
    return {
      id: asString(row['id']),
      workSessionId: asString(row['work_session_id']),
      version: asNumber(row['version']),
      markdown: asString(row['markdown']),
      sections: parseJson<PlanSections>(row['sections_json'])!,
      status: asString(row['status']) as SessionPlanStatus,
      createdAt: asString(row['created_at']),
    };
  }

  createSessionPlan(input: {
    readonly workSessionId: string;
    readonly markdown: string;
    readonly sections: PlanSections;
  }): SessionPlan {
    const latest = this.db
      .prepare('SELECT MAX(version) AS mv FROM session_plans WHERE work_session_id = ?')
      .get(input.workSessionId) as { mv: number | null };
    const nextVersion = (latest.mv ?? 0) + 1;
    const id = newId('pln');
    const now = nowIso();

    this.db.exec('BEGIN;');
    try {
      this.db
        .prepare("UPDATE session_plans SET status = 'superseded' WHERE work_session_id = ? AND status = 'draft'")
        .run(input.workSessionId);
      this.db
        .prepare(`
          INSERT INTO session_plans (id, work_session_id, version, markdown, sections_json, status, created_at)
          VALUES (?, ?, ?, ?, ?, 'draft', ?)
        `)
        .run(
          id,
          input.workSessionId,
          nextVersion,
          input.markdown,
          JSON.stringify(input.sections),
          now,
        );
      this.db
        .prepare('UPDATE work_sessions SET active_plan_version = ?, updated_at = ? WHERE id = ?')
        .run(nextVersion, now, input.workSessionId);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.getSessionPlan(input.workSessionId, nextVersion)!;
  }

  getSessionPlan(workSessionId: string, version?: number): SessionPlan | undefined {
    const row =
      version !== undefined
        ? (this.db
            .prepare('SELECT * FROM session_plans WHERE work_session_id = ? AND version = ?')
            .get(workSessionId, version) as Record<string, unknown> | undefined)
        : (this.db
            .prepare('SELECT * FROM session_plans WHERE work_session_id = ? ORDER BY version DESC LIMIT 1')
            .get(workSessionId) as Record<string, unknown> | undefined);
    return row ? this.mapSessionPlan(row) : undefined;
  }

  listSessionPlans(workSessionId: string): SessionPlan[] {
    const rows = this.db
      .prepare('SELECT * FROM session_plans WHERE work_session_id = ? ORDER BY version DESC')
      .all(workSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionPlan(r));
  }

  approveSessionPlan(workSessionId: string, version: number): SessionPlan {
    const plan = this.getSessionPlan(workSessionId, version);
    if (!plan) throw new Error(`Plan v${version} for session '${workSessionId}' not found`);
    const now = nowIso();
    this.db.exec('BEGIN;');
    try {
      const wsRow = this.db
        .prepare('SELECT status FROM work_sessions WHERE id = ?')
        .get(workSessionId) as { status?: string } | undefined;
      if (!wsRow?.status) {
        throw new Error(`Work session '${workSessionId}' not found`);
      }
      if (wsRow.status === 'done' || wsRow.status === 'cancelled') {
        throw new Error(
          `Cannot approve plan for session '${workSessionId}' while status is '${wsRow.status}'.`,
        );
      }
      this.db
        .prepare("UPDATE session_plans SET status = 'superseded' WHERE work_session_id = ? AND version != ?")
        .run(workSessionId, version);
      this.db
        .prepare("UPDATE session_plans SET status = 'approved' WHERE work_session_id = ? AND version = ?")
        .run(workSessionId, version);
      this.db
        .prepare("UPDATE work_sessions SET status = 'active', active_plan_version = ?, updated_at = ? WHERE id = ?")
        .run(version, now, workSessionId);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return this.getSessionPlan(workSessionId, version)!;
  }

  supersedeDraftSessionPlans(workSessionId: string): number {
    const res = this.db
      .prepare(
        "UPDATE session_plans SET status = 'superseded' WHERE work_session_id = ? AND status = 'draft'",
      )
      .run(workSessionId);
    return Number(res.changes);
  }

  // ---- Session Tasks (Layer 3: Unified Checklist + On-Demand Executable DAG Workers) ----

  private mapSessionTask(row: Record<string, unknown>): SessionTask {
    const key = asOptString(row['key']);
    const parentId = asOptString(row['parent_id']);
    const stepId = asOptString(row['step_id']);
    const origin = normalizeSessionTaskOrigin(row['origin']);
    const taskKind = normalizeSessionTaskKind(row['task_kind']);
    const priority = row['priority'] !== null && row['priority'] !== undefined ? asNumber(row['priority']) : 0;
    const proposedByTaskId = asOptString(row['proposed_by_task_id']);
    const roleId = asOptString(row['role_id']) as SpecialistRoleId | undefined;
    const binding = parseJson<AgentBinding>(row['binding_json']);
    const reuseWorkerFromTaskKey = asOptString(row['reuse_worker_from_task_key']);
    const workerSessionId = asOptString(row['worker_session_id']);
    const note = asOptString(row['note']);
    const summary = asOptString(row['summary']);
    const error = asOptString(row['error']);
    const startedAt = asOptString(row['started_at']);
    const finishedAt = asOptString(row['finished_at']);
    const acceptanceSpec = parseJson<TaskAcceptanceSpec>(row['acceptance_spec_json']);

    return {
      id: asString(row['id']),
      scopeType: asString(row['scope_type']) as SessionTaskScopeType,
      scopeId: asString(row['scope_id']),
      ...(key !== undefined ? { key } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      position: asNumber(row['position']),
      ...(stepId !== undefined ? { stepId } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(taskKind !== undefined ? { taskKind } : {}),
      ...(priority !== 0 ? { priority } : {}),
      ...(proposedByTaskId !== undefined ? { proposedByTaskId } : {}),
      title: asString(row['title']),
      objective: asString(row['objective']),
      acceptance: asString(row['acceptance']),
      ...(acceptanceSpec !== undefined ? { acceptanceSpec } : {}),
      dependsOn: parseJson<string[]>(row['depends_on_json']) ?? [],
      ...(roleId !== undefined ? { roleId } : {}),
      ...(binding !== undefined ? { binding } : {}),
      ...(reuseWorkerFromTaskKey !== undefined ? { reuseWorkerFromTaskKey } : {}),
      status: normalizeSessionTaskStatus(row['status']),
      ...(workerSessionId !== undefined ? { workerSessionId } : {}),
      ...(note !== undefined ? { note } : {}),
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

  listSessionTasks(scopeType: SessionTaskScopeType, scopeId: string): SessionTask[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM session_tasks WHERE scope_type = ? AND scope_id = ? ORDER BY position ASC, created_at ASC, rowid ASC',
      )
      .all(scopeType, scopeId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionTask(r));
  }

  getSessionTaskById(id: string): SessionTask | undefined {
    const row = this.db.prepare('SELECT * FROM session_tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSessionTask(row) : undefined;
  }

  getSessionTaskByKey(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    key: string,
  ): SessionTask | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM session_tasks WHERE scope_type = ? AND scope_id = ? AND LOWER(key) = LOWER(?)',
      )
      .get(scopeType, scopeId, key.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapSessionTask(row) : undefined;
  }

  createSessionTask(input: {
    readonly id?: string;
    readonly scopeType: SessionTaskScopeType;
    readonly scopeId: string;
    readonly key?: string;
    readonly parentId?: string;
    readonly position?: number;
    readonly stepId?: string;
    readonly origin?: SessionTaskOrigin;
    readonly taskKind?: SessionTaskKind;
    readonly priority?: number;
    readonly proposedByTaskId?: string;
    readonly title: string;
    readonly objective?: string;
    readonly acceptance?: string;
    readonly acceptanceSpec?: TaskAcceptanceSpec;
    readonly dependsOn?: readonly string[];
    readonly roleId?: SpecialistRoleId;
    readonly binding?: AgentBinding;
    readonly reuseWorkerFromTaskKey?: string;
    readonly status?: SessionTaskStatus;
    readonly note?: string;
    readonly attempts?: number;
    readonly createWorkerSession?: {
      readonly domainId: string;
      readonly workSessionId?: string;
      readonly cwd: string;
    };
  }): SessionTask {
    const id = input.id?.trim() || newId('tsk');
    const now = nowIso();
    let position = input.position;
    if (position === undefined) {
      const row = input.parentId
        ? (this.db
            .prepare(
              'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM session_tasks WHERE scope_type = ? AND scope_id = ? AND parent_id = ?',
            )
            .get(input.scopeType, input.scopeId, input.parentId) as { next_pos: number })
        : (this.db
            .prepare(
              'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM session_tasks WHERE scope_type = ? AND scope_id = ? AND parent_id IS NULL',
            )
            .get(input.scopeType, input.scopeId) as { next_pos: number });
      position = asNumber(row.next_pos);
    }

    let workerSessionId: string | null = null;
    if (input.createWorkerSession) {
      const worker = this.createSession({
        domainId: input.createWorkerSession.domainId,
        kind: 'task_worker',
        ...(input.createWorkerSession.workSessionId
          ? { workSessionId: input.createWorkerSession.workSessionId }
          : {}),
        sessionTaskId: id,
        title: `[${input.key ?? id}] ${input.title}`,
        ...(input.binding ? { binding: input.binding } : {}),
        cwd: input.createWorkerSession.cwd,
      });
      workerSessionId = worker.id;
    }

    const initialAttempts =
      typeof input.attempts === 'number' && Number.isFinite(input.attempts) && input.attempts > 0
        ? Math.floor(input.attempts)
        : 0;

    this.db
      .prepare(`
        INSERT INTO session_tasks (
          id, scope_type, scope_id, key, parent_id, position,
          step_id, origin, task_kind, priority, proposed_by_task_id,
          title, objective, acceptance, acceptance_spec_json,
          depends_on_json, role_id, binding_json, reuse_worker_from_task_key, status, worker_session_id, note,
          artifacts_json, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
      `)
      .run(
        id,
        input.scopeType,
        input.scopeId,
        input.key?.trim() || null,
        input.parentId ?? null,
        position,
        input.stepId?.trim() || null,
        input.origin ?? 'planned',
        input.taskKind ?? 'task',
        input.priority ?? 0,
        input.proposedByTaskId?.trim() || null,
        input.title,
        input.objective ?? '',
        input.acceptance ?? '',
        input.acceptanceSpec ? JSON.stringify(input.acceptanceSpec) : null,
        JSON.stringify(input.dependsOn ?? []),
        input.roleId ?? null,
        input.binding ? JSON.stringify(input.binding) : null,
        input.reuseWorkerFromTaskKey?.trim() || null,
        input.status ?? 'pending',
        workerSessionId,
        input.note ?? null,
        initialAttempts,
        now,
        now,
      );
    return this.getSessionTaskById(id)!;
  }

  ensureTaskWorkerSession(
    taskId: string,
    opts: { readonly domainId: string; readonly workSessionId?: string; readonly cwd: string },
  ): SessionTask {
    const existing = this.getSessionTaskById(taskId);
    if (!existing) throw new Error(`Session task '${taskId}' not found`);
    if (existing.workerSessionId && this.getSession(existing.workerSessionId)) {
      return existing;
    }
    const worker = this.createSession({
      domainId: opts.domainId,
      kind: 'task_worker',
      ...(opts.workSessionId ? { workSessionId: opts.workSessionId } : {}),
      sessionTaskId: existing.id,
      title: `[${existing.key ?? existing.id}] ${existing.title}`,
      ...(existing.binding ? { binding: existing.binding } : {}),
      cwd: opts.cwd,
    });
    return this.updateSessionTask(existing.id, { workerSessionId: worker.id });
  }

  updateSessionTask(
    id: string,
    patch: {
      readonly key?: string | null;
      readonly parentId?: string | null;
      readonly position?: number;
      readonly stepId?: string | null;
      readonly origin?: SessionTaskOrigin;
      readonly taskKind?: SessionTaskKind;
      readonly priority?: number;
      readonly proposedByTaskId?: string | null;
      readonly title?: string;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly acceptanceSpec?: TaskAcceptanceSpec | null;
      readonly dependsOn?: readonly string[];
      readonly roleId?: SpecialistRoleId | null;
      readonly binding?: AgentBinding | null;
      readonly reuseWorkerFromTaskKey?: string | null;
      readonly status?: SessionTaskStatus;
      readonly workerSessionId?: string | null;
      readonly note?: string | null;
      readonly summary?: string | null;
      readonly artifacts?: readonly string[];
      readonly error?: string | null;
      readonly attempts?: number;
      readonly startedAt?: string | null;
      readonly finishedAt?: string | null;
    },
  ): SessionTask {
    const existing = this.getSessionTaskById(id);
    if (!existing) throw new Error(`Session task '${id}' not found`);
    const now = nowIso();
    const nextKey =
      patch.key === null ? null : patch.key !== undefined ? patch.key.trim() || null : (existing.key ?? null);
    const nextParentId =
      patch.parentId === null
        ? null
        : patch.parentId !== undefined
          ? patch.parentId
          : (existing.parentId ?? null);
    const nextStepId =
      patch.stepId === null
        ? null
        : patch.stepId !== undefined
          ? patch.stepId.trim() || null
          : (existing.stepId ?? null);
    const nextOrigin = patch.origin ?? existing.origin ?? 'planned';
    const nextTaskKind = patch.taskKind ?? existing.taskKind ?? 'task';
    const nextPriority = patch.priority ?? existing.priority ?? 0;
    const nextProposedByTaskId =
      patch.proposedByTaskId === null
        ? null
        : patch.proposedByTaskId !== undefined
          ? patch.proposedByTaskId.trim() || null
          : (existing.proposedByTaskId ?? null);
    const nextRoleId =
      patch.roleId === null ? null : patch.roleId !== undefined ? patch.roleId : (existing.roleId ?? null);
    const nextBinding =
      patch.binding === null
        ? null
        : patch.binding !== undefined
          ? JSON.stringify(patch.binding)
          : existing.binding
            ? JSON.stringify(existing.binding)
            : null;
    const nextReuseWorkerFromTaskKey =
      patch.reuseWorkerFromTaskKey === null
        ? null
        : patch.reuseWorkerFromTaskKey !== undefined
          ? patch.reuseWorkerFromTaskKey.trim() || null
          : (existing.reuseWorkerFromTaskKey ?? null);
    const nextWorkerSessionId =
      patch.workerSessionId === null
        ? null
        : patch.workerSessionId !== undefined
          ? patch.workerSessionId
          : (existing.workerSessionId ?? null);
    const nextNote =
      patch.note === null ? null : patch.note !== undefined ? patch.note : (existing.note ?? null);
    const nextSummary =
      patch.summary === null
        ? null
        : patch.summary !== undefined
          ? patch.summary
          : (existing.summary ?? null);
    const nextError =
      patch.error === null ? null : patch.error !== undefined ? patch.error : (existing.error ?? null);
    const nextStartedAt =
      patch.startedAt === null
        ? null
        : patch.startedAt !== undefined
          ? patch.startedAt
          : (existing.startedAt ?? null);
    const nextFinishedAt =
      patch.finishedAt === null
        ? null
        : patch.finishedAt !== undefined
          ? patch.finishedAt
          : (existing.finishedAt ?? null);
    const nextAcceptanceSpec =
      patch.acceptanceSpec === null
        ? null
        : patch.acceptanceSpec !== undefined
          ? JSON.stringify(patch.acceptanceSpec)
          : existing.acceptanceSpec
            ? JSON.stringify(existing.acceptanceSpec)
            : null;

    this.db
      .prepare(`
        UPDATE session_tasks
        SET key = ?, parent_id = ?, position = ?, step_id = ?, origin = ?, task_kind = ?, priority = ?, proposed_by_task_id = ?,
            title = ?, objective = ?, acceptance = ?, acceptance_spec_json = ?,
            depends_on_json = ?, role_id = ?, binding_json = ?, reuse_worker_from_task_key = ?, status = ?, worker_session_id = ?,
            note = ?, summary = ?, artifacts_json = ?, error = ?, attempts = ?,
            started_at = ?, finished_at = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextKey,
        nextParentId,
        patch.position ?? existing.position,
        nextStepId,
        nextOrigin,
        nextTaskKind,
        nextPriority,
        nextProposedByTaskId,
        patch.title ?? existing.title,
        patch.objective ?? existing.objective,
        patch.acceptance ?? existing.acceptance,
        nextAcceptanceSpec,
        JSON.stringify(patch.dependsOn ?? existing.dependsOn),
        nextRoleId,
        nextBinding,
        nextReuseWorkerFromTaskKey,
        patch.status ?? existing.status,
        nextWorkerSessionId,
        nextNote,
        nextSummary,
        JSON.stringify(patch.artifacts ?? existing.artifacts),
        nextError,
        patch.attempts ?? existing.attempts,
        nextStartedAt,
        nextFinishedAt,
        now,
        id,
      );

    if (patch.binding !== undefined && nextWorkerSessionId && this.getSession(nextWorkerSessionId)) {
      this.updateSession(nextWorkerSessionId, { binding: patch.binding });
    }
    return this.getSessionTaskById(id)!;
  }

  private deleteSessionIfUnreferenced(sessionId: string): void {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM session_tasks WHERE worker_session_id = ?')
      .get(sessionId) as { cnt?: number | bigint } | undefined;
    if (asNumber(row?.cnt ?? 0) === 0) {
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    }
  }

  isInWriteTransaction(): boolean {
    return this.inWriteTransaction;
  }

  /**
   * Executes `fn` inside a short SQLite `BEGIN IMMEDIATE` write transaction.
   * When already inside an outer write transaction, uses a `SAVEPOINT` so inner
   * helpers participate cleanly without hitting SQLite's nested-transaction error.
   */
  runInWriteTransaction<T>(fn: () => T): T {
    if (this.inWriteTransaction) {
      const sp = `sp_orc_${++this.savepointSeq}`;
      this.db.exec(`SAVEPOINT ${sp};`);
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch {
          // Ignore secondary savepoint cleanup errors
        }
        throw err;
      }
    }

    this.db.exec('BEGIN IMMEDIATE;');
    this.inWriteTransaction = true;
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore secondary rollback errors
      }
      throw err;
    } finally {
      this.inWriteTransaction = false;
    }
  }

  deleteSessionTaskInternal(id: string): boolean {
    const existing = this.getSessionTaskById(id);
    if (!existing) return false;
    // Collect any descendant worker sessions before cascading delete
    const allInScope = this.listSessionTasks(existing.scopeType, existing.scopeId);
    const toDeleteIds = new Set<string>([id]);
    let added = true;
    while (added) {
      added = false;
      for (const t of allInScope) {
        if (t.parentId && toDeleteIds.has(t.parentId) && !toDeleteIds.has(t.id)) {
          toDeleteIds.add(t.id);
          added = true;
        }
      }
    }
    const workerSessionIds = new Set(
      allInScope
        .filter((t) => toDeleteIds.has(t.id) && t.workerSessionId)
        .map((t) => t.workerSessionId!),
    );

    const res = this.db.prepare('DELETE FROM session_tasks WHERE id = ?').run(id);
    for (const sid of workerSessionIds) {
      this.deleteSessionIfUnreferenced(sid);
    }
    return Number(res.changes) > 0;
  }

  deleteSessionTask(id: string): boolean {
    if (this.inWriteTransaction) {
      return this.deleteSessionTaskInternal(id);
    }
    return this.runInWriteTransaction(() => this.deleteSessionTaskInternal(id));
  }

  deleteSessionTasksForScopeInternal(scopeType: SessionTaskScopeType, scopeId: string): void {
    const rows = this.db
      .prepare(
        'SELECT worker_session_id FROM session_tasks WHERE scope_type = ? AND scope_id = ? AND worker_session_id IS NOT NULL',
      )
      .all(scopeType, scopeId) as Array<{ worker_session_id: string }>;
    const workerSessionIds = new Set(rows.map((row) => row.worker_session_id));
    this.db
      .prepare('DELETE FROM session_tasks WHERE scope_type = ? AND scope_id = ?')
      .run(scopeType, scopeId);
    for (const sid of workerSessionIds) {
      this.deleteSessionIfUnreferenced(sid);
    }
  }

  deleteSessionTasksForScope(scopeType: SessionTaskScopeType, scopeId: string): void {
    if (this.inWriteTransaction) {
      this.deleteSessionTasksForScopeInternal(scopeType, scopeId);
      return;
    }
    this.runInWriteTransaction(() => this.deleteSessionTasksForScopeInternal(scopeType, scopeId));
  }

  replaceSessionTasksForScopeInternal(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    items: readonly {
      readonly id: string;
      readonly key?: string;
      readonly parentId?: string;
      readonly position: number;
      readonly stepId?: string;
      readonly origin?: SessionTaskOrigin;
      readonly taskKind?: SessionTaskKind;
      readonly priority?: number;
      readonly proposedByTaskId?: string;
      readonly title: string;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly dependsOn?: readonly string[];
      readonly roleId?: SpecialistRoleId;
      readonly binding?: AgentBinding;
      readonly reuseWorkerFromTaskKey?: string;
      readonly status: SessionTaskStatus;
      readonly note?: string;
    }[],
  ): SessionTask[] {
    const now = nowIso();
    const oldWorkers = this.db
      .prepare(
        'SELECT worker_session_id FROM session_tasks WHERE scope_type = ? AND scope_id = ? AND worker_session_id IS NOT NULL',
      )
      .all(scopeType, scopeId) as Array<{ worker_session_id: string }>;
    const oldWorkerIds = new Set(oldWorkers.map((row) => row.worker_session_id));

    this.db
      .prepare('DELETE FROM session_tasks WHERE scope_type = ? AND scope_id = ?')
      .run(scopeType, scopeId);
    const insert = this.db.prepare(`
      INSERT INTO session_tasks (
        id, scope_type, scope_id, key, parent_id, position,
        step_id, origin, task_kind, priority, proposed_by_task_id,
        title, objective, acceptance,
        depends_on_json, role_id, binding_json, reuse_worker_from_task_key, status, note, artifacts_json, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?)
    `);
    for (const item of items) {
      insert.run(
        item.id,
        scopeType,
        scopeId,
        item.key?.trim() || null,
        item.parentId ?? null,
        item.position,
        item.stepId?.trim() || null,
        item.origin ?? 'planned',
        item.taskKind ?? 'task',
        item.priority ?? 0,
        item.proposedByTaskId?.trim() || null,
        item.title,
        item.objective ?? '',
        item.acceptance ?? '',
        JSON.stringify(item.dependsOn ?? []),
        item.roleId ?? null,
        item.binding ? JSON.stringify(item.binding) : null,
        item.reuseWorkerFromTaskKey?.trim() || null,
        item.status,
        item.note ?? null,
        now,
        now,
      );
    }
    for (const sid of oldWorkerIds) {
      this.deleteSessionIfUnreferenced(sid);
    }
    return this.listSessionTasks(scopeType, scopeId);
  }

  replaceSessionTasksForScope(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    items: readonly {
      readonly id: string;
      readonly key?: string;
      readonly parentId?: string;
      readonly position: number;
      readonly stepId?: string;
      readonly origin?: SessionTaskOrigin;
      readonly taskKind?: SessionTaskKind;
      readonly priority?: number;
      readonly proposedByTaskId?: string;
      readonly title: string;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly dependsOn?: readonly string[];
      readonly roleId?: SpecialistRoleId;
      readonly binding?: AgentBinding;
      readonly reuseWorkerFromTaskKey?: string;
      readonly status: SessionTaskStatus;
      readonly note?: string;
    }[],
  ): SessionTask[] {
    if (this.inWriteTransaction) {
      return this.replaceSessionTasksForScopeInternal(scopeType, scopeId, items);
    }
    return this.runInWriteTransaction(() =>
      this.replaceSessionTasksForScopeInternal(scopeType, scopeId, items),
    );
  }

  rebindSessionTasksScope(
    fromScopeType: SessionTaskScopeType,
    fromScopeId: string,
    toScopeType: SessionTaskScopeType,
    toScopeId: string,
  ): number {
    if (fromScopeType === toScopeType && fromScopeId === toScopeId) return 0;
    const now = nowIso();
    const res = this.db
      .prepare(
        'UPDATE session_tasks SET scope_type = ?, scope_id = ?, updated_at = ? WHERE scope_type = ? AND scope_id = ?',
      )
      .run(toScopeType, toScopeId, now, fromScopeType, fromScopeId);
    return Number(res.changes);
  }

  // ---- Runs & Run Events ----

  createRun(input: {
    readonly sessionId: string;
    readonly workSessionId?: string;
    readonly sessionTaskId?: string;
    readonly harnessKind: HarnessKind;
    readonly agentRef: string;
    readonly model?: string;
  }): RunRecord {
    const id = newId('run');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO runs (id, session_id, work_session_id, session_task_id, harness_kind, agent_ref, model, status, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)
      `)
      .run(
        id,
        input.sessionId,
        input.workSessionId ?? null,
        input.sessionTaskId ?? null,
        input.harnessKind,
        input.agentRef,
        input.model ?? null,
        now,
      );
    return {
      id,
      sessionId: input.sessionId,
      ...(input.workSessionId !== undefined ? { workSessionId: input.workSessionId } : {}),
      ...(input.sessionTaskId !== undefined ? { sessionTaskId: input.sessionTaskId } : {}),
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
      readonly usage?: StoredUsage;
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

  linkRunToWorkSession(runId: string, workSessionId: string): void {
    this.db
      .prepare('UPDATE runs SET work_session_id = ? WHERE id = ? AND work_session_id IS NULL')
      .run(workSessionId, runId);
  }

  linkSessionDelegationsToWorkSession(
    sessionId: string,
    workSessionId: string,
    sinceIso: string,
  ): number {
    const res = this.db
      .prepare(
        'UPDATE role_delegations SET work_session_id = ? WHERE parent_session_id = ? AND work_session_id IS NULL AND created_at >= ?',
      )
      .run(workSessionId, sessionId, sinceIso);
    return Number(res.changes);
  }

  appendRunEvent(runId: string, type: string, payload: Record<string, unknown>): void {
    this.prepareCached(
      'INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)',
    ).run(runId, type, JSON.stringify(payload), nowIso());
  }

  private mapRun(row: Record<string, unknown>): RunRecord {
    const workSessionId = asOptString(row['work_session_id']);
    const sessionTaskId = asOptString(row['session_task_id']);
    const model = asOptString(row['model']);
    const usage = parseJson<StoredUsage>(row['usage_json']);
    const error = asOptString(row['error']);
    const finishedAt = asOptString(row['finished_at']);
    return {
      id: asString(row['id']),
      sessionId: asString(row['session_id']),
      ...(workSessionId !== undefined ? { workSessionId } : {}),
      ...(sessionTaskId !== undefined ? { sessionTaskId } : {}),
      harnessKind: asString(row['harness_kind']) as HarnessKind,
      agentRef: asString(row['agent_ref']),
      ...(model !== undefined ? { model } : {}),
      status: asString(row['status']) as RunRecord['status'],
      ...(usage !== undefined ? { usage } : {}),
      ...(error !== undefined ? { error } : {}),
      startedAt: asString(row['started_at']),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
    };
  }

  listRuns(filter: {
    readonly workSessionId?: string;
    readonly sessionTaskId?: string;
    readonly limit?: number;
  }): RunRecord[] {
    const limit = filter.limit ?? 50;
    const rows = filter.sessionTaskId
      ? (this.db
          .prepare('SELECT * FROM runs WHERE session_task_id = ? ORDER BY started_at DESC LIMIT ?')
          .all(filter.sessionTaskId, limit) as Array<Record<string, unknown>>)
      : filter.workSessionId
        ? (this.db
            .prepare('SELECT * FROM runs WHERE work_session_id = ? ORDER BY started_at DESC LIMIT ?')
            .all(filter.workSessionId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?')
            .all(limit) as Array<Record<string, unknown>>);

    return rows.map((row) => this.mapRun(row));
  }

  listRunsBySession(sessionId: string, limit = 50): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRun(row));
  }

  getWorkSessionDurationSummary(workSessionId: string): WorkSessionDurationSummary {
    const runRows = this.db
      .prepare(
        'SELECT started_at, finished_at FROM runs WHERE work_session_id = ? AND finished_at IS NOT NULL ORDER BY started_at ASC',
      )
      .all(workSessionId) as Array<Record<string, unknown>>;

    const delegationRows = this.db
      .prepare(
        'SELECT started_at, finished_at FROM role_delegations WHERE work_session_id = ? AND started_at IS NOT NULL AND finished_at IS NOT NULL ORDER BY started_at ASC',
      )
      .all(workSessionId) as Array<Record<string, unknown>>;

    const combined: Array<{ readonly startedAt?: string | undefined; readonly finishedAt?: string | undefined }> = [];
    for (const row of runRows) {
      combined.push({
        startedAt: asOptString(row['started_at']),
        finishedAt: asOptString(row['finished_at']),
      });
    }
    for (const row of delegationRows) {
      combined.push({
        startedAt: asOptString(row['started_at']),
        finishedAt: asOptString(row['finished_at']),
      });
    }

    const finishedIntervals = extractFinishedRunIntervals(combined);
    let fallbackCompletedDurationMs = 0;
    if (finishedIntervals.length === 0) {
      const handoffRow = this.db
        .prepare(
          'SELECT COALESCE(SUM(duration_ms), 0) AS total_ms FROM session_handoffs WHERE work_session_id = ? AND duration_ms > 0',
        )
        .get(workSessionId) as { total_ms?: number | null } | undefined;
      fallbackCompletedDurationMs = Math.max(0, asNumber(handoffRow?.total_ms));
    }

    return {
      finishedIntervals,
      fallbackCompletedDurationMs,
    };
  }

  getWorkSessionsDurationSummaryMap(
    workSessionIds: readonly string[],
  ): Map<string, WorkSessionDurationSummary> {
    const result = new Map<string, WorkSessionDurationSummary>();
    const uniqueIds = [...new Set(workSessionIds.filter((id) => Boolean(id)))];
    if (uniqueIds.length === 0) return result;

    const recordsByWs = new Map<
      string,
      Array<{ readonly startedAt?: string | undefined; readonly finishedAt?: string | undefined }>
    >();
    const pushRecord = (
      wsId: string,
      startedAt: string | undefined,
      finishedAt: string | undefined,
    ): void => {
      let list = recordsByWs.get(wsId);
      if (!list) {
        list = [];
        recordsByWs.set(wsId, list);
      }
      list.push({ startedAt, finishedAt });
    };

    const chunkSize = 500;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');

      const runRows = this.db
        .prepare(
          `SELECT work_session_id, started_at, finished_at
           FROM runs
           WHERE work_session_id IN (${placeholders}) AND finished_at IS NOT NULL
           ORDER BY started_at ASC`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of runRows) {
        const wsId = asOptString(row['work_session_id']);
        if (!wsId) continue;
        pushRecord(wsId, asOptString(row['started_at']), asOptString(row['finished_at']));
      }

      const delegationRows = this.db
        .prepare(
          `SELECT work_session_id, started_at, finished_at
           FROM role_delegations
           WHERE work_session_id IN (${placeholders})
             AND started_at IS NOT NULL
             AND finished_at IS NOT NULL
           ORDER BY started_at ASC`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of delegationRows) {
        const wsId = asOptString(row['work_session_id']);
        if (!wsId) continue;
        pushRecord(wsId, asOptString(row['started_at']), asOptString(row['finished_at']));
      }
    }

    const finishedByWs = new Map<string, readonly DurationInterval[]>();
    const fallbackNeededIds: string[] = [];
    for (const id of uniqueIds) {
      const combined = recordsByWs.get(id);
      const finishedIntervals = combined ? extractFinishedRunIntervals(combined) : [];
      finishedByWs.set(id, finishedIntervals);
      if (finishedIntervals.length === 0) {
        fallbackNeededIds.push(id);
      }
    }

    const fallbackByWs = new Map<string, number>();
    for (let i = 0; i < fallbackNeededIds.length; i += chunkSize) {
      const chunk = fallbackNeededIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const handoffRows = this.db
        .prepare(
          `SELECT work_session_id, COALESCE(SUM(duration_ms), 0) AS total_ms
           FROM session_handoffs
           WHERE work_session_id IN (${placeholders}) AND duration_ms > 0
           GROUP BY work_session_id`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of handoffRows) {
        const wsId = asOptString(row['work_session_id']);
        if (!wsId) continue;
        fallbackByWs.set(wsId, Math.max(0, asNumber(row['total_ms'])));
      }
    }

    for (const id of uniqueIds) {
      result.set(id, {
        finishedIntervals: finishedByWs.get(id) ?? [],
        fallbackCompletedDurationMs: fallbackByWs.get(id) ?? 0,
      });
    }
    return result;
  }

  getWorkSessionTokenUsageSummary(workSessionId: string): WorkSessionTokenUsageSummary {
    const runRows = this.db
      .prepare(
        'SELECT session_task_id, agent_ref, usage_json FROM runs WHERE work_session_id = ? AND usage_json IS NOT NULL',
      )
      .all(workSessionId) as Array<Record<string, unknown>>;

    const orchestratorUsages: TokenUsageStats[] = [];
    const taskUsages: TokenUsageStats[] = [];
    const delegationUsages: TokenUsageStats[] = [];
    const byTaskLists = new Map<string, TokenUsageStats[]>();
    let validRunUsageCount = 0;

    for (const row of runRows) {
      const usage = parseStoredUsage(row['usage_json']);
      if (!usage) continue;
      const normalized = normalizeUsageRecord(usage);
      if (normalized.runCount === 0) continue;
      validRunUsageCount += 1;

      const sessionTaskId = asOptString(row['session_task_id']);
      const agentRef = asString(row['agent_ref']);
      const isDelegation = usage.externalContext === true || agentRef.startsWith('council:');

      if (isDelegation) {
        delegationUsages.push(normalized);
      } else if (sessionTaskId) {
        taskUsages.push(normalized);
        let list = byTaskLists.get(sessionTaskId);
        if (!list) {
          list = [];
          byTaskLists.set(sessionTaskId, list);
        }
        list.push(normalized);
      } else {
        orchestratorUsages.push(normalized);
      }
    }

    if (validRunUsageCount === 0) {
      const wsRow = this.db
        .prepare('SELECT transcript_session_id FROM work_sessions WHERE id = ?')
        .get(workSessionId) as { transcript_session_id?: string } | undefined;
      const transcriptSessionId = asOptString(wsRow?.transcript_session_id);
      if (transcriptSessionId) {
        const msgRows = this.db
          .prepare(
            'SELECT usage_json FROM messages WHERE session_id = ? AND usage_json IS NOT NULL',
          )
          .all(transcriptSessionId) as Array<Record<string, unknown>>;
        for (const row of msgRows) {
          const usage = parseStoredUsage(row['usage_json']);
          if (!usage) continue;
          const normalized = normalizeUsageRecord(usage);
          if (normalized.runCount === 0) continue;
          if (usage.externalContext === true) {
            delegationUsages.push(normalized);
          } else {
            orchestratorUsages.push(normalized);
          }
        }
      }
    }

    if (
      orchestratorUsages.length === 0 &&
      taskUsages.length === 0 &&
      delegationUsages.length === 0
    ) {
      return EMPTY_WORK_SESSION_TOKEN_USAGE_SUMMARY;
    }

    const orchestrator = aggregateTokenUsage(orchestratorUsages);
    const tasks = aggregateTokenUsage(taskUsages);
    const delegations = aggregateTokenUsage(delegationUsages);
    const byTaskId: Record<string, TokenUsageStats> = {};
    for (const [taskId, list] of byTaskLists.entries()) {
      byTaskId[taskId] = aggregateTokenUsage(list);
    }
    const total = mergeTokenUsageStats(mergeTokenUsageStats(orchestrator, tasks), delegations);

    return {
      total,
      orchestrator,
      tasks,
      delegations,
      byTaskId,
    };
  }

  getWorkSessionsTokenUsageMap(
    workSessionIds: readonly string[],
  ): Map<string, TokenUsageStats> {
    const result = new Map<string, TokenUsageStats>();
    const uniqueIds = [...new Set(workSessionIds.filter((id) => Boolean(id)))];
    if (uniqueIds.length === 0) return result;

    const byWs = new Map<string, TokenUsageStats[]>();
    const chunkSize = 500;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT work_session_id, usage_json FROM runs WHERE work_session_id IN (${placeholders}) AND usage_json IS NOT NULL`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const wsId = asOptString(row['work_session_id']);
        if (!wsId) continue;
        const usage = parseStoredUsage(row['usage_json']);
        if (!usage) continue;
        const normalized = normalizeUsageRecord(usage);
        if (normalized.runCount === 0) continue;
        let list = byWs.get(wsId);
        if (!list) {
          list = [];
          byWs.set(wsId, list);
        }
        list.push(normalized);
      }
    }

    const missingIds = uniqueIds.filter((id) => !byWs.has(id));
    if (missingIds.length > 0) {
      for (let i = 0; i < missingIds.length; i += chunkSize) {
        const chunk = missingIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const msgRows = this.db
          .prepare(
            `SELECT ws.id AS work_session_id, m.usage_json
             FROM work_sessions ws
             JOIN messages m ON m.session_id = ws.transcript_session_id
             WHERE ws.id IN (${placeholders}) AND m.usage_json IS NOT NULL`,
          )
          .all(...chunk) as Array<Record<string, unknown>>;
        for (const row of msgRows) {
          const wsId = asOptString(row['work_session_id']);
          if (!wsId) continue;
          const usage = parseStoredUsage(row['usage_json']);
          if (!usage) continue;
          const normalized = normalizeUsageRecord(usage);
          if (normalized.runCount === 0) continue;
          let list = byWs.get(wsId);
          if (!list) {
            list = [];
            byWs.set(wsId, list);
          }
          list.push(normalized);
        }
      }
    }

    for (const id of uniqueIds) {
      const list = byWs.get(id);
      result.set(id, list && list.length > 0 ? aggregateTokenUsage(list) : EMPTY_TOKEN_USAGE_STATS);
    }
    return result;
  }

  getTaskTokenUsageMapByWorkSessions(
    workSessionIds: readonly string[],
  ): Map<string, TokenUsageStats> {
    const result = new Map<string, TokenUsageStats>();
    const uniqueIds = [...new Set(workSessionIds.filter((id) => Boolean(id)))];
    if (uniqueIds.length === 0) return result;

    const byTask = new Map<string, TokenUsageStats[]>();
    const chunkSize = 500;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT session_task_id, agent_ref, usage_json
           FROM runs
           WHERE work_session_id IN (${placeholders})
             AND session_task_id IS NOT NULL
             AND usage_json IS NOT NULL`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const taskId = asOptString(row['session_task_id']);
        if (!taskId) continue;
        const usage = parseStoredUsage(row['usage_json']);
        if (!usage) continue;
        const agentRef = asString(row['agent_ref']);
        if (usage.externalContext === true || agentRef.startsWith('council:')) continue;
        const normalized = normalizeUsageRecord(usage);
        if (normalized.runCount === 0) continue;
        let list = byTask.get(taskId);
        if (!list) {
          list = [];
          byTask.set(taskId, list);
        }
        list.push(normalized);
      }
    }

    for (const [taskId, list] of byTask.entries()) {
      const agg = aggregateTokenUsage(list);
      if (agg.totalTokens > 0) {
        result.set(taskId, agg);
      }
    }
    return result;
  }

  getGlobalTokenUsageBreakdown(options?: {
    readonly sinceIso?: string;
    readonly untilIso?: string;
    readonly windowLabel?: string;
    readonly domainId?: string;
    readonly workSessionId?: string;
    readonly sessionCode?: string;
    readonly sessionTaskId?: string;
    readonly taskKey?: string;
    readonly days?: number;
    readonly includeAnalytics?: boolean;
    readonly pricingVersion?: string;
    readonly pricingRates?: readonly ModelPricingRate[];
  }): LocalTokenUsageReport {
    const effectiveSinceIso =
      options?.sinceIso ??
      (options?.days !== undefined && Number.isFinite(options.days) && options.days > 0
        ? new Date(Date.now() - options.days * 86_400_000).toISOString()
        : undefined);
    const effectiveUntilIso = options?.untilIso;
    const includeAnalytics = options?.includeAnalytics ?? false;

    const conditions: string[] = [];
    const params: Array<string> = [];

    if (!includeAnalytics) {
      conditions.push('r.usage_json IS NOT NULL');
    }
    if (options?.domainId) {
      conditions.push('s.domain_id = ?');
      params.push(options.domainId);
    }
    if (options?.workSessionId) {
      conditions.push('r.work_session_id = ?');
      params.push(options.workSessionId);
    }
    if (options?.sessionTaskId) {
      conditions.push('r.session_task_id = ?');
      params.push(options.sessionTaskId);
    }
    if (effectiveSinceIso) {
      conditions.push('r.started_at >= ?');
      params.push(effectiveSinceIso);
    }
    if (effectiveUntilIso) {
      conditions.push('r.started_at <= ?');
      params.push(effectiveUntilIso);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const needSessionJoin = Boolean(options?.domainId);
    const sql = needSessionJoin
      ? `SELECT r.id, r.status, r.work_session_id, r.session_task_id, r.harness_kind, r.agent_ref, r.model, r.usage_json, r.started_at
         FROM runs r
         JOIN sessions s ON s.id = r.session_id
         ${whereClause}`
      : `SELECT r.id, r.status, r.work_session_id, r.session_task_id, r.harness_kind, r.agent_ref, r.model, r.usage_json, r.started_at
         FROM runs r
         ${whereClause}`;

    const rawRows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

    interface GroupBucket {
      readonly harnessKind: HarnessKind;
      readonly agentRef: string;
      readonly model?: string;
      readonly usages: TokenUsageStats[];
      lastUsedAt?: string;
    }

    interface DriverBucket {
      readonly kind: 'task' | 'agent_model';
      readonly label: string;
      readonly taskKey?: string;
      readonly sessionTaskId?: string;
      readonly agentRef: string;
      readonly model?: string;
      readonly usages: TokenUsageStats[];
      runCount: number;
      failedRuns: number;
    }

    const groups = new Map<string, GroupBucket>();
    const drivers = new Map<string, DriverBucket>();
    const allUsages: TokenUsageStats[] = [];
    const runIds: string[] = [];
    const runsPerTaskId = new Map<string, number>();

    let completedRuns = 0;
    let failedRuns = 0;
    let cancelledRuns = 0;
    let runningRuns = 0;
    let missingUsageRuns = 0;

    // Resolve task keys for human-readable top cost drivers (read-only)
    const taskMetaById = new Map<string, { readonly key?: string; readonly title: string }>();
    if (includeAnalytics) {
      const taskIds = Array.from(
        new Set(
          rawRows
            .map((r) => asOptString(r['session_task_id']))
            .filter((v): v is string => Boolean(v)),
        ),
      );
      const chunkSize = 400;
      for (let i = 0; i < taskIds.length; i += chunkSize) {
        const chunk = taskIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const tRows = this.db
          .prepare(`SELECT id, key, title FROM session_tasks WHERE id IN (${placeholders})`)
          .all(...chunk) as Array<Record<string, unknown>>;
        for (const tr of tRows) {
          const tid = asString(tr['id']);
          const tkey = asOptString(tr['key']);
          taskMetaById.set(tid, {
            ...(tkey ? { key: tkey } : {}),
            title: asString(tr['title']),
          });
        }
      }
    }

    for (const row of rawRows) {
      const runId = asString(row['id']);
      const status = asString(row['status']);
      const taskId = asOptString(row['session_task_id']);
      runIds.push(runId);

      if (status === 'completed') completedRuns += 1;
      else if (status === 'failed') failedRuns += 1;
      else if (status === 'cancelled') cancelledRuns += 1;
      else runningRuns += 1;

      if (taskId) {
        runsPerTaskId.set(taskId, (runsPerTaskId.get(taskId) ?? 0) + 1);
      }

      const rawHarness = asString(row['harness_kind']);
      const harnessKind: HarnessKind =
        rawHarness === 'native' || rawHarness === 'pi' || rawHarness === 'acp'
          ? rawHarness
          : 'native';
      const agentRef = asString(row['agent_ref']) || `${harnessKind}:unknown`;
      const model = asOptString(row['model']);
      const startedAt = asOptString(row['started_at']);

      const usage = parseStoredUsage(row['usage_json']);
      const normalized = usage ? normalizeUsageRecord(usage) : undefined;
      const hasKnown = Boolean(normalized && normalized.runCount > 0 && hasKnownTokenUsage(normalized));

      if (!hasKnown) {
        missingUsageRuns += 1;
      }

      if (includeAnalytics) {
        const meta = taskId ? taskMetaById.get(taskId) : undefined;
        const driverKey = taskId
          ? `task:${taskId}\0${agentRef}\0${model ?? ''}`
          : `agent:${agentRef}\0${model ?? ''}`;
        let dBucket = drivers.get(driverKey);
        if (!dBucket) {
          const label = taskId
            ? `${meta?.key ?? taskId}${meta?.title ? ` (${meta.title})` : ''} · ${agentRef}${model ? `@${model}` : ''}`
            : `${agentRef}${model ? `@${model}` : ''}`;
          dBucket = {
            kind: taskId ? 'task' : 'agent_model',
            label,
            ...(meta?.key ? { taskKey: meta.key } : {}),
            ...(taskId ? { sessionTaskId: taskId } : {}),
            agentRef,
            ...(model ? { model } : {}),
            usages: [],
            runCount: 0,
            failedRuns: 0,
          };
          drivers.set(driverKey, dBucket);
        }
        dBucket.runCount += 1;
        if (status === 'failed') dBucket.failedRuns += 1;
        if (hasKnown && normalized) {
          dBucket.usages.push(normalized);
        }
      }

      if (!normalized || normalized.runCount === 0 || (includeAnalytics && !hasKnown)) {
        continue;
      }

      allUsages.push(normalized);

      const groupKey = `${harnessKind}\0${agentRef}\0${model ?? ''}`;
      let bucket = groups.get(groupKey);
      if (!bucket) {
        bucket = {
          harnessKind,
          agentRef,
          ...(model ? { model } : {}),
          usages: [],
          ...(startedAt ? { lastUsedAt: startedAt } : {}),
        };
        groups.set(groupKey, bucket);
      }
      bucket.usages.push(normalized);
      if (startedAt && (!bucket.lastUsedAt || startedAt > bucket.lastUsedAt)) {
        bucket.lastUsedAt = startedAt;
      }
    }

    const pricingVersion = options?.pricingVersion ?? PRICING_TABLE_VERSION;
    const pricingRates = options?.pricingRates ?? DEFAULT_MODEL_PRICING_RATES;

    const rows: LocalTokenUsageRow[] = [];
    let pricedRowCount = 0;
    let unpricedRowCount = 0;
    let verifiableCostTotal = 0;
    const unpricedModelsSet = new Set<string>();

    for (const bucket of groups.values()) {
      const stats = aggregateTokenUsage(bucket.usages);
      if (includeAnalytics) {
        const priced = computeVerifiableModelCostUsd(bucket.model, stats, pricingRates);
        if (priced.status === 'verified' && priced.costUsd !== null) {
          pricedRowCount += 1;
          verifiableCostTotal += priced.costUsd;
        } else {
          unpricedRowCount += 1;
          unpricedModelsSet.add(bucket.model ?? `${bucket.agentRef} (unknown model)`);
        }
        rows.push({
          harnessKind: bucket.harnessKind,
          agentRef: bucket.agentRef,
          ...(bucket.model ? { model: bucket.model } : {}),
          stats,
          ...(bucket.lastUsedAt ? { lastUsedAt: bucket.lastUsedAt } : {}),
          costStatus: priced.status,
          verifiableCostUsd: priced.costUsd,
        });
      } else {
        rows.push({
          harnessKind: bucket.harnessKind,
          agentRef: bucket.agentRef,
          ...(bucket.model ? { model: bucket.model } : {}),
          stats,
          ...(bucket.lastUsedAt ? { lastUsedAt: bucket.lastUsedAt } : {}),
        });
      }
    }

    rows.sort((a, b) => {
      if (b.stats.totalTokens !== a.stats.totalTokens) {
        return b.stats.totalTokens - a.stats.totalTokens;
      }
      if (b.stats.runCount !== a.stats.runCount) {
        return b.stats.runCount - a.stats.runCount;
      }
      return a.agentRef.localeCompare(b.agentRef);
    });

    const total = allUsages.length > 0 ? aggregateTokenUsage(allUsages) : EMPTY_TOKEN_USAGE_STATS;

    let runBreakdown: LocalUsageRunBreakdown | undefined;
    let costSummary: LocalUsageCostSummary | undefined;
    let topDrivers: LocalUsageTopDriver[] | undefined;

    if (includeAnalytics) {
      let waitCalls = 0;
      const chunkSize = 400;
      for (let i = 0; i < runIds.length; i += chunkSize) {
        const chunk = runIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const evRows = this.db
          .prepare(
            `SELECT payload_json FROM run_events WHERE run_id IN (${placeholders}) AND type = 'tool.started'`,
          )
          .all(...chunk) as Array<Record<string, unknown>>;
        for (const ev of evRows) {
          const payload = parseJsonSafe<Record<string, unknown>>(ev['payload_json']);
          if (isTaskWaitToolEvent(payload)) {
            waitCalls += 1;
          }
        }
      }

      let retryRuns = 0;
      for (const count of runsPerTaskId.values()) {
        if (count > 1) {
          retryRuns += count - 1;
        }
      }

      runBreakdown = {
        totalRuns: rawRows.length,
        completedRuns,
        failedRuns,
        cancelledRuns,
        runningRuns,
        retryRuns,
        waitCalls,
        missingUsageRuns,
      };

      const hasUnverifiedRuns = unpricedRowCount > 0 || missingUsageRuns > 0;
      const costStatus: CostVerificationStatus =
        pricedRowCount === 0 && !hasUnverifiedRuns
          ? 'empty'
          : pricedRowCount > 0 && !hasUnverifiedRuns
            ? 'verified'
            : pricedRowCount > 0
              ? 'partial'
              : 'unpriced';

      costSummary = {
        pricingVersion,
        currency: 'USD',
        status: costStatus,
        verifiableCostUsd:
          pricedRowCount > 0 ? Math.round(verifiableCostTotal * 1_000_000) / 1_000_000 : null,
        pricedRowCount,
        unpricedRowCount,
        unpricedModels: Array.from(unpricedModelsSet).sort(),
      };

      const computedDrivers: LocalUsageTopDriver[] = [];
      for (const d of drivers.values()) {
        const hasKnownDriverUsage = d.usages.length > 0;
        const agg = hasKnownDriverUsage ? aggregateTokenUsage(d.usages) : EMPTY_TOKEN_USAGE_STATS;
        const priced = hasKnownDriverUsage
          ? computeVerifiableModelCostUsd(d.model, agg, pricingRates)
          : { status: 'unpriced' as const, costUsd: null };
        const taskRetries =
          d.sessionTaskId && (runsPerTaskId.get(d.sessionTaskId) ?? 0) > 1
            ? (runsPerTaskId.get(d.sessionTaskId) ?? 1) - 1
            : 0;
        computedDrivers.push({
          kind: d.kind,
          label: d.label,
          ...(d.taskKey ? { taskKey: d.taskKey } : {}),
          ...(d.sessionTaskId ? { sessionTaskId: d.sessionTaskId } : {}),
          agentRef: d.agentRef,
          ...(d.model ? { model: d.model } : {}),
          totalTokens: agg.totalTokens,
          runCount: d.runCount,
          failedRuns: d.failedRuns,
          retryRuns: taskRetries,
          costStatus: priced.status,
          verifiableCostUsd: priced.costUsd,
        });
      }
      computedDrivers.sort((a, b) => {
        const aCost = a.verifiableCostUsd ?? -1;
        const bCost = b.verifiableCostUsd ?? -1;
        if (bCost !== aCost) return bCost - aCost;
        if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
        return b.runCount - a.runCount;
      });
      topDrivers = computedDrivers.slice(0, 5);
    }

    return {
      ...(effectiveSinceIso ? { sinceIso: effectiveSinceIso } : {}),
      ...(effectiveUntilIso ? { untilIso: effectiveUntilIso } : {}),
      ...(options?.windowLabel ? { windowLabel: options.windowLabel } : {}),
      ...(options?.days !== undefined ? { days: options.days } : {}),
      ...(options?.domainId ? { domainId: options.domainId } : {}),
      ...(options?.workSessionId ? { workSessionId: options.workSessionId } : {}),
      ...(options?.sessionCode ? { sessionCode: options.sessionCode } : {}),
      ...(options?.sessionTaskId ? { sessionTaskId: options.sessionTaskId } : {}),
      ...(options?.taskKey ? { taskKey: options.taskKey } : {}),
      total,
      rows,
      ...(runBreakdown ? { runBreakdown } : {}),
      ...(costSummary ? { costSummary } : {}),
      ...(topDrivers ? { topDrivers } : {}),
      generatedAt: nowIso(),
    };
  }

  getFixedWindowUsageReport(options?: FixedWindowUsageOptions): FixedWindowUsageReport {
    const startIso = normalizeWindowTimestamp(options?.startIso, 'startIso');
    const endIso = normalizeWindowTimestamp(options?.endIso, 'endIso');
    const endExclusive = Boolean(options?.endExclusive);

    if (startIso && endIso && Date.parse(startIso) > Date.parse(endIso)) {
      throw new Error(
        `Invalid fixed window: startIso ('${startIso}') must be <= endIso ('${endIso}').`,
      );
    }

    const domainId = options?.domainId?.trim() || undefined;
    const workSessionId = options?.workSessionId?.trim() || undefined;
    const sessionTaskId = options?.sessionTaskId?.trim() || undefined;

    const conditions: string[] = [];
    const params: string[] = [];

    if (domainId) {
      conditions.push('s.domain_id = ?');
      params.push(domainId);
    }
    if (workSessionId) {
      conditions.push('r.work_session_id = ?');
      params.push(workSessionId);
    }
    if (sessionTaskId) {
      conditions.push('r.session_task_id = ?');
      params.push(sessionTaskId);
    }
    if (startIso) {
      conditions.push('r.started_at >= ?');
      params.push(startIso);
    }
    if (endIso) {
      conditions.push(endExclusive ? 'r.started_at < ?' : 'r.started_at <= ?');
      params.push(endIso);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const runRows = this.db
      .prepare(
        `SELECT r.rowid AS _rowid, r.id, r.session_id, r.work_session_id, r.session_task_id,
                r.harness_kind, r.agent_ref, r.model, r.usage_json, r.started_at,
                r.finished_at, s.kind AS session_kind
         FROM runs r
         JOIN sessions s ON s.id = r.session_id
         ${whereClause}
         ORDER BY r.started_at ASC, r.rowid ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    // Detect failed/null-usage non-council delegation runs cleanly without mutating DB
    const hasNullUsageCandidate = runRows.some((row) => {
      const usageRaw = row['usage_json'];
      const agentRef = asString(row['agent_ref']);
      const taskId = asOptString(row['session_task_id']);
      return (
        (usageRaw === null || usageRaw === undefined) &&
        !agentRef.startsWith('council:') &&
        !taskId
      );
    });

    interface DelegationWindowRow {
      readonly parentSessionId?: string;
      readonly workSessionId?: string;
      readonly bindingLabel: string;
      readonly startedAtMs: number;
      readonly finishedAtMs?: number;
    }

    const delegationCandidates: DelegationWindowRow[] = [];
    if (hasNullUsageCandidate) {
      const dlgConditions: string[] = [];
      const dlgParams: string[] = [];
      if (domainId) {
        dlgConditions.push('domain_id = ?');
        dlgParams.push(domainId);
      }
      if (workSessionId) {
        dlgConditions.push('work_session_id = ?');
        dlgParams.push(workSessionId);
      }
      if (startIso) {
        dlgConditions.push('started_at >= ?');
        dlgParams.push(new Date(Date.parse(startIso) - 5_000).toISOString());
      }
      if (endIso) {
        dlgConditions.push('started_at <= ?');
        dlgParams.push(new Date(Date.parse(endIso) + 5_000).toISOString());
      }
      const dlgWhere = dlgConditions.length > 0 ? `WHERE ${dlgConditions.join(' AND ')}` : '';
      const dlgRows = this.db
        .prepare(
          `SELECT parent_session_id, work_session_id, binding_label, started_at, finished_at
           FROM role_delegations
           ${dlgWhere}`,
        )
        .all(...dlgParams) as Array<Record<string, unknown>>;
      for (const d of dlgRows) {
        const startedAtMs = Date.parse(asString(d['started_at']));
        if (!Number.isFinite(startedAtMs)) continue;
        const finishedRaw = asOptString(d['finished_at']);
        const finishedMs = finishedRaw ? Date.parse(finishedRaw) : Number.NaN;
        const pSid = asOptString(d['parent_session_id']);
        const wsId = asOptString(d['work_session_id']);
        delegationCandidates.push({
          ...(pSid ? { parentSessionId: pSid } : {}),
          ...(wsId ? { workSessionId: wsId } : {}),
          bindingLabel: asString(d['binding_label']),
          startedAtMs,
          ...(Number.isFinite(finishedMs) ? { finishedAtMs: finishedMs } : {}),
        });
      }
    }

    const matchesNullUsageDelegation = (
      sessionId: string,
      wsId: string | undefined,
      agentRef: string,
      startedAt: string,
      finishedAt: string | undefined,
    ): boolean => {
      if (delegationCandidates.length === 0) return false;
      const runStartMs = Date.parse(startedAt);
      if (!Number.isFinite(runStartMs)) return false;
      const runFinishMs = finishedAt ? Date.parse(finishedAt) : Number.NaN;
      for (const dlg of delegationCandidates) {
        if (dlg.parentSessionId && dlg.parentSessionId !== sessionId) continue;
        if (!dlg.parentSessionId && dlg.workSessionId && dlg.workSessionId !== wsId) continue;
        if (Math.abs(runStartMs - dlg.startedAtMs) > 2_000) continue;
        if (dlg.bindingLabel && !dlg.bindingLabel.startsWith(agentRef)) continue;
        if (Number.isFinite(runFinishMs) && dlg.finishedAtMs !== undefined) {
          if (Math.abs(runFinishMs - dlg.finishedAtMs) > 2_000) continue;
        }
        return true;
      }
      return false;
    };

    interface ParsedRunRow {
      readonly id: string;
      readonly sessionId: string;
      readonly workSessionId?: string;
      readonly sessionTaskId?: string;
      readonly sessionKind: string;
      readonly harnessKind: HarnessKind;
      readonly agentRef: string;
      readonly model?: string;
      readonly startedAt: string;
      readonly isExternalContext: boolean;
      readonly normalizedUsage?: TokenUsageStats;
      readonly usageToolCalls: number;
    }

    const parsedRuns: ParsedRunRow[] = [];
    const primarySessionIds = new Set<string>();
    const runIds: string[] = [];

    for (const row of runRows) {
      const id = asString(row['id']);
      const sessionId = asString(row['session_id']);
      const wsId = asOptString(row['work_session_id']);
      const taskId = asOptString(row['session_task_id']);
      const sessionKind = asString(row['session_kind']);
      const rawHarness = asString(row['harness_kind']);
      const harnessKind: HarnessKind =
        rawHarness === 'native' || rawHarness === 'pi' || rawHarness === 'acp'
          ? rawHarness
          : 'native';
      const agentRef = asString(row['agent_ref']) || `${harnessKind}:unknown`;
      const model = asOptString(row['model']);
      const startedAt = asString(row['started_at']);
      const finishedAt = asOptString(row['finished_at']);
      const usage = parseStoredUsage(row['usage_json']);

      const isExternalContext =
        usage?.externalContext === true ||
        agentRef.startsWith('council:') ||
        (!usage &&
          !taskId &&
          matchesNullUsageDelegation(sessionId, wsId, agentRef, startedAt, finishedAt));

      const rawNormalized = usage ? normalizeUsageRecord(usage) : undefined;
      const normalizedUsage =
        rawNormalized && hasKnownTokenUsage(rawNormalized) ? rawNormalized : undefined;
      const usageToolCalls = rawNormalized ? rawNormalized.toolCalls : 0;

      runIds.push(id);
      if (!isExternalContext) {
        primarySessionIds.add(sessionId);
      }
      parsedRuns.push({
        id,
        sessionId,
        ...(wsId ? { workSessionId: wsId } : {}),
        ...(taskId ? { sessionTaskId: taskId } : {}),
        sessionKind,
        harnessKind,
        agentRef,
        ...(model ? { model } : {}),
        startedAt,
        isExternalContext,
        ...(normalizedUsage ? { normalizedUsage } : {}),
        usageToolCalls,
      });
    }

    // Determine cold vs warm per session using full read-only session run history
    const externalRunIds = new Set(
      parsedRuns.filter((r) => r.isExternalContext).map((r) => r.id),
    );
    const firstPrimaryRunIdBySession = new Map<string, string>();
    const uniqueSessionIds = [...primarySessionIds];
    const chunkSize = 500;
    for (let i = 0; i < uniqueSessionIds.length; i += chunkSize) {
      const chunk = uniqueSessionIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const historyRows = this.db
        .prepare(
          `SELECT id, session_id, agent_ref, usage_json
           FROM runs
           WHERE session_id IN (${placeholders})
           ORDER BY started_at ASC, rowid ASC`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const h of historyRows) {
        const sid = asString(h['session_id']);
        if (firstPrimaryRunIdBySession.has(sid)) continue;
        const runId = asString(h['id']);
        if (externalRunIds.has(runId)) continue;
        const usage = parseStoredUsage(h['usage_json']);
        const agentRef = asString(h['agent_ref']);
        if (usage?.externalContext === true || agentRef.startsWith('council:')) continue;
        firstPrimaryRunIdBySession.set(sid, runId);
      }
    }

    // Batch-read run_events for tool, wait, and approval counts
    const eventCountsByRun = new Map<
      string,
      { toolStarted: number; waitCalls: number; permRequested: number; permResolved: number }
    >();
    for (let i = 0; i < runIds.length; i += chunkSize) {
      const chunk = runIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const evRows = this.db
        .prepare(
          `SELECT run_id, type, payload_json
           FROM run_events
           WHERE run_id IN (${placeholders})
             AND type IN ('tool.started', 'permission.requested', 'permission.resolved')`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const ev of evRows) {
        const rid = asString(ev['run_id']);
        const evType = asString(ev['type']);
        let counts = eventCountsByRun.get(rid);
        if (!counts) {
          counts = { toolStarted: 0, waitCalls: 0, permRequested: 0, permResolved: 0 };
          eventCountsByRun.set(rid, counts);
        }
        if (evType === 'tool.started') {
          counts.toolStarted += 1;
          const payload = parseJsonSafe<Record<string, unknown>>(ev['payload_json']);
          if (isTaskWaitToolEvent(payload)) {
            counts.waitCalls += 1;
          }
        } else if (evType === 'permission.requested') {
          counts.permRequested += 1;
        } else if (evType === 'permission.resolved') {
          counts.permResolved += 1;
        }
      }
    }

    interface GroupAcc {
      readonly category: FixedWindowRunCategory;
      readonly harnessKind: HarnessKind;
      readonly agentRef: string;
      readonly model?: string;
      readonly contextWarmth: FixedWindowContextWarmth;
      readonly externalContext: boolean;
      readonly knownUsages: TokenUsageStats[];
      unknownUsageRunCount: number;
      toolCalls: number;
      waitCalls: number;
      approvalRequests: number;
      firstStartedAt?: string;
      lastStartedAt?: string;
    }

    const primaryGroupMap = new Map<string, GroupAcc>();
    const delegationGroupMap = new Map<string, GroupAcc>();
    const primaryKnown: TokenUsageStats[] = [];
    let primaryUnknown = 0;
    const delegationKnown: TokenUsageStats[] = [];
    let delegationUnknown = 0;
    const coldKnown: TokenUsageStats[] = [];
    let coldUnknown = 0;
    const warmKnown: TokenUsageStats[] = [];
    let warmUnknown = 0;

    let primaryToolCalls = 0;
    let primaryWaitCalls = 0;
    let primaryApprovalRequests = 0;
    let delegationToolCalls = 0;
    let delegationWaitCalls = 0;
    let delegationApprovalRequests = 0;

    const byTaskAcc = new Map<string, { known: TokenUsageStats[]; unknown: number }>();

    for (const run of parsedRuns) {
      const ev = eventCountsByRun.get(run.id);
      const runToolCalls = Math.max(ev?.toolStarted ?? 0, run.usageToolCalls);
      const runWaitCalls = ev?.waitCalls ?? 0;
      const runApprovals =
        ev && ev.permRequested > 0 ? ev.permRequested : (ev?.permResolved ?? 0);

      const category: FixedWindowRunCategory = run.isExternalContext
        ? 'delegation'
        : run.sessionTaskId || run.sessionKind === 'task_worker'
          ? 'task'
          : run.workSessionId || run.sessionKind === 'work'
            ? 'orchestrator'
            : 'main';

      const contextWarmth: FixedWindowContextWarmth = run.isExternalContext
        ? 'cold'
        : firstPrimaryRunIdBySession.get(run.sessionId) === run.id
          ? 'cold'
          : 'warm';

      if (run.isExternalContext) {
        if (run.normalizedUsage) {
          delegationKnown.push(run.normalizedUsage);
        } else {
          delegationUnknown += 1;
        }
        delegationToolCalls += runToolCalls;
        delegationWaitCalls += runWaitCalls;
        delegationApprovalRequests += runApprovals;
      } else {
        if (run.normalizedUsage) {
          primaryKnown.push(run.normalizedUsage);
          if (contextWarmth === 'cold') {
            coldKnown.push(run.normalizedUsage);
          } else {
            warmKnown.push(run.normalizedUsage);
          }
        } else {
          primaryUnknown += 1;
          if (contextWarmth === 'cold') {
            coldUnknown += 1;
          } else {
            warmUnknown += 1;
          }
        }
        primaryToolCalls += runToolCalls;
        primaryWaitCalls += runWaitCalls;
        primaryApprovalRequests += runApprovals;

        if (run.sessionTaskId) {
          let taskAcc = byTaskAcc.get(run.sessionTaskId);
          if (!taskAcc) {
            taskAcc = { known: [], unknown: 0 };
            byTaskAcc.set(run.sessionTaskId, taskAcc);
          }
          if (run.normalizedUsage) {
            taskAcc.known.push(run.normalizedUsage);
          } else {
            taskAcc.unknown += 1;
          }
        }
      }

      const targetMap = run.isExternalContext ? delegationGroupMap : primaryGroupMap;
      const groupKey = `${category}\0${run.harnessKind}\0${run.agentRef}\0${run.model ?? ''}\0${contextWarmth}`;
      let acc = targetMap.get(groupKey);
      if (!acc) {
        acc = {
          category,
          harnessKind: run.harnessKind,
          agentRef: run.agentRef,
          ...(run.model ? { model: run.model } : {}),
          contextWarmth,
          externalContext: run.isExternalContext,
          knownUsages: [],
          unknownUsageRunCount: 0,
          toolCalls: 0,
          waitCalls: 0,
          approvalRequests: 0,
          firstStartedAt: run.startedAt,
          lastStartedAt: run.startedAt,
        };
        targetMap.set(groupKey, acc);
      }
      if (run.normalizedUsage) {
        acc.knownUsages.push(run.normalizedUsage);
      } else {
        acc.unknownUsageRunCount += 1;
      }
      acc.toolCalls += runToolCalls;
      acc.waitCalls += runWaitCalls;
      acc.approvalRequests += runApprovals;
      if (!acc.firstStartedAt || run.startedAt < acc.firstStartedAt) {
        acc.firstStartedAt = run.startedAt;
      }
      if (!acc.lastStartedAt || run.startedAt > acc.lastStartedAt) {
        acc.lastStartedAt = run.startedAt;
      }
    }

    const finalizeGroups = (map: Map<string, GroupAcc>): FixedWindowUsageGroup[] => {
      const list: FixedWindowUsageGroup[] = [];
      for (const acc of map.values()) {
        const activity: FixedWindowActivityCounts = {
          toolCalls: acc.toolCalls,
          waitCalls: acc.waitCalls,
          approvalRequests: acc.approvalRequests,
        };
        list.push({
          category: acc.category,
          harnessKind: acc.harnessKind,
          agentRef: acc.agentRef,
          ...(acc.model ? { model: acc.model } : {}),
          contextWarmth: acc.contextWarmth,
          externalContext: acc.externalContext,
          metrics: buildFixedWindowTokenMetrics(acc.knownUsages, acc.unknownUsageRunCount),
          activity,
          ...(acc.firstStartedAt ? { firstStartedAt: acc.firstStartedAt } : {}),
          ...(acc.lastStartedAt ? { lastStartedAt: acc.lastStartedAt } : {}),
        });
      }
      list.sort((a, b) => {
        const aTok = a.metrics.totalTokens ?? -1;
        const bTok = b.metrics.totalTokens ?? -1;
        if (bTok !== aTok) return bTok - aTok;
        if (b.metrics.totalRunCount !== a.metrics.totalRunCount) {
          return b.metrics.totalRunCount - a.metrics.totalRunCount;
        }
        if (a.category !== b.category) return a.category.localeCompare(b.category);
        if (a.agentRef !== b.agentRef) return a.agentRef.localeCompare(b.agentRef);
        const aModel = a.model ?? '';
        const bModel = b.model ?? '';
        if (aModel !== bModel) return aModel.localeCompare(bModel);
        return a.contextWarmth.localeCompare(b.contextWarmth);
      });
      return list;
    };

    // Session-level handoff counts in the fixed window (omitted when scoped to a single task)
    let handoffs: FixedWindowHandoffCounts = { total: 0, llm: 0, heuristic: 0 };
    if (!sessionTaskId) {
      const handoffConditions: string[] = [];
      const handoffParams: string[] = [];
      if (domainId) {
        handoffConditions.push('domain_id = ?');
        handoffParams.push(domainId);
      }
      if (workSessionId) {
        handoffConditions.push('work_session_id = ?');
        handoffParams.push(workSessionId);
      }
      if (startIso) {
        handoffConditions.push('created_at >= ?');
        handoffParams.push(startIso);
      }
      if (endIso) {
        handoffConditions.push(endExclusive ? 'created_at < ?' : 'created_at <= ?');
        handoffParams.push(endIso);
      }
      const handoffWhere =
        handoffConditions.length > 0 ? `WHERE ${handoffConditions.join(' AND ')}` : '';
      const handoffRows = this.db
        .prepare(
          `SELECT summary_source, COUNT(*) AS cnt
           FROM session_handoffs
           ${handoffWhere}
           GROUP BY summary_source`,
        )
        .all(...handoffParams) as Array<{ summary_source?: string; cnt?: number }>;
      let llm = 0;
      let heuristic = 0;
      for (const h of handoffRows) {
        const cnt = asNumber(h.cnt);
        if (h.summary_source === 'llm') {
          llm += cnt;
        } else if (h.summary_source === 'heuristic') {
          heuristic += cnt;
        }
      }
      handoffs = { total: llm + heuristic, llm, heuristic };
    }

    const byTaskId: Record<string, FixedWindowTokenMetrics> = {};
    for (const [taskId, acc] of byTaskAcc.entries()) {
      byTaskId[taskId] = buildFixedWindowTokenMetrics(acc.known, acc.unknown);
    }

    const primary = buildFixedWindowTokenMetrics(primaryKnown, primaryUnknown);
    const delegations = buildFixedWindowTokenMetrics(delegationKnown, delegationUnknown);
    const total = buildFixedWindowTokenMetrics(
      [...primaryKnown, ...delegationKnown],
      primaryUnknown + delegationUnknown,
    );

    return {
      window: {
        ...(startIso ? { startIso } : {}),
        ...(endIso ? { endIso } : {}),
        endExclusive,
      },
      filters: {
        ...(domainId ? { domainId } : {}),
        ...(workSessionId ? { workSessionId } : {}),
        ...(sessionTaskId ? { sessionTaskId } : {}),
      },
      primary,
      delegations,
      total,
      byContextWarmth: {
        cold: buildFixedWindowTokenMetrics(coldKnown, coldUnknown),
        warm: buildFixedWindowTokenMetrics(warmKnown, warmUnknown),
      },
      activity: {
        toolCalls: primaryToolCalls,
        waitCalls: primaryWaitCalls,
        approvalRequests: primaryApprovalRequests,
      },
      delegationActivity: {
        toolCalls: delegationToolCalls,
        waitCalls: delegationWaitCalls,
        approvalRequests: delegationApprovalRequests,
      },
      handoffs,
      groups: finalizeGroups(primaryGroupMap),
      delegationGroups: finalizeGroups(delegationGroupMap),
      byTaskId,
      generatedAt: nowIso(),
    };
  }

  getSessionTaskTokenUsage(taskId: string): TokenUsageStats {
    const runRows = this.db
      .prepare('SELECT agent_ref, usage_json FROM runs WHERE session_task_id = ?')
      .all(taskId) as Array<Record<string, unknown>>;

    if (runRows.length > 0) {
      const usages: TokenUsageStats[] = [];
      for (const row of runRows) {
        const usage = parseStoredUsage(row['usage_json']);
        if (!usage) continue;
        const agentRef = asString(row['agent_ref']);
        if (usage.externalContext === true || agentRef.startsWith('council:')) continue;
        const normalized = normalizeUsageRecord(usage);
        if (normalized.runCount > 0) usages.push(normalized);
      }
      return usages.length > 0 ? aggregateTokenUsage(usages) : EMPTY_TOKEN_USAGE_STATS;
    }

    const taskRow = this.db
      .prepare('SELECT worker_session_id FROM session_tasks WHERE id = ?')
      .get(taskId) as { worker_session_id?: string | null } | undefined;
    const workerSessionId = asOptString(taskRow?.worker_session_id);
    if (!workerSessionId) return EMPTY_TOKEN_USAGE_STATS;

    const sharedRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM session_tasks WHERE worker_session_id = ? AND id != ?')
      .get(workerSessionId, taskId) as { cnt?: number } | undefined;
    if (asNumber(sharedRow?.cnt) > 0) return EMPTY_TOKEN_USAGE_STATS;

    const msgRows = this.db
      .prepare('SELECT usage_json FROM messages WHERE session_id = ? AND usage_json IS NOT NULL')
      .all(workerSessionId) as Array<Record<string, unknown>>;
    const usages: TokenUsageStats[] = [];
    for (const row of msgRows) {
      const usage = parseStoredUsage(row['usage_json']);
      if (!usage || usage.externalContext === true) continue;
      const normalized = normalizeUsageRecord(usage);
      if (normalized.runCount > 0) usages.push(normalized);
    }
    return usages.length > 0 ? aggregateTokenUsage(usages) : EMPTY_TOKEN_USAGE_STATS;
  }

  getMainSessionTokenUsage(sessionId: string): TokenUsageStats {
    const runRows = this.db
      .prepare(
        'SELECT agent_ref, usage_json FROM runs WHERE session_id = ? AND work_session_id IS NULL AND usage_json IS NOT NULL',
      )
      .all(sessionId) as Array<Record<string, unknown>>;

    const runUsages: TokenUsageStats[] = [];
    for (const row of runRows) {
      const usage = parseStoredUsage(row['usage_json']);
      if (!usage) continue;
      const agentRef = asString(row['agent_ref']);
      if (usage.externalContext === true || agentRef.startsWith('council:')) continue;
      const normalized = normalizeUsageRecord(usage);
      if (normalized.runCount > 0) runUsages.push(normalized);
    }
    const runAgg = runUsages.length > 0 ? aggregateTokenUsage(runUsages) : EMPTY_TOKEN_USAGE_STATS;
    if (runAgg.totalTokens > 0) {
      return runAgg;
    }

    const msgRows = this.db
      .prepare('SELECT usage_json FROM messages WHERE session_id = ? AND usage_json IS NOT NULL')
      .all(sessionId) as Array<Record<string, unknown>>;
    const msgUsages: TokenUsageStats[] = [];
    for (const row of msgRows) {
      const usage = parseStoredUsage(row['usage_json']);
      if (!usage || usage.externalContext === true) continue;
      const normalized = normalizeUsageRecord(usage);
      if (normalized.runCount > 0) msgUsages.push(normalized);
    }
    const msgAgg = msgUsages.length > 0 ? aggregateTokenUsage(msgUsages) : EMPTY_TOKEN_USAGE_STATS;
    if (msgAgg.totalTokens > 0) {
      return msgAgg;
    }
    if (runUsages.length > 0) {
      return runAgg;
    }
    return msgUsages.length > 0 ? msgAgg : EMPTY_TOKEN_USAGE_STATS;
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

  /**
   * Prunes expired or excess `run_events` belonging to finished runs (`status != 'running'`).
   * Never deletes events from actively running runs.
   */
  pruneOldRunEvents(options?: {
    readonly retentionDays?: number;
    readonly maxRows?: number;
    readonly nowMs?: number;
  }): { readonly deletedByAge: number; readonly deletedByCap: number } {
    const retentionDays = options?.retentionDays ?? this.runEventsRetentionDays;
    const maxRows = options?.maxRows ?? this.runEventsMaxRows;
    const nowMs = options?.nowMs ?? Date.now();
    let deletedByAge = 0;
    let deletedByCap = 0;

    if (retentionDays > 0) {
      const cutoffIso = new Date(nowMs - retentionDays * 86_400_000).toISOString();
      const res = this.db
        .prepare(
          `DELETE FROM run_events
           WHERE created_at < ?
             AND run_id IN (SELECT id FROM runs WHERE status != 'running')`,
        )
        .run(cutoffIso);
      deletedByAge = Number(res.changes ?? 0);
    }

    if (maxRows > 0) {
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM run_events
           WHERE run_id IN (SELECT id FROM runs WHERE status != 'running')`,
        )
        .get() as { n?: number } | undefined;
      const totalFinished = asNumber(countRow?.n);
      const excess = totalFinished - maxRows;
      if (excess > 0) {
        const res = this.db
          .prepare(
            `DELETE FROM run_events
             WHERE id IN (
               SELECT re.id FROM run_events re
               JOIN runs r ON r.id = re.run_id
               WHERE r.status != 'running'
               ORDER BY re.id ASC
               LIMIT ?
             )`,
          )
          .run(excess);
        deletedByCap = Number(res.changes ?? 0);
      }
    }

    return { deletedByAge, deletedByCap };
  }

  /**
   * Prunes expired or excess `decision_logs` rows without user feedback (`feedback IS NULL`).
   * Never deletes rows with explicit or implicit user feedback (`feedback IS NOT NULL`).
   */
  pruneOldDecisionLogs(options?: {
    readonly retentionDays?: number;
    readonly maxRows?: number;
    readonly nowMs?: number;
  }): { readonly deletedByAge: number; readonly deletedByCap: number } {
    const retentionDays = options?.retentionDays ?? this.decisionLogsRetentionDays;
    const maxRows = options?.maxRows ?? this.decisionLogsMaxRows;
    const nowMs = options?.nowMs ?? Date.now();
    let deletedByAge = 0;
    let deletedByCap = 0;

    if (retentionDays > 0) {
      const cutoffIso = new Date(nowMs - retentionDays * 86_400_000).toISOString();
      const res = this.db
        .prepare(
          `DELETE FROM decision_logs
           WHERE created_at < ?
             AND feedback IS NULL`,
        )
        .run(cutoffIso);
      deletedByAge = Number(res.changes ?? 0);
    }

    if (maxRows > 0) {
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM decision_logs
           WHERE feedback IS NULL`,
        )
        .get() as { n?: number } | undefined;
      const totalPrunable = asNumber(countRow?.n);
      const excess = totalPrunable - maxRows;
      if (excess > 0) {
        const res = this.db
          .prepare(
            `DELETE FROM decision_logs
             WHERE id IN (
               SELECT id FROM decision_logs
               WHERE feedback IS NULL
               ORDER BY created_at ASC, rowid ASC
               LIMIT ?
             )`,
          )
          .run(excess);
        deletedByCap = Number(res.changes ?? 0);
      }
    }

    return { deletedByAge, deletedByCap };
  }

  /**
   * Rotates `<dbPath>.bak-v*` migration backups, keeping only the most recent `keep` files.
   */
  rotateMigrationBackups(keep = this.maxMigrationBackups): number {
    if (this.dbPath === ':memory:' || keep < 0) return 0;
    const dir = path.dirname(this.dbPath);
    const prefix = `${path.basename(this.dbPath)}.bak-v`;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
    } catch {
      return 0;
    }
    if (entries.length <= keep) return 0;

    const withStat = entries
      .map((name) => {
        const fullPath = path.join(dir, name);
        try {
          const st = fs.statSync(fullPath);
          return { name, fullPath, mtimeMs: st.mtimeMs };
        } catch {
          return undefined;
        }
      })
      .filter((x): x is { name: string; fullPath: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    let removed = 0;
    for (const stale of withStat.slice(keep)) {
      try {
        fs.unlinkSync(stale.fullPath);
        removed += 1;
      } catch {
        // Ignore deletion race or permission errors
      }
    }
    return removed;
  }

  private getDatabasePageStats(): {
    readonly pageCount: number;
    readonly freelistCount: number;
    readonly pageSize: number;
    readonly totalBytes: number;
    readonly freelistBytes: number;
    readonly freelistRatio: number;
  } {
    const pageCountRow = this.db.prepare('PRAGMA page_count;').get() as
      | { page_count?: number }
      | undefined;
    const freelistRow = this.db.prepare('PRAGMA freelist_count;').get() as
      | { freelist_count?: number }
      | undefined;
    const pageSizeRow = this.db.prepare('PRAGMA page_size;').get() as
      | { page_size?: number }
      | undefined;
    const pageCount = asNumber(pageCountRow?.page_count);
    const freelistCount = asNumber(freelistRow?.freelist_count);
    const pageSize = asNumber(pageSizeRow?.page_size);
    const totalBytes = pageCount * pageSize;
    const freelistBytes = freelistCount * pageSize;
    const freelistRatio = pageCount > 0 ? freelistCount / pageCount : 0;
    return { pageCount, freelistCount, pageSize, totalBytes, freelistBytes, freelistRatio };
  }

  private runVacuum(
    before: ReturnType<SqliteStore['getDatabasePageStats']>,
    busyTimeoutMs?: number,
  ): CompactDatabaseResult {
    const useTemporaryBusyTimeout =
      busyTimeoutMs !== undefined && busyTimeoutMs !== DEFAULT_BUSY_TIMEOUT_MS;
    try {
      if (useTemporaryBusyTimeout) {
        this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))};`);
      }
      this.db.exec('VACUUM;');
      const after = this.getDatabasePageStats();
      return {
        beforeBytes: before.totalBytes,
        afterBytes: after.totalBytes,
        freelistPages: before.freelistCount,
        vacuumed: true,
      };
    } catch {
      return {
        beforeBytes: before.totalBytes,
        afterBytes: before.totalBytes,
        freelistPages: before.freelistCount,
        vacuumed: false,
      };
    } finally {
      if (useTemporaryBusyTimeout) {
        try {
          this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
        } catch {
          // Ignore restore error if database is closing
        }
      }
    }
  }

  /**
   * Manually compacts the SQLite database file with `VACUUM;` (non-fatal).
   */
  compactDatabase(options?: { readonly busyTimeoutMs?: number }): CompactDatabaseResult {
    let before: ReturnType<SqliteStore['getDatabasePageStats']>;
    try {
      before = this.getDatabasePageStats();
    } catch {
      return { beforeBytes: 0, afterBytes: 0, freelistPages: 0, vacuumed: false };
    }
    if (this.dbPath === ':memory:') {
      return {
        beforeBytes: before.totalBytes,
        afterBytes: before.totalBytes,
        freelistPages: before.freelistCount,
        vacuumed: false,
      };
    }
    return this.runVacuum(before, options?.busyTimeoutMs);
  }

  /**
   * Checks SQLite freelist pages and runs `VACUUM;` when both freelistBytes >= threshold (default 20MB)
   * and freelistRatio >= threshold (default 0.30). Non-fatal on error.
   */
  reclaimFreelistIfNeeded(options?: {
    readonly minFreelistBytes?: number;
    readonly minFreelistRatio?: number;
    readonly busyTimeoutMs?: number;
  }): CompactDatabaseResult {
    let before: ReturnType<SqliteStore['getDatabasePageStats']>;
    try {
      before = this.getDatabasePageStats();
    } catch {
      return { beforeBytes: 0, afterBytes: 0, freelistPages: 0, vacuumed: false };
    }
    if (this.dbPath === ':memory:') {
      return {
        beforeBytes: before.totalBytes,
        afterBytes: before.totalBytes,
        freelistPages: before.freelistCount,
        vacuumed: false,
      };
    }
    const minFreelistBytes = options?.minFreelistBytes ?? this.vacuumMinFreelistBytes;
    const minFreelistRatio = options?.minFreelistRatio ?? this.vacuumMinFreelistRatio;
    if (before.freelistBytes < minFreelistBytes || before.freelistRatio < minFreelistRatio) {
      return {
        beforeBytes: before.totalBytes,
        afterBytes: before.totalBytes,
        freelistPages: before.freelistCount,
        vacuumed: false,
      };
    }
    return this.runVacuum(before, options?.busyTimeoutMs);
  }

  // ---- Session Checkpoints ----

  private mapCheckpoint(row: Record<string, unknown>): SessionCheckpoint {
    const confirmedIntent = asOptString(row['confirmed_intent']);
    const criterion = asOptString(row['criterion']);
    return {
      id: asString(row['id']),
      workSessionId: asString(row['work_session_id']),
      version: asNumber(row['version']),
      stage: mapLegacyTaskStatusToWorkSessionStatus(row['stage']),
      ...(confirmedIntent !== undefined ? { confirmedIntent } : {}),
      ...(criterion !== undefined ? { criterion } : {}),
      decisions: parseJson<string[]>(row['decisions_json']) ?? [],
      blockers: parseJson<string[]>(row['blockers_json']) ?? [],
      nextAction: asString(row['next_action']),
      contextSummary: asString(row['context_summary']),
      activeTaskKeys: parseJson<string[]>(row['active_task_keys_json']) ?? [],
      createdAt: asString(row['created_at']),
    };
  }

  createSessionCheckpoint(input: {
    readonly workSessionId: string;
    readonly stage: WorkSessionStatus;
    readonly confirmedIntent?: string;
    readonly criterion?: string;
    readonly decisions?: readonly string[];
    readonly blockers?: readonly string[];
    readonly nextAction: string;
    readonly contextSummary: string;
    readonly activeTaskKeys?: readonly string[];
  }): SessionCheckpoint {
    const latest = this.db
      .prepare('SELECT MAX(version) AS mv FROM session_checkpoints WHERE work_session_id = ?')
      .get(input.workSessionId) as { mv: number | null };
    const nextVersion = (latest.mv ?? 0) + 1;
    const id = newId('chk');
    const now = nowIso();
    this.db
      .prepare(`
        INSERT INTO session_checkpoints (
          id, work_session_id, version, stage, confirmed_intent, criterion,
          decisions_json, blockers_json, next_action, context_summary, active_task_keys_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.workSessionId,
        nextVersion,
        input.stage,
        input.confirmedIntent ?? null,
        input.criterion ?? null,
        JSON.stringify(input.decisions ?? []),
        JSON.stringify(input.blockers ?? []),
        input.nextAction,
        input.contextSummary,
        JSON.stringify(input.activeTaskKeys ?? []),
        now,
      );
    return this.getLatestSessionCheckpoint(input.workSessionId)!;
  }

  getLatestSessionCheckpoint(workSessionId: string): SessionCheckpoint | undefined {
    const row = this.db
      .prepare('SELECT * FROM session_checkpoints WHERE work_session_id = ? ORDER BY version DESC LIMIT 1')
      .get(workSessionId) as Record<string, unknown> | undefined;
    return row ? this.mapCheckpoint(row) : undefined;
  }

  listSessionCheckpoints(workSessionId: string, limit = 20): SessionCheckpoint[] {
    const rows = this.db
      .prepare('SELECT * FROM session_checkpoints WHERE work_session_id = ? ORDER BY version DESC LIMIT ?')
      .all(workSessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCheckpoint(r));
  }

  // ---- Role Delegations & WorkSession Leases ----

  private mapRoleDelegation(row: Record<string, unknown>): RoleDelegationRecord {
    const parentSessionId = asOptString(row['parent_session_id']);
    const workSessionId = asOptString(row['work_session_id']);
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
      ...(workSessionId !== undefined ? { workSessionId } : {}),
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
    readonly workSessionId?: string;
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
          id, domain_id, parent_session_id, work_session_id, role_id, mode, prompt,
          binding_label, status, owner_pid, owner_token, heartbeat_at, started_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.domainId,
        input.parentSessionId ?? null,
        input.workSessionId ?? null,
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

  getWorkSessionLease(
    workSessionId: string,
    staleTtlMs = LEASE_STALE_TTL_MS,
  ): {
    readonly ownerPid?: number;
    readonly ownerToken?: string;
    readonly heartbeatAt?: string;
    readonly active: boolean;
  } {
    const row = this.db
      .prepare('SELECT owner_pid, owner_token, heartbeat_at FROM work_sessions WHERE id = ?')
      .get(workSessionId) as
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

  acquireWorkSessionLease(
    workSessionId: string,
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
        .prepare('SELECT owner_pid, owner_token, heartbeat_at FROM work_sessions WHERE id = ?')
        .get(workSessionId) as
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
        .prepare(
          'UPDATE work_sessions SET owner_pid = ?, owner_token = ?, heartbeat_at = ? WHERE id = ?',
        )
        .run(ownerPid, ownerToken, nowIso(), workSessionId);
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

  heartbeatWorkSessionLease(workSessionId: string, ownerToken: string): boolean {
    const res = this.db
      .prepare('UPDATE work_sessions SET heartbeat_at = ? WHERE id = ? AND owner_token = ?')
      .run(nowIso(), workSessionId, ownerToken);
    return Number(res.changes ?? 0) > 0;
  }

  releaseWorkSessionLease(workSessionId: string, ownerToken?: string): void {
    if (ownerToken) {
      this.db
        .prepare(
          'UPDATE work_sessions SET owner_pid = NULL, owner_token = NULL, heartbeat_at = NULL WHERE id = ? AND owner_token = ?',
        )
        .run(workSessionId, ownerToken);
    } else {
      this.db
        .prepare(
          'UPDATE work_sessions SET owner_pid = NULL, owner_token = NULL, heartbeat_at = NULL WHERE id = ?',
        )
        .run(workSessionId);
    }
  }

  listStaleInFlightWorkSessions(options?: {
    readonly activeWorkSessionIds?: ReadonlySet<string>;
    readonly selfOwnerToken?: string;
    readonly staleTtlMs?: number;
  }): WorkSession[] {
    const rows = this.db
      .prepare(
        `SELECT ws.* FROM work_sessions ws
         WHERE ws.status = 'active'
           AND (
             ws.owner_token IS NOT NULL
             OR ws.owner_pid IS NOT NULL
             OR EXISTS (
               SELECT 1 FROM session_tasks st
               WHERE st.scope_type = 'work_session'
                 AND st.scope_id = ws.id
                 AND st.status IN ('in_progress', 'waiting_approval')
                 AND COALESCE(st.task_kind, '') != 'proposal'
             )
           )`,
      )
      .all() as Array<Record<string, unknown>>;
    const stale: WorkSession[] = [];
    for (const row of rows) {
      const id = asString(row['id']);
      if (options?.activeWorkSessionIds?.has(id)) continue;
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
      stale.push(this.mapWorkSession(row));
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
    readonly parentSessionId?: string;
    readonly workSessionId?: string;
    readonly roleId?: RoleId;
    readonly status?: RoleDelegationStatus;
    readonly limit?: number;
  }): RoleDelegationRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.domainId) {
      clauses.push('domain_id = ?');
      params.push(filter.domainId);
    }
    if (filter?.parentSessionId) {
      clauses.push('parent_session_id = ?');
      params.push(filter.parentSessionId);
    }
    if (filter?.workSessionId) {
      clauses.push('work_session_id = ?');
      params.push(filter.workSessionId);
    }
    if (filter?.roleId) {
      clauses.push('role_id = ?');
      params.push(filter.roleId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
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
    const opts: {
      readonly activeIds?: ReadonlySet<string>;
      readonly selfOwnerToken?: string;
      readonly staleTtlMs?: number;
    } =
      options && 'has' in options
        ? { activeIds: options }
        : (options ?? {});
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

  /**
   * Reclaims orphaned `runs` rows stuck in `status = 'running'` after a crashed or restarted process,
   * including worker runs belonging to WorkSessions that have already transitioned out of `active`.
   */
  recoverStaleRuns(options?: {
    readonly activeRunIds?: ReadonlySet<string>;
    readonly activeWorkSessionIds?: ReadonlySet<string>;
    readonly selfOwnerToken?: string;
    readonly staleTtlMs?: number;
  }): number {
    const rows = this.db
      .prepare(
        `SELECT r.id AS run_id,
                r.session_id AS session_id,
                COALESCE(
                  r.work_session_id,
                  (SELECT st.scope_id FROM session_tasks st
                   WHERE st.scope_type = 'work_session'
                     AND st.worker_session_id = r.session_id
                   ORDER BY st.updated_at DESC
                   LIMIT 1)
                ) AS resolved_ws_id,
                ws.status AS ws_status,
                ws.owner_pid AS owner_pid,
                ws.owner_token AS owner_token,
                ws.heartbeat_at AS heartbeat_at
         FROM runs r
         LEFT JOIN work_sessions ws
           ON ws.id = COALESCE(
             r.work_session_id,
             (SELECT st.scope_id FROM session_tasks st
              WHERE st.scope_type = 'work_session'
                AND st.worker_session_id = r.session_id
              ORDER BY st.updated_at DESC
              LIMIT 1)
           )
         WHERE r.status = 'running'`,
      )
      .all() as Array<{
      run_id: string;
      session_id: string;
      resolved_ws_id?: string | null;
      ws_status?: string | null;
      owner_pid?: number | null;
      owner_token?: string | null;
      heartbeat_at?: string | null;
    }>;

    const now = nowIso();
    let count = 0;
    for (const row of rows) {
      if (options?.activeRunIds?.has(row.run_id)) continue;
      const wsId = asOptString(row.resolved_ws_id);
      if (wsId && options?.activeWorkSessionIds?.has(wsId)) continue;
      if (row.ws_status === 'active') {
        const ownerPid = typeof row.owner_pid === 'number' ? row.owner_pid : undefined;
        const ownerToken = asOptString(row.owner_token);
        const heartbeatAt = asOptString(row.heartbeat_at);
        if (
          isLeaseActive(ownerPid, ownerToken, heartbeatAt, {
            ...(options?.selfOwnerToken ? { selfToken: options.selfOwnerToken } : {}),
            ...(options?.staleTtlMs !== undefined ? { staleTtlMs: options.staleTtlMs } : {}),
          })
        ) {
          continue;
        }
      }
      const res = this.db
        .prepare(`
          UPDATE runs
          SET status = 'cancelled',
              error = COALESCE(error, 'Interrupted by process restart'),
              finished_at = ?
          WHERE id = ? AND status = 'running'
        `)
        .run(now, row.run_id);
      count += Number(res.changes);
    }
    return count;
  }

  // ---- Session Handoffs ----

  private parseQuickActions(raw: unknown): SessionQuickAction[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const validKinds = new Set<string>(SESSION_QUICK_ACTION_KINDS);
    const out: SessionQuickAction[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
      const label = typeof rec['label'] === 'string' ? rec['label'].trim() : '';
      const kind = typeof rec['kind'] === 'string' ? rec['kind'].trim() : '';
      if (!id || !label || !validKinds.has(kind)) continue;
      const prompt =
        typeof rec['prompt'] === 'string' && rec['prompt'].trim() ? rec['prompt'].trim() : undefined;
      if (kind === 'reply' && !prompt) continue;
      const description =
        typeof rec['description'] === 'string' && rec['description'].trim()
          ? rec['description'].trim()
          : undefined;
      const recommended = rec['recommended'] === true;
      const deliveryActionId =
        typeof rec['deliveryActionId'] === 'string' && rec['deliveryActionId'].trim()
          ? rec['deliveryActionId'].trim()
          : undefined;
      out.push({
        id,
        label,
        kind: kind as SessionQuickActionKind,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(recommended ? { recommended: true } : {}),
        ...(deliveryActionId !== undefined ? { deliveryActionId } : {}),
      });
    }
    return out;
  }

  private normalizeDispositionInput(disposition?: SessionHandoffDispositionInput): {
    readonly kind: SessionHandoffDispositionKind | null;
    readonly label: string | null;
    readonly detail: string | null;
    readonly disposedAt: string | null;
  } {
    const kind =
      disposition?.kind && isSessionHandoffDispositionKind(disposition.kind)
        ? disposition.kind
        : null;
    const rawLabel = disposition?.label?.replace(/\s+/gu, ' ').trim();
    const label = rawLabel
      ? rawLabel.length > 160
        ? `${rawLabel.slice(0, 159)}…`
        : rawLabel
      : null;
    const rawDetail = disposition?.detail?.trim();
    const detail = rawDetail
      ? rawDetail.length > 1000
        ? `${rawDetail.slice(0, 999)}…`
        : rawDetail
      : null;
    const disposedAt = disposition?.disposedAt?.trim() || null;
    return { kind, label, detail, disposedAt };
  }

  private mapSessionHandoffView(row: Record<string, unknown>): SessionHandoffView {
    const originSessionId = asOptString(row['origin_session_id']);
    const followUpHint = asOptString(row['follow_up_hint']);
    const digestedSessionId = asOptString(row['digested_session_id']);
    const digestedMessageId = asOptString(row['digested_message_id']);
    const rawDispositionKind = asOptString(row['disposition_kind']);
    const dispositionKind = isSessionHandoffDispositionKind(rawDispositionKind)
      ? rawDispositionKind
      : undefined;
    const dispositionLabel = asOptString(row['disposition_label']);
    const dispositionDetail = asOptString(row['disposition_detail']);
    const disposedAt = asOptString(row['disposed_at']);
    const quickActions = this.parseQuickActions(row['quick_actions_json']);
    const activePlanVersion =
      typeof row['active_plan_version'] === 'number' ? row['active_plan_version'] : undefined;
    const rawPlanStatus = asOptString(row['active_plan_status']);
    const activePlanStatus =
      rawPlanStatus === 'draft' || rawPlanStatus === 'approved' || rawPlanStatus === 'superseded'
        ? rawPlanStatus
        : undefined;
    const userTurnCount =
      typeof row['user_turn_count'] === 'number' ? row['user_turn_count'] : undefined;
    const assistantTurnCount =
      typeof row['assistant_turn_count'] === 'number' ? row['assistant_turn_count'] : undefined;
    return {
      id: asString(row['id']),
      domainId: asString(row['domain_id']),
      workSessionId: asString(row['work_session_id']),
      ...(originSessionId !== undefined ? { originSessionId } : {}),
      workSessionStatus: mapLegacyTaskStatusToWorkSessionStatus(row['work_session_status']),
      outcome: asString(row['outcome']) as SessionHandoffOutcome,
      headline: asString(row['headline']),
      summaryMarkdown: asString(row['summary_markdown']),
      artifacts: parseJson<string[]>(row['artifacts_json']) ?? [],
      ...(followUpHint !== undefined ? { followUpHint } : {}),
      quickActions,
      summarySource: asString(row['summary_source']) as SessionHandoffSummarySource,
      deliveryState: asString(row['delivery_state']) as SessionHandoffDeliveryState,
      ...(digestedSessionId !== undefined ? { digestedSessionId } : {}),
      ...(digestedMessageId !== undefined ? { digestedMessageId } : {}),
      ...(dispositionKind !== undefined ? { dispositionKind } : {}),
      ...(dispositionLabel !== undefined ? { dispositionLabel } : {}),
      ...(dispositionDetail !== undefined ? { dispositionDetail } : {}),
      ...(disposedAt !== undefined ? { disposedAt } : {}),
      durationMs: asNumber(row['duration_ms']),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
      sessionCode: asString(row['session_code']),
      sessionTitle: asString(row['session_title']),
      currentSessionStatus: mapLegacyTaskStatusToWorkSessionStatus(row['current_session_status']),
      ...(typeof row['session_policy_json'] === 'string' && row['session_policy_json'].trim()
        ? { sessionPolicy: normalizeStoredWorkSessionPolicy(parseJson(row['session_policy_json'])) }
        : {}),
      ...(activePlanVersion !== undefined ? { activePlanVersion } : {}),
      ...(activePlanStatus !== undefined ? { activePlanStatus } : {}),
      ...(userTurnCount !== undefined ? { userTurnCount } : {}),
      ...(assistantTurnCount !== undefined ? { assistantTurnCount } : {}),
    };
  }

  createSessionHandoff(input: {
    readonly domainId: string;
    readonly workSessionId: string;
    readonly originSessionId?: string;
    readonly workSessionStatus: WorkSessionStatus;
    readonly outcome: SessionHandoffOutcome;
    readonly headline: string;
    readonly summaryMarkdown: string;
    readonly artifacts?: readonly string[];
    readonly followUpHint?: string;
    readonly quickActions?: readonly SessionQuickAction[];
    readonly summarySource: SessionHandoffSummarySource;
    readonly deliveryState?: SessionHandoffDeliveryState;
    readonly durationMs?: number;
  }): SessionHandoffView {
    const id = newId('hof');
    const now = nowIso();
    const deliveryState: SessionHandoffDeliveryState = input.deliveryState ?? 'pending';
    this.db.exec('BEGIN;');
    try {
      if (deliveryState === 'pending') {
        this.db
          .prepare(
            "UPDATE session_handoffs SET delivery_state = 'superseded', disposition_kind = COALESCE(disposition_kind, 'superseded'), disposed_at = COALESCE(disposed_at, ?), updated_at = ? WHERE work_session_id = ? AND delivery_state = 'pending'",
          )
          .run(now, now, input.workSessionId);
      }
      this.db
        .prepare(`
          INSERT INTO session_handoffs (
            id, domain_id, work_session_id, origin_session_id, work_session_status, outcome,
            headline, summary_markdown, artifacts_json, follow_up_hint, quick_actions_json,
            summary_source, delivery_state, duration_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.domainId,
          input.workSessionId,
          input.originSessionId ?? null,
          input.workSessionStatus,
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
    return this.getSessionHandoffById(id)!;
  }

  getSessionHandoffById(id: string): SessionHandoffView | undefined {
    const row = this.db
      .prepare(`
        SELECT h.*, w.code AS session_code, w.title AS session_title, w.status AS current_session_status,
               w.policy_json AS session_policy_json, w.active_plan_version AS active_plan_version,
               p.status AS active_plan_status,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = w.transcript_session_id AND m.role = 'user') AS user_turn_count,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = w.transcript_session_id AND m.role = 'assistant' AND TRIM(m.content) != '') AS assistant_turn_count
        FROM session_handoffs h
        INNER JOIN work_sessions w ON w.id = h.work_session_id
        LEFT JOIN session_plans p ON p.work_session_id = w.id AND p.version = w.active_plan_version
        WHERE h.id = ?
      `)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSessionHandoffView(row) : undefined;
  }

  getLatestSessionHandoff(workSessionId: string): SessionHandoffView | undefined {
    const row = this.db
      .prepare(`
        SELECT h.*, w.code AS session_code, w.title AS session_title, w.status AS current_session_status,
               w.policy_json AS session_policy_json, w.active_plan_version AS active_plan_version,
               p.status AS active_plan_status,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = w.transcript_session_id AND m.role = 'user') AS user_turn_count,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = w.transcript_session_id AND m.role = 'assistant' AND TRIM(m.content) != '') AS assistant_turn_count
        FROM session_handoffs h
        INNER JOIN work_sessions w ON w.id = h.work_session_id
        LEFT JOIN session_plans p ON p.work_session_id = w.id AND p.version = w.active_plan_version
        WHERE h.work_session_id = ?
        ORDER BY h.created_at DESC, h.rowid DESC
        LIMIT 1
      `)
      .get(workSessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSessionHandoffView(row) : undefined;
  }

  listSessionHandoffs(filter?: {
    readonly domainId?: string;
    readonly workSessionId?: string;
    readonly deliveryState?: SessionHandoffDeliveryState;
    readonly limit?: number;
  }): SessionHandoffView[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.domainId) {
      clauses.push('h.domain_id = ?');
      params.push(filter.domainId);
    }
    if (filter?.workSessionId) {
      clauses.push('h.work_session_id = ?');
      params.push(filter.workSessionId);
    }
    if (filter?.deliveryState) {
      clauses.push('h.delivery_state = ?');
      params.push(filter.deliveryState);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ?? 50;
    const rows = this.db
      .prepare(`
        SELECT h.*, w.code AS session_code, w.title AS session_title, w.status AS current_session_status,
               w.policy_json AS session_policy_json, w.active_plan_version AS active_plan_version,
               p.status AS active_plan_status,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = w.transcript_session_id AND m.role = 'user') AS user_turn_count,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = w.transcript_session_id AND m.role = 'assistant' AND TRIM(m.content) != '') AS assistant_turn_count
        FROM session_handoffs h
        INNER JOIN work_sessions w ON w.id = h.work_session_id
        LEFT JOIN session_plans p ON p.work_session_id = w.id AND p.version = w.active_plan_version
        ${where}
        ORDER BY h.created_at DESC, h.rowid DESC
        LIMIT ?
      `)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionHandoffView(r));
  }

  countSessionHandoffs(workSessionId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM session_handoffs WHERE work_session_id = ?')
      .get(workSessionId) as { cnt?: number } | undefined;
    return asNumber(row?.cnt);
  }

  updateSessionHandoffState(
    ids: readonly string[],
    state: SessionHandoffDeliveryState,
    meta?: {
      readonly digestedSessionId?: string;
      readonly digestedMessageId?: string;
      readonly disposition?: SessionHandoffDispositionInput;
    },
  ): number {
    const uniqueIds = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const now = nowIso();
    const norm = this.normalizeDispositionInput(meta?.disposition);
    const effectiveDisposedAt = state !== 'pending' ? (norm.disposedAt ?? now) : norm.disposedAt;
    let updated = 0;
    const stmt = this.db.prepare(`
      UPDATE session_handoffs
      SET delivery_state = ?,
          digested_session_id = COALESCE(?, digested_session_id),
          digested_message_id = COALESCE(?, digested_message_id),
          disposition_kind = COALESCE(?, disposition_kind),
          disposition_label = COALESCE(?, disposition_label),
          disposition_detail = COALESCE(?, disposition_detail),
          disposed_at = COALESCE(?, disposed_at),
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
          norm.kind,
          norm.label,
          norm.detail,
          effectiveDisposedAt,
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

  /**
   * Atomically updates ONLY summary presentation fields on a still-pending handoff row.
   * Never mutates `work_session_status`, `outcome`, `delivery_state`, `artifacts_json`,
   * or authoritative `quick_actions_json`.
   */
  updateSessionHandoffSummaryEnrichment(
    id: string,
    patch: {
      readonly headline: string;
      readonly summaryMarkdown: string;
      readonly followUpHint?: string;
      readonly summarySource: SessionHandoffSummarySource;
    },
  ): SessionHandoffView | undefined {
    const now = nowIso();
    const res = this.db
      .prepare(`
        UPDATE session_handoffs
        SET headline = ?,
            summary_markdown = ?,
            follow_up_hint = COALESCE(?, follow_up_hint),
            summary_source = ?,
            updated_at = ?
        WHERE id = ? AND delivery_state = 'pending'
      `)
      .run(
        patch.headline,
        patch.summaryMarkdown,
        patch.followUpHint ?? null,
        patch.summarySource,
        now,
        id,
      );
    if (Number(res.changes) === 0) return undefined;
    return this.getSessionHandoffById(id);
  }

  markSessionHandoffsSummarized(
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
      UPDATE session_handoffs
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

  dismissPendingHandoffsForWorkSession(
    workSessionId: string,
    disposition?: SessionHandoffDispositionInput,
  ): number {
    const now = nowIso();
    const norm = this.normalizeDispositionInput(disposition);
    const effectiveDisposedAt = norm.disposedAt ?? now;
    const res = this.db
      .prepare(`
        UPDATE session_handoffs
        SET delivery_state = 'dismissed',
            disposition_kind = COALESCE(?, disposition_kind),
            disposition_label = COALESCE(?, disposition_label),
            disposition_detail = COALESCE(?, disposition_detail),
            disposed_at = COALESCE(?, disposed_at),
            updated_at = ?
        WHERE work_session_id = ? AND delivery_state = 'pending'
      `)
      .run(norm.kind, norm.label, norm.detail, effectiveDisposedAt, now, workSessionId);
    return Number(res.changes);
  }

  // ---- Session Wrapups ----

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
    items: readonly Partial<SessionWrapupFollowUp>[] | undefined,
    maxItems = 20,
  ): SessionWrapupFollowUp[] {
    if (!Array.isArray(items)) return [];
    const out: SessionWrapupFollowUp[] = [];
    const usedIds = new Set<string>();
    let seq = 1;
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const rawTitle = typeof raw.title === 'string' ? raw.title.replace(/\s+/gu, ' ').trim() : '';
      if (!rawTitle) continue;
      const title = rawTitle.length > 300 ? `${rawTitle.slice(0, 299)}…` : rawTitle;
      const rawCat =
        typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : 'followup';
      const category: WrapupFollowUpCategory = (
        WRAPUP_FOLLOWUP_CATEGORIES as readonly string[]
      ).includes(rawCat)
        ? (rawCat as WrapupFollowUpCategory)
        : 'followup';
      const rawStatus =
        typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'open';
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
        typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 32) : `F-${seq}`;
      while (usedIds.has(id)) {
        seq += 1;
        id = `F-${seq}`;
      }
      usedIds.add(id);
      seq += 1;
      const rec = raw as Record<string, unknown>;
      const rawLinked =
        typeof raw.linkedSessionCode === 'string'
          ? raw.linkedSessionCode
          : typeof rec['linkedTaskCode'] === 'string'
            ? rec['linkedTaskCode']
            : undefined;
      const linkedSessionCode =
        rawLinked && rawLinked.trim() ? rawLinked.trim().slice(0, 32) : undefined;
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
        ...(linkedSessionCode ? { linkedSessionCode } : {}),
        ...(note ? { note } : {}),
      });
      if (out.length >= maxItems) break;
    }
    return out;
  }

  private mapSessionWrapup(row: Record<string, unknown>): SessionWrapupRecord {
    const sessionCode = asOptString(row['session_code']);
    const sessionTitle = asOptString(row['session_title']);
    return {
      id: asString(row['id']),
      workSessionId: asString(row['work_session_id']),
      ...(sessionCode ? { sessionCode } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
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
        parseJson<Partial<SessionWrapupFollowUp>[]>(row['follow_ups_json']),
      ),
      externalSyncNotes: this.normalizeWrapupStrings(
        parseJson<unknown[]>(row['external_sync_notes_json']),
      ),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  private mergeWrapupFollowUps(
    existing: readonly SessionWrapupFollowUp[],
    incoming: readonly Partial<SessionWrapupFollowUp>[],
    maxItems = 20,
  ): SessionWrapupFollowUp[] {
    const merged: SessionWrapupFollowUp[] = [...existing];
    const usedIds = new Set(merged.map((f) => f.id));
    let seq = merged.length + 1;

    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object') continue;
      const explicitId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 32) : undefined;
      const existingIdx = explicitId
        ? merged.findIndex((f) => f.id.toLowerCase() === explicitId.toLowerCase())
        : -1;
      const prev = existingIdx >= 0 ? merged[existingIdx] : undefined;

      const rawTitle =
        typeof raw.title === 'string' && raw.title.trim()
          ? raw.title.replace(/\s+/gu, ' ').trim()
          : prev?.title ?? '';
      if (!rawTitle) continue;
      const title = rawTitle.length > 300 ? `${rawTitle.slice(0, 299)}…` : rawTitle;
      const rawCat = typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : '';
      const category: WrapupFollowUpCategory = (
        WRAPUP_FOLLOWUP_CATEGORIES as readonly string[]
      ).includes(rawCat)
        ? (rawCat as WrapupFollowUpCategory)
        : prev?.category ?? 'followup';
      const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
      const status: WrapupFollowUpStatus = (
        WRAPUP_FOLLOWUP_STATUSES as readonly string[]
      ).includes(rawStatus)
        ? (rawStatus as WrapupFollowUpStatus)
        : prev?.status ?? 'open';
      const rawPrio = typeof raw.priority === 'string' ? raw.priority.trim().toLowerCase() : '';
      const priority: WrapupFollowUpPriority | undefined = (
        WRAPUP_FOLLOWUP_PRIORITIES as readonly string[]
      ).includes(rawPrio)
        ? (rawPrio as WrapupFollowUpPriority)
        : prev?.priority;
      const linkedSessionCode =
        typeof raw.linkedSessionCode === 'string'
          ? raw.linkedSessionCode.trim().slice(0, 32) || undefined
          : prev?.linkedSessionCode;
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
          ...(linkedSessionCode ? { linkedSessionCode } : {}),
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
        ...(linkedSessionCode ? { linkedSessionCode } : {}),
        ...(note ? { note } : {}),
      });
    }
    return merged.slice(0, maxItems);
  }

  upsertSessionWrapup(input: UpsertSessionWrapupInput): SessionWrapupRecord {
    const existing = this.getSessionWrapup(input.workSessionId);
    const now = nowIso();
    const deliverySummaryRaw =
      input.deliverySummary !== undefined
        ? input.deliverySummary.replace(/\s+/gu, ' ').trim()
        : (existing?.deliverySummary ?? '');
    const deliverySummary =
      deliverySummaryRaw.length > 1000
        ? `${deliverySummaryRaw.slice(0, 999)}…`
        : deliverySummaryRaw;
    const knowledgeAdded =
      input.knowledgeAdded !== undefined
        ? this.normalizeWrapupStrings(input.knowledgeAdded)
        : (existing?.knowledgeAdded ?? []);
    const knowledgeCorrected =
      input.knowledgeCorrected !== undefined
        ? this.normalizeWrapupStrings(input.knowledgeCorrected)
        : (existing?.knowledgeCorrected ?? []);
    const lessonsLearned =
      input.lessonsLearned !== undefined
        ? this.normalizeWrapupStrings(input.lessonsLearned)
        : (existing?.lessonsLearned ?? []);
    const followUps =
      input.followUps !== undefined
        ? input.replaceFollowUps
          ? this.normalizeWrapupFollowUps(input.followUps)
          : this.mergeWrapupFollowUps(existing?.followUps ?? [], input.followUps)
        : (existing?.followUps ?? []);
    const externalSyncNotes =
      input.externalSyncNotes !== undefined
        ? this.normalizeWrapupStrings(input.externalSyncNotes)
        : (existing?.externalSyncNotes ?? []);

    if (existing) {
      this.db
        .prepare(`
          UPDATE session_wrapups
          SET delivery_summary = ?,
              knowledge_added_json = ?,
              knowledge_corrected_json = ?,
              lessons_learned_json = ?,
              follow_ups_json = ?,
              external_sync_notes_json = ?,
              updated_at = ?
          WHERE work_session_id = ?
        `)
        .run(
          deliverySummary,
          JSON.stringify(knowledgeAdded),
          JSON.stringify(knowledgeCorrected),
          JSON.stringify(lessonsLearned),
          JSON.stringify(followUps),
          JSON.stringify(externalSyncNotes),
          now,
          input.workSessionId,
        );
    } else {
      const id = newId('wrp');
      this.db
        .prepare(`
          INSERT INTO session_wrapups (
            id, work_session_id, domain_id, delivery_summary,
            knowledge_added_json, knowledge_corrected_json, lessons_learned_json,
            follow_ups_json, external_sync_notes_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.workSessionId,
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
    return this.getSessionWrapup(input.workSessionId)!;
  }

  getSessionWrapup(workSessionId: string): SessionWrapupRecord | undefined {
    const row = this.db
      .prepare(`
        SELECT w.*, ws.code AS session_code, ws.title AS session_title
        FROM session_wrapups w
        INNER JOIN work_sessions ws ON ws.id = w.work_session_id
        WHERE w.work_session_id = ?
      `)
      .get(workSessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSessionWrapup(row) : undefined;
  }

  deleteSessionWrapup(workSessionId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM session_wrapups WHERE work_session_id = ?')
      .run(workSessionId);
    return Number(res.changes) > 0;
  }

  listDomainSessionWrapups(
    domainId: string,
    options?: { readonly limit?: number; readonly onlyWithOpenFollowUps?: boolean },
  ): SessionWrapupRecord[] {
    const limit = Math.min(Math.max(options?.limit ?? 10, 1), 200);
    const rows = this.db
      .prepare(`
        SELECT w.*, ws.code AS session_code, ws.title AS session_title
        FROM session_wrapups w
        INNER JOIN work_sessions ws ON ws.id = w.work_session_id
        WHERE w.domain_id = ?
        ORDER BY w.updated_at DESC, w.rowid DESC
        LIMIT ?
      `)
      .all(domainId, options?.onlyWithOpenFollowUps ? Math.max(limit * 3, 30) : limit) as Array<
      Record<string, unknown>
    >;
    const mapped = rows.map((r) => this.mapSessionWrapup(r));
    if (!options?.onlyWithOpenFollowUps) return mapped;
    return mapped.filter((w) => w.followUps.some((f) => f.status === 'open')).slice(0, limit);
  }

  resolveSessionWrapupFollowUps(
    workSessionId: string,
    followUpIds: readonly string[],
    options?: {
      readonly status?: WrapupFollowUpStatus;
      readonly linkedSessionCode?: string;
      readonly note?: string;
    },
  ): SessionWrapupRecord | undefined {
    const existing = this.getSessionWrapup(workSessionId);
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
        ...(options?.linkedSessionCode ? { linkedSessionCode: options.linkedSessionCode } : {}),
        ...(options?.note
          ? { note: f.note ? `${f.note} · ${options.note}` : options.note }
          : {}),
      };
    });
    if (!changed) return existing;
    return this.upsertSessionWrapup({
      workSessionId: existing.workSessionId,
      domainId: existing.domainId,
      followUps: updatedFollowUps,
    });
  }

  // ---- Decision Audit Logs (v13) ----

  private mapDecisionLog(row: Record<string, unknown>): DecisionLogRecord {
    const decision = parseJson<Record<string, unknown>>(row['decision_json']) ?? {};
    const signals = parseJson<string[]>(row['signals_json']) ?? [];
    const domainId = asOptString(row['domain_id']);
    const workSessionId = asOptString(row['work_session_id']);
    const sessionId = asOptString(row['session_id']);
    const bindingLabel = asOptString(row['binding_label']);
    const model = asOptString(row['model']);
    const fallbackReason = asOptString(row['fallback_reason']);
    const feedback = asOptString(row['feedback']) as DecisionFeedback | undefined;
    const feedbackNote = asOptString(row['feedback_note']);
    return {
      id: asString(row['id']),
      ...(domainId ? { domainId } : {}),
      ...(workSessionId ? { workSessionId } : {}),
      ...(sessionId ? { sessionId } : {}),
      scenario: asString(row['scenario']) as DecisionScenario,
      source: asString(row['source']) as DecisionSource,
      ...(bindingLabel ? { bindingLabel } : {}),
      ...(model ? { model } : {}),
      confidence: asString(row['confidence']) as DecisionConfidence,
      decision,
      rationale: asString(row['rationale']),
      signals: Array.isArray(signals) ? signals.filter((s): s is string => typeof s === 'string') : [],
      latencyMs: asNumber(row['latency_ms']),
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(feedback ? { feedback } : {}),
      ...(feedbackNote ? { feedbackNote } : {}),
      createdAt: asString(row['created_at']),
    };
  }

  createDecisionLog(input: CreateDecisionLogInput): DecisionLogRecord {
    const id = newId('dec');
    const now = nowIso();
    const latencyMs = Math.max(0, Math.round(input.latencyMs));
    const signals = Array.isArray(input.signals)
      ? input.signals.filter((s): s is string => typeof s === 'string')
      : [];
    const decisionJson = JSON.stringify(input.decision);
    const signalsJson = JSON.stringify(signals);
    this.prepareCached(`
        INSERT INTO decision_logs (
          id, domain_id, work_session_id, session_id, scenario, source,
          binding_label, model, confidence, decision_json, rationale,
          signals_json, latency_ms, fallback_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
      id,
      input.domainId ?? null,
      input.workSessionId ?? null,
      input.sessionId ?? null,
      input.scenario,
      input.source,
      input.bindingLabel ?? null,
      input.model ?? null,
      input.confidence,
      decisionJson,
      input.rationale,
      signalsJson,
      latencyMs,
      input.fallbackReason ?? null,
      now,
    );
    const domainId = asOptString(input.domainId);
    const workSessionId = asOptString(input.workSessionId);
    const sessionId = asOptString(input.sessionId);
    const bindingLabel = asOptString(input.bindingLabel);
    const model = asOptString(input.model);
    const fallbackReason = asOptString(input.fallbackReason);
    return {
      id,
      ...(domainId ? { domainId } : {}),
      ...(workSessionId ? { workSessionId } : {}),
      ...(sessionId ? { sessionId } : {}),
      scenario: input.scenario,
      source: input.source,
      ...(bindingLabel ? { bindingLabel } : {}),
      ...(model ? { model } : {}),
      confidence: input.confidence,
      decision: parseJson<Record<string, unknown>>(decisionJson) ?? {},
      rationale: input.rationale,
      signals,
      latencyMs,
      ...(fallbackReason ? { fallbackReason } : {}),
      createdAt: now,
    };
  }

  getDecisionLog(id: string): DecisionLogRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM decision_logs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapDecisionLog(row) : undefined;
  }

  updateDecisionFeedback(
    id: string,
    feedback: DecisionFeedback,
    note?: string,
  ): DecisionLogRecord | undefined {
    const res = this.db
      .prepare('UPDATE decision_logs SET feedback = ?, feedback_note = ? WHERE id = ?')
      .run(feedback, note ?? null, id);
    if (Number(res.changes) === 0) return undefined;
    return this.getDecisionLog(id);
  }

  listDecisionLogs(options?: {
    readonly domainId?: string;
    readonly scenario?: DecisionScenario;
    readonly source?: DecisionSource;
    readonly limit?: number;
  }): DecisionLogRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.domainId) {
      clauses.push('domain_id = ?');
      params.push(options.domainId);
    }
    if (options?.scenario) {
      clauses.push('scenario = ?');
      params.push(options.scenario);
    }
    if (options?.source) {
      clauses.push('source = ?');
      params.push(options.source);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(options?.limit ?? 30, 1), 200);
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM decision_logs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDecisionLog(r));
  }

  getDecisionStats(options?: {
    readonly domainId?: string;
    readonly scenario?: DecisionScenario;
  }): DecisionStatsSummary {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options?.domainId) {
      clauses.push('domain_id = ?');
      params.push(options.domainId);
    }
    if (options?.scenario) {
      clauses.push('scenario = ?');
      params.push(options.scenario);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT scenario, source, confidence, latency_ms, feedback FROM decision_logs ${where}`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    const emptySources = (): Record<DecisionSource, number> => ({
      fast_path: 0,
      decision_llm: 0,
      inherited_agent: 0,
      fallback: 0,
    });
    const emptyConfs = (): Record<DecisionConfidence, number> => ({
      low: 0,
      medium: 0,
      high: 0,
    });

    const totalBySource = emptySources();
    let totalLatency = 0;
    let feedbackTotal = 0;
    let feedbackPositive = 0;

    const perScenario = new Map<
      DecisionScenario,
      {
        total: number;
        bySource: Record<DecisionSource, number>;
        byConfidence: Record<DecisionConfidence, number>;
        latencySum: number;
        confirmedCount: number;
        overriddenCount: number;
        falsePositiveCount: number;
        falseNegativeCount: number;
      }
    >();

    for (const row of rows) {
      const scenario = asString(row['scenario']) as DecisionScenario;
      if (!(DECISION_SCENARIOS as readonly string[]).includes(scenario)) continue;
      const source = asString(row['source']) as DecisionSource;
      const confidence = asString(row['confidence']) as DecisionConfidence;
      const latency = asNumber(row['latency_ms']);
      const feedback = asOptString(row['feedback']) as DecisionFeedback | undefined;

      let bucket = perScenario.get(scenario);
      if (!bucket) {
        bucket = {
          total: 0,
          bySource: emptySources(),
          byConfidence: emptyConfs(),
          latencySum: 0,
          confirmedCount: 0,
          overriddenCount: 0,
          falsePositiveCount: 0,
          falseNegativeCount: 0,
        };
        perScenario.set(scenario, bucket);
      }

      bucket.total += 1;
      bucket.latencySum += latency;
      totalLatency += latency;
      if ((DECISION_SOURCES as readonly string[]).includes(source)) {
        bucket.bySource[source] += 1;
        totalBySource[source] += 1;
      }
      if ((DECISION_CONFIDENCES as readonly string[]).includes(confidence)) {
        bucket.byConfidence[confidence] += 1;
      }
      if (feedback) {
        feedbackTotal += 1;
        if (feedback === 'confirmed') {
          bucket.confirmedCount += 1;
          feedbackPositive += 1;
        } else if (feedback === 'overridden') {
          bucket.overriddenCount += 1;
        } else if (feedback === 'false_positive') {
          bucket.falsePositiveCount += 1;
        } else if (feedback === 'false_negative') {
          bucket.falseNegativeCount += 1;
        }
      }
    }

    const byScenario: DecisionScenarioStats[] = [];
    for (const scenario of DECISION_SCENARIOS) {
      const b = perScenario.get(scenario);
      if (!b) continue;
      byScenario.push({
        scenario,
        total: b.total,
        bySource: b.bySource,
        byConfidence: b.byConfidence,
        avgLatencyMs: b.total > 0 ? Math.round(b.latencySum / b.total) : 0,
        confirmedCount: b.confirmedCount,
        overriddenCount: b.overriddenCount,
        falsePositiveCount: b.falsePositiveCount,
        falseNegativeCount: b.falseNegativeCount,
      });
    }

    const total = rows.length;
    return {
      total,
      bySource: totalBySource,
      byScenario,
      avgLatencyMs: total > 0 ? Math.round(totalLatency / total) : 0,
      fallbackRate: total > 0 ? Number((totalBySource.fallback / total).toFixed(4)) : 0,
      feedbackTotal,
      feedbackAccuracyRate:
        feedbackTotal > 0 ? Number((feedbackPositive / feedbackTotal).toFixed(4)) : null,
    };
  }

  // ---- Sync client metadata (migration v21) ----

  private mapSyncEntityVersion(row: Record<string, unknown>): SyncEntityVersionRecord {
    const domainSlug = asOptString(row['domain_slug']);
    const lastSyncedHash = asOptString(row['last_synced_hash']);
    return {
      entityType: asString(row['entity_type']) as SyncEntityType,
      entityId: asString(row['entity_id']),
      ...(domainSlug !== undefined ? { domainSlug } : {}),
      version: asNumber(row['version']),
      ...(lastSyncedHash !== undefined ? { lastSyncedHash } : {}),
      lastSyncedAt: asString(row['last_synced_at']),
    };
  }

  getSyncEntityVersion(
    entityType: SyncEntityType,
    entityId: string,
  ): SyncEntityVersionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT entity_type, entity_id, domain_slug, version, last_synced_hash, last_synced_at
         FROM sync_entity_versions
         WHERE entity_type = ? AND entity_id = ?`,
      )
      .get(entityType, entityId) as Record<string, unknown> | undefined;
    return row ? this.mapSyncEntityVersion(row) : undefined;
  }

  listSyncEntityVersions(entityType?: SyncEntityType): SyncEntityVersionRecord[] {
    const rows = (
      entityType
        ? this.db
            .prepare(
              `SELECT entity_type, entity_id, domain_slug, version, last_synced_hash, last_synced_at
               FROM sync_entity_versions
               WHERE entity_type = ?
               ORDER BY entity_type ASC, entity_id ASC`,
            )
            .all(entityType)
        : this.db
            .prepare(
              `SELECT entity_type, entity_id, domain_slug, version, last_synced_hash, last_synced_at
               FROM sync_entity_versions
               ORDER BY entity_type ASC, entity_id ASC`,
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSyncEntityVersion(r));
  }

  upsertSyncEntityVersion(input: {
    readonly entityType: SyncEntityType;
    readonly entityId: string;
    readonly domainSlug?: string;
    readonly version: number;
    readonly lastSyncedHash?: string;
    readonly lastSyncedAt?: string;
  }): SyncEntityVersionRecord {
    const lastSyncedAt = input.lastSyncedAt ?? nowIso();
    this.db
      .prepare(
        `INSERT INTO sync_entity_versions (
           entity_type, entity_id, domain_slug, version, last_synced_hash, last_synced_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(entity_type, entity_id) DO UPDATE SET
           domain_slug = excluded.domain_slug,
           version = excluded.version,
           last_synced_hash = excluded.last_synced_hash,
           last_synced_at = excluded.last_synced_at`,
      )
      .run(
        input.entityType,
        input.entityId,
        input.domainSlug ?? null,
        input.version,
        input.lastSyncedHash ?? null,
        lastSyncedAt,
      );
    return this.getSyncEntityVersion(input.entityType, input.entityId)!;
  }

  deleteSyncEntityVersion(entityType: SyncEntityType, entityId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM sync_entity_versions WHERE entity_type = ? AND entity_id = ?')
      .run(entityType, entityId);
    return Number(res.changes) > 0;
  }

  private mapSyncConflict(row: Record<string, unknown>): SyncConflictRecord {
    const domainSlug = asOptString(row['domain_slug']);
    const localPayload = parseJsonSafe<SyncEntityPayload>(row['local_payload_json']) ?? null;
    const remotePayload = parseJsonSafe<SyncEntityPayload>(row['remote_payload_json']) ?? null;
    const resolvedAt = asOptString(row['resolved_at']);
    const resolutionRaw = asOptString(row['resolution']);
    const resolution =
      resolutionRaw === 'local' || resolutionRaw === 'remote'
        ? (resolutionRaw as SyncConflictResolution)
        : undefined;
    return {
      id: asString(row['id']),
      entityType: asString(row['entity_type']) as SyncEntityType,
      entityId: asString(row['entity_id']),
      ...(domainSlug !== undefined ? { domainSlug } : {}),
      baseVersion: asNumber(row['base_version']),
      remoteVersion: asNumber(row['remote_version']),
      remoteOp: asString(row['remote_op']) as SyncOp,
      localPayload,
      remotePayload,
      reason: asString(row['reason']) as SyncConflictReason,
      createdAt: asString(row['created_at']),
      ...(resolvedAt !== undefined ? { resolvedAt } : {}),
      ...(resolution !== undefined ? { resolution } : {}),
    };
  }

  getSyncConflict(id: string): SyncConflictRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM sync_conflicts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSyncConflict(row) : undefined;
  }

  getUnresolvedSyncConflictForEntity(
    entityType: SyncEntityType,
    entityId: string,
  ): SyncConflictRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM sync_conflicts
         WHERE entity_type = ? AND entity_id = ? AND resolved_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(entityType, entityId) as Record<string, unknown> | undefined;
    return row ? this.mapSyncConflict(row) : undefined;
  }

  createSyncConflict(input: {
    readonly entityType: SyncEntityType;
    readonly entityId: string;
    readonly domainSlug?: string;
    readonly baseVersion: number;
    readonly remoteVersion: number;
    readonly remoteOp: SyncOp;
    readonly localPayload?: SyncEntityPayload | null;
    readonly remotePayload?: SyncEntityPayload | null;
    readonly reason: SyncConflictReason;
  }): SyncConflictRecord {
    const existing = this.getUnresolvedSyncConflictForEntity(input.entityType, input.entityId);
    const now = nowIso();
    const localJson =
      input.localPayload !== undefined && input.localPayload !== null
        ? JSON.stringify(input.localPayload)
        : null;
    const remoteJson =
      input.remotePayload !== undefined && input.remotePayload !== null
        ? JSON.stringify(input.remotePayload)
        : null;

    if (existing) {
      this.db
        .prepare(
          `UPDATE sync_conflicts
           SET domain_slug = ?, base_version = ?, remote_version = ?, remote_op = ?,
               local_payload_json = ?, remote_payload_json = ?, reason = ?, created_at = ?
           WHERE id = ?`,
        )
        .run(
          input.domainSlug ?? null,
          input.baseVersion,
          input.remoteVersion,
          input.remoteOp,
          localJson,
          remoteJson,
          input.reason,
          now,
          existing.id,
        );
      return this.getSyncConflict(existing.id)!;
    }

    const id = newId('scnf');
    this.db
      .prepare(
        `INSERT INTO sync_conflicts (
           id, entity_type, entity_id, domain_slug, base_version, remote_version, remote_op,
           local_payload_json, remote_payload_json, reason, created_at, resolved_at, resolution
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        id,
        input.entityType,
        input.entityId,
        input.domainSlug ?? null,
        input.baseVersion,
        input.remoteVersion,
        input.remoteOp,
        localJson,
        remoteJson,
        input.reason,
        now,
      );
    return this.getSyncConflict(id)!;
  }

  listSyncConflicts(options: { readonly includeResolved?: boolean } = {}): SyncConflictRecord[] {
    const rows = (
      options.includeResolved
        ? this.db
            .prepare('SELECT * FROM sync_conflicts ORDER BY created_at DESC')
            .all()
        : this.db
            .prepare(
              'SELECT * FROM sync_conflicts WHERE resolved_at IS NULL ORDER BY created_at DESC',
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSyncConflict(r));
  }

  markSyncConflictResolved(
    id: string,
    resolution: SyncConflictResolution,
  ): SyncConflictRecord | undefined {
    const now = nowIso();
    const res = this.db
      .prepare('UPDATE sync_conflicts SET resolved_at = ?, resolution = ? WHERE id = ?')
      .run(now, resolution, id);
    if (Number(res.changes) === 0) return undefined;
    return this.getSyncConflict(id);
  }

  deleteSyncConflict(id: string): boolean {
    const res = this.db.prepare('DELETE FROM sync_conflicts WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- P2 (v22): Task Acceptance Results & Review Findings ----

  private mapTaskAcceptanceResult(row: Record<string, unknown>): TaskAcceptanceResultRecord {
    const runRef = asOptString(row['run_ref']);
    const workspaceSnapshot = asOptString(row['workspace_snapshot']);
    const rawVerdict = asOptString(row['verdict']);
    const verdict =
      rawVerdict === 'PASS' || rawVerdict === 'FAIL' || rawVerdict === 'WARN'
        ? rawVerdict
        : undefined;
    const errorKind = asOptString(row['error_kind']);
    const details = parseJson<Record<string, unknown>>(row['details_json']) ?? {};
    return {
      taskId: asString(row['task_id']),
      attempt: asNumber(row['attempt']),
      resultKind: asString(row['result_kind']) as TaskAcceptanceResultKind,
      checkId: asString(row['check_id']),
      workSessionId: asString(row['work_session_id']),
      ...(runRef !== undefined ? { runRef } : {}),
      specVersion: asNumber(row['spec_version']) || 1,
      ...(workspaceSnapshot !== undefined ? { workspaceSnapshot } : {}),
      status: asString(row['status']),
      ...(verdict !== undefined ? { verdict } : {}),
      ...(errorKind !== undefined ? { errorKind } : {}),
      details,
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  private mapReviewFinding(row: Record<string, unknown>): ReviewFindingRecord {
    const remediationTaskId = asOptString(row['remediation_task_id']);
    const reviewTaskId = asOptString(row['review_task_id']);
    const evidenceRef = asOptString(row['evidence_ref']);
    return {
      workSessionId: asString(row['work_session_id']),
      findingId: asString(row['finding_id']),
      sourceTaskId: asString(row['source_task_id']),
      sourceAttempt: asNumber(row['source_attempt']) || 1,
      localId: asString(row['local_id']),
      severity: asString(row['severity']) as ReviewFindingSeverity,
      status: asString(row['status']) as ReviewFindingStatus,
      summary: asString(row['summary']),
      targetKeys: parseJson<string[]>(row['target_keys_json']) ?? [],
      caseIds: parseJson<string[]>(row['case_ids_json']) ?? [],
      ...(remediationTaskId !== undefined ? { remediationTaskId } : {}),
      ...(reviewTaskId !== undefined ? { reviewTaskId } : {}),
      ...(evidenceRef !== undefined ? { evidenceRef } : {}),
      rowVersion: asNumber(row['row_version']) || 1,
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    };
  }

  /**
   * Idempotently inserts a task acceptance result row for `(taskId, attempt, resultKind, checkId)`.
   * Identical duplicate writes succeed idempotently (`idempotentHit: true`); conflicting writes
   * for the same primary key throw `ACCEPTANCE_RESULT_CONFLICT`.
   */
  upsertTaskAcceptanceResult(input: {
    readonly taskId: string;
    readonly attempt: number;
    readonly resultKind: TaskAcceptanceResultKind;
    readonly checkId?: string;
    readonly workSessionId: string;
    readonly runRef?: string;
    readonly specVersion?: number;
    readonly workspaceSnapshot?: string;
    readonly status: string;
    readonly verdict?: 'PASS' | 'FAIL' | 'WARN';
    readonly errorKind?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  }): { readonly record: TaskAcceptanceResultRecord; readonly idempotentHit: boolean } {
    const checkId = (input.checkId ?? '').trim();
    const specVersion = input.specVersion ?? 1;
    const detailsJson = JSON.stringify(input.details ?? {});
    const existingRow = this.db
      .prepare(
        `SELECT * FROM task_acceptance_results
         WHERE task_id = ? AND attempt = ? AND result_kind = ? AND check_id = ?`,
      )
      .get(input.taskId, input.attempt, input.resultKind, checkId) as
      | Record<string, unknown>
      | undefined;

    if (existingRow) {
      const existing = this.mapTaskAcceptanceResult(existingRow);
      const isIdentical =
        existing.workSessionId === input.workSessionId &&
        existing.status === input.status &&
        (existing.verdict ?? undefined) === (input.verdict ?? undefined) &&
        (existing.errorKind ?? undefined) === (input.errorKind ?? undefined) &&
        (existing.workspaceSnapshot ?? undefined) === (input.workspaceSnapshot ?? undefined) &&
        existing.specVersion === specVersion;
      if (isIdentical) {
        return { record: existing, idempotentHit: true };
      }
      throw new Error(
        `ACCEPTANCE_RESULT_CONFLICT: Conflicting result for (${input.taskId}, attempt=${input.attempt}, kind=${input.resultKind}, check=${checkId}): existing status='${existing.status}' verdict='${existing.verdict ?? ''}' vs incoming status='${input.status}' verdict='${input.verdict ?? ''}'.`,
      );
    }

    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO task_acceptance_results (
           task_id, attempt, result_kind, check_id, work_session_id,
           run_ref, spec_version, workspace_snapshot, status, verdict,
           error_kind, details_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.attempt,
        input.resultKind,
        checkId,
        input.workSessionId,
        input.runRef ?? null,
        specVersion,
        input.workspaceSnapshot ?? null,
        input.status,
        input.verdict ?? null,
        input.errorKind ?? null,
        detailsJson,
        now,
        now,
      );

    const created = this.db
      .prepare(
        `SELECT * FROM task_acceptance_results
         WHERE task_id = ? AND attempt = ? AND result_kind = ? AND check_id = ?`,
      )
      .get(input.taskId, input.attempt, input.resultKind, checkId) as Record<string, unknown>;
    return { record: this.mapTaskAcceptanceResult(created), idempotentHit: false };
  }

  listTaskAcceptanceResults(filter: {
    readonly workSessionId?: string;
    readonly taskId?: string;
    readonly attempt?: number;
    readonly resultKind?: TaskAcceptanceResultKind;
  }): TaskAcceptanceResultRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.workSessionId !== undefined) {
      clauses.push('work_session_id = ?');
      params.push(filter.workSessionId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.attempt !== undefined) {
      clauses.push('attempt = ?');
      params.push(filter.attempt);
    }
    if (filter.resultKind !== undefined) {
      clauses.push('result_kind = ?');
      params.push(filter.resultKind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM task_acceptance_results ${where} ORDER BY attempt DESC, updated_at DESC, rowid DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskAcceptanceResult(r));
  }

  getLatestTaskAcceptanceResult(
    taskId: string,
    resultKind?: TaskAcceptanceResultKind,
  ): TaskAcceptanceResultRecord | undefined {
    const row = resultKind
      ? (this.db
          .prepare(
            `SELECT * FROM task_acceptance_results
             WHERE task_id = ? AND result_kind = ?
             ORDER BY attempt DESC, updated_at DESC, rowid DESC LIMIT 1`,
          )
          .get(taskId, resultKind) as Record<string, unknown> | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM task_acceptance_results
             WHERE task_id = ?
             ORDER BY attempt DESC, updated_at DESC, rowid DESC LIMIT 1`,
          )
          .get(taskId) as Record<string, unknown> | undefined);
    return row ? this.mapTaskAcceptanceResult(row) : undefined;
  }

  upsertReviewFinding(input: {
    readonly workSessionId: string;
    readonly findingId: string;
    readonly sourceTaskId: string;
    readonly sourceAttempt: number;
    readonly localId: string;
    readonly severity: ReviewFindingSeverity;
    readonly status?: ReviewFindingStatus;
    readonly summary: string;
    readonly targetKeys?: readonly string[];
    readonly caseIds?: readonly string[];
    readonly remediationTaskId?: string;
    readonly reviewTaskId?: string;
    readonly evidenceRef?: string;
  }): { readonly record: ReviewFindingRecord; readonly idempotentHit: boolean } {
    const status = input.status ?? 'open';
    const existingRow = this.db
      .prepare('SELECT * FROM review_findings WHERE work_session_id = ? AND finding_id = ?')
      .get(input.workSessionId, input.findingId) as Record<string, unknown> | undefined;

    if (existingRow) {
      const existing = this.mapReviewFinding(existingRow);
      const isIdentical =
        existing.sourceTaskId === input.sourceTaskId &&
        existing.sourceAttempt === input.sourceAttempt &&
        existing.severity === input.severity &&
        existing.status === status &&
        existing.summary === input.summary;
      if (isIdentical) {
        return { record: existing, idempotentHit: true };
      }
      throw new Error(
        `REVIEW_FINDING_CONFLICT: Conflicting finding write for (${input.workSessionId}, ${input.findingId}); use updateReviewFindingCas with expectedRowVersion.`,
      );
    }

    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO review_findings (
           work_session_id, finding_id, source_task_id, source_attempt, local_id,
           severity, status, summary, target_keys_json, case_ids_json,
           remediation_task_id, review_task_id, evidence_ref, row_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        input.workSessionId,
        input.findingId,
        input.sourceTaskId,
        input.sourceAttempt,
        input.localId,
        input.severity,
        status,
        input.summary,
        JSON.stringify(input.targetKeys ?? []),
        JSON.stringify(input.caseIds ?? []),
        input.remediationTaskId ?? null,
        input.reviewTaskId ?? null,
        input.evidenceRef ?? null,
        now,
        now,
      );

    const created = this.db
      .prepare('SELECT * FROM review_findings WHERE work_session_id = ? AND finding_id = ?')
      .get(input.workSessionId, input.findingId) as Record<string, unknown>;
    return { record: this.mapReviewFinding(created), idempotentHit: false };
  }

  /**
   * Optimistically updates a `review_findings` row using `expectedRowVersion` CAS.
   * Rejects stale/concurrent writes with `REVIEW_FINDING_VERSION_CONFLICT`.
   */
  updateReviewFindingCas(input: {
    readonly workSessionId: string;
    readonly findingId: string;
    readonly expectedRowVersion: number;
    readonly status: ReviewFindingStatus;
    readonly remediationTaskId?: string | null;
    readonly reviewTaskId?: string | null;
    readonly evidenceRef?: string | null;
  }): ReviewFindingRecord {
    const existingRow = this.db
      .prepare('SELECT * FROM review_findings WHERE work_session_id = ? AND finding_id = ?')
      .get(input.workSessionId, input.findingId) as Record<string, unknown> | undefined;
    if (!existingRow) {
      throw new Error(
        `REVIEW_FINDING_NOT_FOUND: Finding '${input.findingId}' not found in session '${input.workSessionId}'.`,
      );
    }
    const existing = this.mapReviewFinding(existingRow);
    const now = nowIso();
    const nextRemediation =
      input.remediationTaskId === null
        ? null
        : input.remediationTaskId !== undefined
          ? input.remediationTaskId
          : (existing.remediationTaskId ?? null);
    const nextReview =
      input.reviewTaskId === null
        ? null
        : input.reviewTaskId !== undefined
          ? input.reviewTaskId
          : (existing.reviewTaskId ?? null);
    const nextEvidence =
      input.evidenceRef === null
        ? null
        : input.evidenceRef !== undefined
          ? input.evidenceRef
          : (existing.evidenceRef ?? null);

    const res = this.db
      .prepare(
        `UPDATE review_findings
         SET status = ?, remediation_task_id = ?, review_task_id = ?, evidence_ref = ?,
             row_version = row_version + 1, updated_at = ?
         WHERE work_session_id = ? AND finding_id = ? AND row_version = ?`,
      )
      .run(
        input.status,
        nextRemediation,
        nextReview,
        nextEvidence,
        now,
        input.workSessionId,
        input.findingId,
        input.expectedRowVersion,
      );

    if (Number(res.changes) !== 1) {
      throw new Error(
        `REVIEW_FINDING_VERSION_CONFLICT: Finding '${input.findingId}' row_version mismatch (expected=${input.expectedRowVersion}, current=${existing.rowVersion}).`,
      );
    }

    const updated = this.db
      .prepare('SELECT * FROM review_findings WHERE work_session_id = ? AND finding_id = ?')
      .get(input.workSessionId, input.findingId) as Record<string, unknown>;
    return this.mapReviewFinding(updated);
  }

  listReviewFindings(
    workSessionId: string,
    filter?: {
      readonly sourceTaskId?: string;
      readonly status?: ReviewFindingStatus;
    },
  ): ReviewFindingRecord[] {
    const clauses = ['work_session_id = ?'];
    const params: Array<string> = [workSessionId];
    if (filter?.sourceTaskId !== undefined) {
      clauses.push('source_task_id = ?');
      params.push(filter.sourceTaskId);
    }
    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM review_findings WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapReviewFinding(r));
  }

  listRunsBySessionTaskId(sessionTaskId: string, limit = 20): RunRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM runs WHERE session_task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
      )
      .all(sessionTaskId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  /**
   * Atomically commits a task attempt's terminal state (`status`, `summary`, `artifacts`, `error`)
   * together with its `task_acceptance_results` and `review_findings` inside a single SQLite
   * transaction, guarded by conditional CAS (`id`, `scope_id`, `attempts`, and optional `expectedStatus`).
   */
  commitTaskAttemptTerminalInTx(input: {
    readonly workSessionId: string;
    readonly taskId: string;
    readonly expectedAttempt: number;
    readonly expectedStatus?: SessionTaskStatus;
    readonly nextStatus: SessionTaskStatus;
    readonly summary?: string | null;
    readonly artifacts?: readonly string[];
    readonly error?: string | null;
    readonly finishedAt?: string | null;
    readonly acceptanceResults?: readonly {
      readonly resultKind: TaskAcceptanceResultKind;
      readonly checkId?: string;
      readonly runRef?: string;
      readonly specVersion?: number;
      readonly workspaceSnapshot?: string;
      readonly status: string;
      readonly verdict?: 'PASS' | 'FAIL' | 'WARN';
      readonly errorKind?: string;
      readonly details?: Readonly<Record<string, unknown>>;
    }[];
    readonly reviewFindings?: readonly {
      readonly findingId: string;
      readonly localId: string;
      readonly severity: ReviewFindingSeverity;
      readonly status?: ReviewFindingStatus;
      readonly summary: string;
      readonly targetKeys?: readonly string[];
      readonly caseIds?: readonly string[];
      readonly evidenceRef?: string;
    }[];
  }): SessionTask {
    return this.runInTransaction(() => {
      const existing = this.getSessionTaskById(input.taskId);
      if (!existing || existing.scopeId !== input.workSessionId) {
        throw new Error(
          `TASK_TERMINAL_CAS_CONFLICT: Task '${input.taskId}' not found in workSession '${input.workSessionId}'.`,
        );
      }
      const now = nowIso();
      const nextSummary =
        input.summary === null
          ? null
          : input.summary !== undefined
            ? input.summary
            : (existing.summary ?? null);
      const nextArtifacts = JSON.stringify(input.artifacts ?? existing.artifacts);
      const nextError =
        input.error === null
          ? null
          : input.error !== undefined
            ? input.error
            : (existing.error ?? null);
      const nextFinishedAt =
        input.finishedAt === null
          ? null
          : input.finishedAt !== undefined
            ? input.finishedAt
            : (existing.finishedAt ?? null);

      const whereExtra = input.expectedStatus !== undefined ? ' AND status = ?' : '';
      const params: Array<string | number | null> = [
        input.nextStatus,
        nextSummary,
        nextArtifacts,
        nextError,
        nextFinishedAt,
        now,
        input.taskId,
        input.workSessionId,
        input.expectedAttempt,
      ];
      if (input.expectedStatus !== undefined) {
        params.push(input.expectedStatus);
      }

      const res = this.db
        .prepare(
          `UPDATE session_tasks
           SET status = ?, summary = ?, artifacts_json = ?, error = ?, finished_at = ?, updated_at = ?
           WHERE id = ? AND scope_id = ? AND attempts = ?${whereExtra}`,
        )
        .run(...params);

      if (Number(res.changes) !== 1) {
        throw new Error(
          `TASK_TERMINAL_CAS_CONFLICT: Conditional commit failed for task '${input.taskId}' (expectedAttempt=${input.expectedAttempt}${input.expectedStatus ? `, expectedStatus=${input.expectedStatus}` : ''}, actualAttempt=${existing.attempts}, actualStatus=${existing.status}).`,
        );
      }

      const maxAttemptRow = this.db
        .prepare(`SELECT MAX(attempt) AS max_attempt FROM task_acceptance_results WHERE task_id = ?`)
        .get(input.taskId) as { max_attempt: number | null } | undefined;
      const maxExistingAttempt =
        typeof maxAttemptRow?.max_attempt === 'number' && Number.isFinite(maxAttemptRow.max_attempt)
          ? maxAttemptRow.max_attempt
          : 0;
      const evidenceAttempt = Math.max(input.expectedAttempt, maxExistingAttempt + 1);

      for (const ar of input.acceptanceResults ?? []) {
        this.upsertTaskAcceptanceResult({
          taskId: input.taskId,
          attempt: evidenceAttempt,
          resultKind: ar.resultKind,
          ...(ar.checkId !== undefined ? { checkId: ar.checkId } : {}),
          workSessionId: input.workSessionId,
          ...(ar.runRef !== undefined ? { runRef: ar.runRef } : {}),
          ...(ar.specVersion !== undefined ? { specVersion: ar.specVersion } : {}),
          ...(ar.workspaceSnapshot !== undefined ? { workspaceSnapshot: ar.workspaceSnapshot } : {}),
          status: ar.status,
          ...(ar.verdict !== undefined ? { verdict: ar.verdict } : {}),
          ...(ar.errorKind !== undefined ? { errorKind: ar.errorKind } : {}),
          ...(ar.details !== undefined ? { details: ar.details } : {}),
        });
      }

      const expectedFindingPrefix = `${input.taskId}:${input.expectedAttempt}:`;
      for (const rf of input.reviewFindings ?? []) {
        const normalizedFindingId =
          evidenceAttempt !== input.expectedAttempt && rf.findingId.startsWith(expectedFindingPrefix)
            ? `${input.taskId}:${evidenceAttempt}:${rf.findingId.slice(expectedFindingPrefix.length)}`
            : rf.findingId;
        this.upsertReviewFinding({
          workSessionId: input.workSessionId,
          findingId: normalizedFindingId,
          sourceTaskId: input.taskId,
          sourceAttempt: evidenceAttempt,
          localId: rf.localId,
          severity: rf.severity,
          ...(rf.status !== undefined ? { status: rf.status } : {}),
          summary: rf.summary,
          ...(rf.targetKeys !== undefined ? { targetKeys: rf.targetKeys } : {}),
          ...(rf.caseIds !== undefined ? { caseIds: rf.caseIds } : {}),
          ...(rf.evidenceRef !== undefined ? { evidenceRef: rf.evidenceRef } : {}),
        });
      }

      return this.getSessionTaskById(input.taskId)!;
    });
  }
}

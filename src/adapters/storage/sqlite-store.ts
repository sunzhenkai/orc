import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { HarnessKind } from 'harnix';
import {
  areCanonicalJsonEqual,
  buildConfigAuditSummary,
  canonicalAuditJsonStringify,
  getConfigAuditContext,
  isIgnoredAuditSettingKey,
  runWithConfigAuditContext,
  type ConfigAuditAction,
  type ConfigAuditEntityType,
  type ConfigAuditEntry,
  type ConfigAuditFilter,
  type ConfigAuditPruneOptions,
  type ConfigAuditPruneResult,
  type ConfigAuditSource,
} from '../../domain/config-audit.js';
import { normalizeLanguagePreference } from '../../domain/i18n.js';
import { normalizeOutputMode } from '../../domain/output-mode.js';
import {
  normalizePromptOverrideMap,
  PROMPT_OVERRIDES_SETTING_KEY,
  validatePromptOverrideMap,
  type PromptOverrideMap,
} from '../../domain/prompt-overrides.js';
import {
  normalizeStoredQuickPrompts,
  QUICK_PROMPTS_SETTING_KEY,
  type StoredQuickPrompt,
} from '../../domain/quick-prompts.js';
import {
  DEFAULT_UI_PREFERENCES,
  DEFAULT_WORK_SESSION_POLICY,
  QUICK_ACTION_SOURCES,
  QUICK_ACTION_TURN_GRANTS,
  SESSION_QUICK_ACTION_KINDS,
  type QuickActionTurnGrant,
  type SessionQuickActionSource,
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
  type RenameDomainOptions,
  type RenameDomainResult,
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
  type StructuredHandoffSummary,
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
  type TaskPermissionDenial,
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
import {
  resolveLocalWorkSessionCode,
  type SyncConflictReason,
  type SyncConflictRecord,
  type SyncConflictResolution,
  type SyncEntityPayload,
  type SyncEntityType,
  type SyncEntityVersionRecord,
  type SyncOp,
  type SyncWorkSessionPayload,
  type SyncWorkSessionSnapshotInput,
} from '../../domain/sync.js';
import { getOrcRuntimeVersion } from '../../app/orc-version.js';
import { LATEST_MIGRATION_VERSION, MIGRATIONS } from './sqlite-migrations.js';

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function deterministicRemappedId(prefix: string, scopeId: string, rawId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${scopeId}:${rawId}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `${prefix}_${digest}`;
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

export { LATEST_MIGRATION_VERSION };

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
    runWithConfigAuditContext({ suppress: true }, () => {
      this.ensureDefaultDomain();
    });
  }

  private withDomainAuditBatch<T>(fn: () => T): T {
    if (getConfigAuditContext()?.batchId) {
      return fn();
    }
    return runWithConfigAuditContext({ batchId: newId('domb') }, fn);
  }

  ensureDefaultDomain(): Domain {
    const existing = this.queryActiveOrFirstDomain();
    if (existing) return existing;

    const now = nowIso();
    this.withDomainAuditBatch(() => {
      this.runInWriteTransaction(() => {
        const recheck = this.db.prepare('SELECT COUNT(*) AS cnt FROM domains').get() as {
          cnt: number;
        };
        if (asNumber(recheck.cnt) === 0) {
          const beforeOverride = this.getRawLocalDomainOverrideSnapshot('default');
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

          const afterDomain = this.getRawDomainSnapshot('default');
          if (afterDomain) {
            this.recordConfigAuditIfEnabled({
              entityType: 'domain',
              entityKey: 'default',
              action: 'create',
              before: { exists: false, value: null },
              after: { exists: true, value: afterDomain },
            });
          }
          const afterOverride = this.getRawLocalDomainOverrideSnapshot('default');
          if (afterOverride && !areCanonicalJsonEqual(beforeOverride, afterOverride)) {
            this.recordConfigAuditIfEnabled({
              entityType: 'local_domain_override',
              entityKey: 'default',
              action: beforeOverride ? 'update' : 'create',
              before: beforeOverride
                ? { exists: true, value: beforeOverride }
                : { exists: false, value: null },
              after: { exists: true, value: afterOverride },
            });
          }
        }
      });
    });

    const ensured = this.queryActiveOrFirstDomain();
    if (!ensured) {
      throw new Error('Failed to ensure default domain in orc database');
    }
    return ensured;
  }

  private queryActiveOrFirstDomain(): Domain | undefined {
    const activeRow = this.db
      .prepare(
        `${SqliteStore.DOMAIN_SELECT_SQL}
         WHERE (CASE WHEN l.domain_slug IS NOT NULL THEN l.is_active ELSE d.is_active END) = 1
         ORDER BY effective_local_updated_at DESC
         LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined;
    if (activeRow) return this.mapDomain(activeRow);
    const first = this.db
      .prepare(`${SqliteStore.DOMAIN_SELECT_SQL} ORDER BY d.slug ASC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    return first ? this.mapDomain(first) : undefined;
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
    if (rows.length === 0) {
      return [this.ensureDefaultDomain()];
    }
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
    return this.queryActiveOrFirstDomain() ?? this.ensureDefaultDomain();
  }

  setActiveDomain(slug: string): Domain {
    const target = this.getDomainBySlug(slug);
    if (!target) {
      throw new Error(`Domain '${slug}' not found`);
    }
    const now = nowIso();
    this.withDomainAuditBatch(() => {
      this.runInWriteTransaction(() => {
      const affectedSlugs = new Set<string>([target.slug]);
      const activeDomains = this.db
        .prepare('SELECT slug FROM domains WHERE is_active = 1')
        .all() as Array<{ slug: string }>;
      for (const row of activeDomains) {
        affectedSlugs.add(asString(row.slug));
      }
      const activeOverrides = this.db
        .prepare('SELECT domain_slug FROM local_domain_overrides WHERE is_active = 1')
        .all() as Array<{ domain_slug: string }>;
      for (const row of activeOverrides) {
        affectedSlugs.add(asString(row.domain_slug));
      }

      const sortedSlugs = Array.from(affectedSlugs).sort();
      const beforeDomains = new Map<string, Record<string, unknown> | null>();
      const beforeOverrides = new Map<string, Record<string, unknown> | null>();
      for (const s of sortedSlugs) {
        beforeDomains.set(s, this.getRawDomainSnapshot(s));
        beforeOverrides.set(s, this.getRawLocalDomainOverrideSnapshot(s));
      }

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

      for (const s of sortedSlugs) {
        const beforeDomain = beforeDomains.get(s) ?? null;
        const afterDomain = this.getRawDomainSnapshot(s);
        if (beforeDomain && afterDomain && !areCanonicalJsonEqual(beforeDomain, afterDomain)) {
          this.recordConfigAuditIfEnabled({
            entityType: 'domain',
            entityKey: s,
            action: 'update',
            before: { exists: true, value: beforeDomain },
            after: { exists: true, value: afterDomain },
          });
        }
        const beforeOverride = beforeOverrides.get(s) ?? null;
        const afterOverride = this.getRawLocalDomainOverrideSnapshot(s);
        if (afterOverride && !areCanonicalJsonEqual(beforeOverride, afterOverride)) {
          this.recordConfigAuditIfEnabled({
            entityType: 'local_domain_override',
            entityKey: s,
            action: beforeOverride ? 'update' : 'create',
            before: beforeOverride ? { exists: true, value: beforeOverride } : { exists: false, value: null },
            after: { exists: true, value: afterOverride },
          });
        }
      }
      });
    });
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
    this.withDomainAuditBatch(() => {
      this.runInWriteTransaction(() => {
      const beforeOverride = this.getRawLocalDomainOverrideSnapshot(slug);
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

      const afterDomain = this.getRawDomainSnapshot(slug);
      if (afterDomain) {
        this.recordConfigAuditIfEnabled({
          entityType: 'domain',
          entityKey: slug,
          action: 'create',
          before: { exists: false, value: null },
          after: { exists: true, value: afterDomain },
        });
      }
      const afterOverride = this.getRawLocalDomainOverrideSnapshot(slug);
      if (afterOverride && !areCanonicalJsonEqual(beforeOverride, afterOverride)) {
        this.recordConfigAuditIfEnabled({
          entityType: 'local_domain_override',
          entityKey: slug,
          action: beforeOverride ? 'update' : 'create',
          before: beforeOverride ? { exists: true, value: beforeOverride } : { exists: false, value: null },
          after: { exists: true, value: afterOverride },
        });
      }
      });
    });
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

    this.withDomainAuditBatch(() => {
      this.runInWriteTransaction(() => {
      const beforeDomain = this.getRawDomainSnapshot(existing.slug);
      const beforeOverride = this.getRawLocalDomainOverrideSnapshot(existing.slug);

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

      const afterDomain = this.getRawDomainSnapshot(existing.slug);
      if (beforeDomain && afterDomain && !areCanonicalJsonEqual(beforeDomain, afterDomain)) {
        this.recordConfigAuditIfEnabled({
          entityType: 'domain',
          entityKey: existing.slug,
          action: 'update',
          before: { exists: true, value: beforeDomain },
          after: { exists: true, value: afterDomain },
        });
      }
      const afterOverride = this.getRawLocalDomainOverrideSnapshot(existing.slug);
      if (afterOverride && !areCanonicalJsonEqual(beforeOverride, afterOverride)) {
        this.recordConfigAuditIfEnabled({
          entityType: 'local_domain_override',
          entityKey: existing.slug,
          action: beforeOverride ? 'update' : 'create',
          before: beforeOverride ? { exists: true, value: beforeOverride } : { exists: false, value: null },
          after: { exists: true, value: afterOverride },
        });
      }
      });
    });

    return this.getDomainById(existing.id)!;
  }

  renameDomain(
    oldSlug: string,
    newSlug: string,
    options: RenameDomainOptions = {},
  ): RenameDomainResult {
    const normalizedOld = oldSlug.trim().toLowerCase();
    const normalizedNew = newSlug.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(normalizedNew)) {
      throw new Error(
        `Invalid domain slug '${newSlug}'. Use 1-32 lowercase letters, digits, '-' or '_'.`,
      );
    }

    const existing = this.getDomainBySlug(normalizedOld);
    if (!existing) {
      throw new Error(`Domain '${oldSlug}' not found`);
    }
    if (normalizedNew === existing.slug) {
      throw new Error(`Domain '${existing.slug}' already has slug '${normalizedNew}'`);
    }
    if (this.getDomainBySlug(normalizedNew)) {
      throw new Error(`Domain '${normalizedNew}' already exists`);
    }

    const explicitName = options.name?.trim();
    const nextName =
      explicitName && explicitName.length > 0
        ? explicitName
        : existing.name.trim().toLowerCase() === existing.slug.toLowerCase()
          ? normalizedNew
          : existing.name;

    const now = nowIso();
    this.withDomainAuditBatch(() => {
      this.runInWriteTransaction(() => {
        const beforeOldDomain = this.getRawDomainSnapshot(existing.slug);
        const beforeOldOverride = this.getRawLocalDomainOverrideSnapshot(existing.slug);

        this.db
          .prepare('UPDATE domains SET slug = ?, name = ?, updated_at = ? WHERE id = ?')
          .run(normalizedNew, nextName, now, existing.id);

        this.db
          .prepare('DELETE FROM local_domain_overrides WHERE domain_slug = ?')
          .run(normalizedNew);
        const overrideRes = this.db
          .prepare(
            'UPDATE local_domain_overrides SET domain_slug = ?, updated_at = ? WHERE domain_slug = ?',
          )
          .run(normalizedNew, now, existing.slug);
        if (Number(overrideRes.changes) === 0) {
          this.db
            .prepare(`
              INSERT INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
              VALUES (?, ?, ?, ?)
            `)
            .run(normalizedNew, existing.defaultCwd ?? null, existing.isActive ? 1 : 0, now);
        }

        this.db
          .prepare('UPDATE sync_entity_versions SET domain_slug = ? WHERE domain_slug = ?')
          .run(normalizedNew, existing.slug);
        this.db
          .prepare("DELETE FROM sync_entity_versions WHERE entity_type = 'domain' AND entity_id = ?")
          .run(normalizedNew);
        this.db
          .prepare(
            "UPDATE sync_entity_versions SET entity_id = ?, domain_slug = ? WHERE entity_type = 'domain' AND entity_id = ?",
          )
          .run(normalizedNew, normalizedNew, existing.slug);

        this.db
          .prepare('UPDATE sync_conflicts SET domain_slug = ? WHERE domain_slug = ?')
          .run(normalizedNew, existing.slug);
        this.db
          .prepare(
            "UPDATE sync_conflicts SET entity_id = ?, domain_slug = ? WHERE entity_type = 'domain' AND entity_id = ?",
          )
          .run(normalizedNew, normalizedNew, existing.slug);

        this.renameDomainSlugInSettings(existing.slug, normalizedNew);

        const afterNewDomain = this.getRawDomainSnapshot(normalizedNew);
        const afterNewOverride = this.getRawLocalDomainOverrideSnapshot(normalizedNew);
        if (beforeOldDomain) {
          this.recordConfigAuditIfEnabled({
            entityType: 'domain',
            entityKey: existing.slug,
            action: 'delete',
            before: { exists: true, value: beforeOldDomain },
            after: { exists: false, value: null },
          });
        }
        if (afterNewDomain) {
          this.recordConfigAuditIfEnabled({
            entityType: 'domain',
            entityKey: normalizedNew,
            action: 'create',
            before: { exists: false, value: null },
            after: { exists: true, value: afterNewDomain },
          });
        }
        if (beforeOldOverride) {
          this.recordConfigAuditIfEnabled({
            entityType: 'local_domain_override',
            entityKey: existing.slug,
            action: 'delete',
            before: { exists: true, value: beforeOldOverride },
            after: { exists: false, value: null },
          });
        }
        if (afterNewOverride) {
          this.recordConfigAuditIfEnabled({
            entityType: 'local_domain_override',
            entityKey: normalizedNew,
            action: 'create',
            before: { exists: false, value: null },
            after: { exists: true, value: afterNewOverride },
          });
        }
      });
    });

    const updated = this.getDomainById(existing.id)!;
    return {
      oldSlug: existing.slug,
      newSlug: updated.slug,
      domain: updated,
    };
  }

  private renameDomainSlugInSettings(oldSlug: string, newSlug: string): void {
    const replaceSlugList = (
      raw: unknown,
    ): { readonly changed: boolean; readonly next: unknown } => {
      if (!Array.isArray(raw)) return { changed: false, next: raw };
      let changed = false;
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const item of raw) {
        if (typeof item === 'string') {
          const lower = item.trim().toLowerCase();
          const replaced = lower === oldSlug ? newSlug : item;
          if (lower === oldSlug) changed = true;
          const dedupKey = replaced.trim().toLowerCase();
          if (seen.has(dedupKey)) {
            changed = true;
            continue;
          }
          seen.add(dedupKey);
          out.push(replaced);
        } else {
          out.push(item);
        }
      }
      return { changed, next: out };
    };

    const replaceSlugMapKeys = (
      raw: unknown,
    ): { readonly changed: boolean; readonly next: unknown } => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { changed: false, next: raw };
      }
      const rec = raw as Record<string, unknown>;
      let changed = false;
      const out: Record<string, unknown> = {};
      const hasNewKey = Object.keys(rec).some((k) => k.trim().toLowerCase() === newSlug);
      for (const [k, v] of Object.entries(rec)) {
        if (k.trim().toLowerCase() === oldSlug) {
          changed = true;
          if (!hasNewKey && !Object.prototype.hasOwnProperty.call(out, newSlug)) {
            out[newSlug] = v;
          }
        } else {
          out[k] = v;
        }
      }
      return { changed, next: out };
    };

    const updateArrayFieldDomains = (
      settingKey: string,
      arrayFields: readonly string[],
      alsoDomainSpaces = false,
    ): void => {
      const row = this.db
        .prepare('SELECT value_json FROM settings WHERE key = ?')
        .get(settingKey) as { value_json: string } | undefined;
      if (!row) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value_json);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const doc = { ...(parsed as Record<string, unknown>) };
      let docChanged = false;
      for (const field of arrayFields) {
        const arr = doc[field];
        if (!Array.isArray(arr)) continue;
        let arrChanged = false;
        const nextArr = arr.map((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
          const item = { ...(entry as Record<string, unknown>) };
          let itemChanged = false;
          if ('domains' in item) {
            const res = replaceSlugList(item['domains']);
            if (res.changed) {
              item['domains'] = res.next;
              itemChanged = true;
            }
          }
          if (alsoDomainSpaces && 'domainSpaces' in item) {
            const res = replaceSlugMapKeys(item['domainSpaces']);
            if (res.changed) {
              item['domainSpaces'] = res.next;
              itemChanged = true;
            }
          }
          if (itemChanged) arrChanged = true;
          return itemChanged ? item : entry;
        });
        if (arrChanged) {
          doc[field] = nextArr;
          docChanged = true;
        }
      }
      if (docChanged) {
        this.setSetting(settingKey, doc);
      }
    };

    updateArrayFieldDomains('knowledge_registry', ['sources'], true);
    updateArrayFieldDomains('agent_presets', ['presets']);
    updateArrayFieldDomains('lifecycle_hooks', ['hooks']);
    updateArrayFieldDomains('skill_policies', ['policies']);
    updateArrayFieldDomains('external_mcp_servers', ['servers', 'profiles']);

    const syncRow = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('sync_config') as { value_json: string } | undefined;
    if (syncRow) {
      try {
        const parsed = JSON.parse(syncRow.value_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const doc = { ...(parsed as Record<string, unknown>) };
          let changed = false;
          if ('includeDomains' in doc) {
            const res = replaceSlugList(doc['includeDomains']);
            if (res.changed) {
              doc['includeDomains'] = res.next;
              changed = true;
            }
          }
          if ('excludeDomains' in doc) {
            const res = replaceSlugList(doc['excludeDomains']);
            if (res.changed) {
              doc['excludeDomains'] = res.next;
              changed = true;
            }
          }
          if (changed) {
            this.setSetting('sync_config', doc);
          }
        }
      } catch {
        // Ignore malformed JSON in sync_config
      }
    }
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

    return this.withDomainAuditBatch(() =>
      this.runInWriteTransaction(() => {
      const counts = this.getDomainLinkedCounts(target.id);
      if ((counts.workSessions > 0 || counts.sessions > 0) && !dest && !options.force) {
        throw new Error(
          `Domain '${target.slug}' still has ${counts.workSessions} work session(s) and ${counts.sessions} session(s). Reassign them with '--reassign-to <slug>' or pass '--force' to cascade delete.`,
        );
      }

      const beforeDomain = this.getRawDomainSnapshot(target.slug);
      const beforeOverride = this.getRawLocalDomainOverrideSnapshot(target.slug);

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

      if (beforeOverride) {
        this.recordConfigAuditIfEnabled({
          entityType: 'local_domain_override',
          entityKey: target.slug,
          action: 'delete',
          before: { exists: true, value: beforeOverride },
          after: { exists: false, value: null },
        });
      }
      if (beforeDomain) {
        this.recordConfigAuditIfEnabled({
          entityType: 'domain',
          entityKey: target.slug,
          action: 'delete',
          before: { exists: true, value: beforeDomain },
          after: { exists: false, value: null },
        });
      }

      return {
        deletedSlug: target.slug,
        deletedId: target.id,
        ...(dest ? { reassignedToSlug: dest.slug } : {}),
        reassignedWorkSessions: dest ? counts.workSessions : 0,
        reassignedSessions: dest ? counts.sessions : 0,
      };
      }),
    );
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
    return this.runInWriteTransaction(() => {
      const before = this.getRawProviderSnapshot(input.id);
      if (before) {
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
      const after = this.getRawProviderSnapshot(input.id);
      if (!before && after) {
        this.recordConfigAuditIfEnabled({
          entityType: 'provider',
          entityKey: input.id,
          action: 'create',
          before: { exists: false, value: null },
          after: { exists: true, value: after },
        });
      } else if (before && after && !areCanonicalJsonEqual(before, after)) {
        this.recordConfigAuditIfEnabled({
          entityType: 'provider',
          entityKey: input.id,
          action: 'update',
          before: { exists: true, value: before },
          after: { exists: true, value: after },
        });
      }
      return this.getProvider(input.id)!;
    });
  }

  deleteProvider(id: string): boolean {
    return this.runInWriteTransaction(() => {
      const before = this.getRawProviderSnapshot(id);
      const res = this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
      const deleted = Number(res.changes) > 0;
      if (deleted && before) {
        this.recordConfigAuditIfEnabled({
          entityType: 'provider',
          entityKey: id,
          action: 'delete',
          before: { exists: true, value: before },
          after: { exists: false, value: null },
        });
      }
      return deleted;
    });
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
    const serialized = JSON.stringify(value);
    this.runInWriteTransaction(() => {
      const shouldAudit = !isIgnoredAuditSettingKey(key);
      const before = shouldAudit ? this.getRawSettingSnapshot(key) : { exists: false, value: null };
      this.db
        .prepare(`
          INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `)
        .run(key, serialized, now);
      if (shouldAudit) {
        const afterValue = JSON.parse(serialized) as unknown;
        if (!before.exists) {
          this.recordConfigAuditIfEnabled({
            entityType: 'setting',
            entityKey: key,
            action: 'create',
            before: { exists: false, value: null },
            after: { exists: true, value: afterValue },
          });
        } else {
          const isSyncCursorOnlyChange = (() => {
            if (
              key !== 'sync_config' ||
              !before.value ||
              typeof before.value !== 'object' ||
              Array.isArray(before.value) ||
              !afterValue ||
              typeof afterValue !== 'object' ||
              Array.isArray(afterValue)
            ) {
              return false;
            }
            const stripCursor = (obj: Record<string, unknown>): Record<string, unknown> => {
              const { lastSeq: _s, lastSyncAt: _t, ...rest } = obj;
              return rest;
            };
            return areCanonicalJsonEqual(
              stripCursor(before.value as Record<string, unknown>),
              stripCursor(afterValue as Record<string, unknown>),
            );
          })();
          if (!isSyncCursorOnlyChange && !areCanonicalJsonEqual(before.value, afterValue)) {
            this.recordConfigAuditIfEnabled({
              entityType: 'setting',
              entityKey: key,
              action: 'update',
              before: { exists: true, value: before.value },
              after: { exists: true, value: afterValue },
            });
          }
        }
      }
    });
  }

  deleteSetting(key: string): boolean {
    return this.runInWriteTransaction(() => {
      const shouldAudit = !isIgnoredAuditSettingKey(key);
      const before = shouldAudit ? this.getRawSettingSnapshot(key) : { exists: false, value: null };
      const res = this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      const deleted = Number(res.changes) > 0;
      if (deleted && shouldAudit && before.exists) {
        this.recordConfigAuditIfEnabled({
          entityType: 'setting',
          entityKey: key,
          action: 'delete',
          before: { exists: true, value: before.value },
          after: { exists: false, value: null },
        });
      }
      return deleted;
    });
  }

  getPromptOverrides(): PromptOverrideMap {
    const raw = this.getSetting<unknown>(PROMPT_OVERRIDES_SETTING_KEY);
    return normalizePromptOverrideMap(raw) ?? {};
  }

  setPromptOverrides(map: PromptOverrideMap | null | undefined): PromptOverrideMap {
    const validated = map ? validatePromptOverrideMap(map, 'prompts') : undefined;
    if (!validated) {
      this.deleteSetting(PROMPT_OVERRIDES_SETTING_KEY);
      return {};
    }
    this.setSetting(PROMPT_OVERRIDES_SETTING_KEY, validated);
    return validated;
  }

  getQuickPrompts(): StoredQuickPrompt[] {
    const raw = this.getSetting<unknown>(QUICK_PROMPTS_SETTING_KEY);
    return normalizeStoredQuickPrompts(raw);
  }

  setQuickPrompts(items: readonly StoredQuickPrompt[]): void {
    const normalized = normalizeStoredQuickPrompts(items);
    if (normalized.length === 0) {
      this.deleteSetting(QUICK_PROMPTS_SETTING_KEY);
      return;
    }
    this.setSetting(QUICK_PROMPTS_SETTING_KEY, normalized);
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
    const orcVersion = asOptString(row['orc_version']);
    const orcCommit = asOptString(row['orc_commit']);
    const lastOrcVersion = asOptString(row['last_orc_version']);
    const lastOrcCommit = asOptString(row['last_orc_commit']);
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
      ...(orcVersion !== undefined ? { orcVersion } : {}),
      ...(orcCommit !== undefined ? { orcCommit } : {}),
      ...(lastOrcVersion !== undefined ? { lastOrcVersion } : {}),
      ...(lastOrcCommit !== undefined ? { lastOrcCommit } : {}),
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
    readonly orcVersion?: string;
    readonly orcCommit?: string;
    readonly lastOrcVersion?: string;
    readonly lastOrcCommit?: string;
  }): Session {
    const id = newId('ses');
    const now = nowIso();
    const hasExplicitCreatedVersion =
      input.orcVersion !== undefined || input.orcCommit !== undefined;
    const runtimeVersion = hasExplicitCreatedVersion ? undefined : getOrcRuntimeVersion();
    const orcVersion = hasExplicitCreatedVersion
      ? input.orcVersion?.trim() || null
      : (runtimeVersion?.version ?? null);
    const orcCommit = hasExplicitCreatedVersion
      ? input.orcCommit?.trim() || null
      : (runtimeVersion?.commit ?? null);
    const hasExplicitLastVersion =
      input.lastOrcVersion !== undefined || input.lastOrcCommit !== undefined;
    const lastOrcVersion = hasExplicitLastVersion
      ? input.lastOrcVersion?.trim() || null
      : orcVersion;
    const lastOrcCommit = hasExplicitLastVersion
      ? input.lastOrcCommit?.trim() || null
      : orcCommit;
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, domain_id, kind, work_session_id, session_task_id, title, binding_json, cwd,
          orc_version, orc_commit, last_orc_version, last_orc_commit, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        orcVersion,
        orcCommit,
        lastOrcVersion,
        lastOrcCommit,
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
      readonly orcVersion?: string | null;
      readonly orcCommit?: string | null;
      readonly lastOrcVersion?: string | null;
      readonly lastOrcCommit?: string | null;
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
    const nextOrcVersion =
      patch.orcVersion === null
        ? null
        : patch.orcVersion !== undefined
          ? patch.orcVersion
          : (existing.orcVersion ?? null);
    const nextOrcCommit =
      patch.orcCommit === null
        ? null
        : patch.orcCommit !== undefined
          ? patch.orcCommit
          : (existing.orcCommit ?? null);
    const nextLastOrcVersion =
      patch.lastOrcVersion === null
        ? null
        : patch.lastOrcVersion !== undefined
          ? patch.lastOrcVersion
          : (existing.lastOrcVersion ?? null);
    const nextLastOrcCommit =
      patch.lastOrcCommit === null
        ? null
        : patch.lastOrcCommit !== undefined
          ? patch.lastOrcCommit
          : (existing.lastOrcCommit ?? null);
    this.db
      .prepare(`
        UPDATE sessions
        SET title = ?, work_session_id = ?, session_task_id = ?, binding_json = ?, acp_session_id = ?, cwd = ?,
            orc_version = ?, orc_commit = ?, last_orc_version = ?, last_orc_commit = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextTitle,
        nextWsId,
        nextTaskId,
        nextBinding,
        nextAcp,
        nextCwd,
        nextOrcVersion,
        nextOrcCommit,
        nextLastOrcVersion,
        nextLastOrcCommit,
        now,
        id,
      );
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
    const syncOriginDeviceId = asOptString(row['sync_origin_device_id']);
    const syncOriginDeviceName = asOptString(row['sync_origin_device_name']);
    const syncRemoteCode = asOptString(row['sync_remote_code']);
    const orcVersion = asOptString(row['orc_version']);
    const orcCommit = asOptString(row['orc_commit']);
    const lastOrcVersion = asOptString(row['last_orc_version']);
    const lastOrcCommit = asOptString(row['last_orc_commit']);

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
      ...(syncOriginDeviceId !== undefined ? { syncOriginDeviceId } : {}),
      ...(syncOriginDeviceName !== undefined ? { syncOriginDeviceName } : {}),
      ...(syncRemoteCode !== undefined ? { syncRemoteCode } : {}),
      ...(orcVersion !== undefined ? { orcVersion } : {}),
      ...(orcCommit !== undefined ? { orcCommit } : {}),
      ...(lastOrcVersion !== undefined ? { lastOrcVersion } : {}),
      ...(lastOrcCommit !== undefined ? { lastOrcCommit } : {}),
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
    readonly orcVersion?: string;
    readonly orcCommit?: string;
    readonly lastOrcVersion?: string;
    readonly lastOrcCommit?: string;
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
    const hasExplicitCreatedVersion =
      input.orcVersion !== undefined || input.orcCommit !== undefined;
    const runtimeVersion = hasExplicitCreatedVersion ? undefined : getOrcRuntimeVersion();
    const orcVersion = hasExplicitCreatedVersion
      ? input.orcVersion?.trim() || null
      : (runtimeVersion?.version ?? null);
    const orcCommit = hasExplicitCreatedVersion
      ? input.orcCommit?.trim() || null
      : (runtimeVersion?.commit ?? null);
    const hasExplicitLastVersion =
      input.lastOrcVersion !== undefined || input.lastOrcCommit !== undefined;
    const lastOrcVersion = hasExplicitLastVersion
      ? input.lastOrcVersion?.trim() || null
      : orcVersion;
    const lastOrcCommit = hasExplicitLastVersion
      ? input.lastOrcCommit?.trim() || null
      : orcCommit;

    const transcript = this.createSession({
      domainId: input.domainId,
      kind: 'work',
      workSessionId: id,
      title: `[${code}] ${input.title}`,
      ...(input.binding ? { binding: input.binding } : {}),
      cwd: input.cwd,
      ...(orcVersion !== null ? { orcVersion } : {}),
      ...(orcCommit !== null ? { orcCommit } : {}),
      ...(lastOrcVersion !== null ? { lastOrcVersion } : {}),
      ...(lastOrcCommit !== null ? { lastOrcCommit } : {}),
    });

    this.db
      .prepare(`
        INSERT INTO work_sessions (
          id, domain_id, code, title, goal, status, policy_json, workflow_steps_json, permission_mode,
          auto_created, route_reason, verification_summary,
          cwd, worktree_json, role_failover_json, origin_session_id, transcript_session_id, active_plan_version,
          orc_version, orc_commit, last_orc_version, last_orc_commit,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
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
        orcVersion,
        orcCommit,
        lastOrcVersion,
        lastOrcCommit,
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
      readonly orcVersion?: string | null;
      readonly orcCommit?: string | null;
      readonly lastOrcVersion?: string | null;
      readonly lastOrcCommit?: string | null;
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
    const nextOrcVersion =
      patch.orcVersion === null
        ? null
        : patch.orcVersion !== undefined
          ? patch.orcVersion
          : (existing.orcVersion ?? null);
    const nextOrcCommit =
      patch.orcCommit === null
        ? null
        : patch.orcCommit !== undefined
          ? patch.orcCommit
          : (existing.orcCommit ?? null);
    const nextLastOrcVersion =
      patch.lastOrcVersion === null
        ? null
        : patch.lastOrcVersion !== undefined
          ? patch.lastOrcVersion
          : (existing.lastOrcVersion ?? null);
    const nextLastOrcCommit =
      patch.lastOrcCommit === null
        ? null
        : patch.lastOrcCommit !== undefined
          ? patch.lastOrcCommit
          : (existing.lastOrcCommit ?? null);

    this.db
      .prepare(`
        UPDATE work_sessions
        SET title = ?, goal = ?, status = ?, policy_json = ?, workflow_steps_json = ?, permission_mode = ?,
            route_reason = ?, verification_summary = ?, cwd = ?, worktree_json = ?,
            knowledge_retrieval_json = ?, role_failover_json = ?, active_plan_version = ?, archived_at = ?,
            orc_version = ?, orc_commit = ?, last_orc_version = ?, last_orc_commit = ?, updated_at = ?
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
        nextOrcVersion,
        nextOrcCommit,
        nextLastOrcVersion,
        nextLastOrcCommit,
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
    const reuseWorkerOptOut = asNumber(row['reuse_worker_opt_out']) === 1;
    const workerSessionId = asOptString(row['worker_session_id']);
    const note = asOptString(row['note']);
    const summary = asOptString(row['summary']);
    const error = asOptString(row['error']);
    const parsedDenials = parseJsonSafe<TaskPermissionDenial[]>(row['permission_denials_json']);
    const permissionDenials =
      Array.isArray(parsedDenials) && parsedDenials.length > 0 ? parsedDenials : undefined;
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
      ...(reuseWorkerOptOut ? { reuseWorkerOptOut: true } : {}),
      status: normalizeSessionTaskStatus(row['status']),
      ...(workerSessionId !== undefined ? { workerSessionId } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(summary !== undefined ? { summary } : {}),
      artifacts: parseJson<string[]>(row['artifacts_json']) ?? [],
      ...(error !== undefined ? { error } : {}),
      ...(permissionDenials !== undefined ? { permissionDenials } : {}),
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
    readonly reuseWorkerOptOut?: boolean;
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
          depends_on_json, role_id, binding_json, reuse_worker_from_task_key, reuse_worker_opt_out, status, worker_session_id, note,
          artifacts_json, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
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
        input.reuseWorkerOptOut ? 1 : 0,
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
      readonly reuseWorkerOptOut?: boolean;
      readonly status?: SessionTaskStatus;
      readonly workerSessionId?: string | null;
      readonly note?: string | null;
      readonly summary?: string | null;
      readonly artifacts?: readonly string[];
      readonly error?: string | null;
      readonly permissionDenials?: readonly TaskPermissionDenial[] | null;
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
    const nextReuseWorkerOptOut =
      patch.reuseWorkerOptOut !== undefined
        ? patch.reuseWorkerOptOut
          ? 1
          : 0
        : existing.reuseWorkerOptOut
          ? 1
          : 0;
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
    const nextPermissionDenials =
      patch.permissionDenials === null
        ? null
        : patch.permissionDenials !== undefined
          ? patch.permissionDenials.length > 0
            ? JSON.stringify(patch.permissionDenials)
            : null
          : existing.permissionDenials && existing.permissionDenials.length > 0
            ? JSON.stringify(existing.permissionDenials)
            : null;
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
            depends_on_json = ?, role_id = ?, binding_json = ?, reuse_worker_from_task_key = ?, reuse_worker_opt_out = ?, status = ?, worker_session_id = ?,
            note = ?, summary = ?, artifacts_json = ?, error = ?, permission_denials_json = ?, attempts = ?,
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
        nextReuseWorkerOptOut,
        patch.status ?? existing.status,
        nextWorkerSessionId,
        nextNote,
        nextSummary,
        JSON.stringify(patch.artifacts ?? existing.artifacts),
        nextError,
        nextPermissionDenials,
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
    if (this.inWriteTransaction || this.inImmediateTransaction) {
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
      readonly reuseWorkerOptOut?: boolean;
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
        depends_on_json, role_id, binding_json, reuse_worker_from_task_key, reuse_worker_opt_out, status, note, artifacts_json, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?)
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
        item.reuseWorkerOptOut ? 1 : 0,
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
      readonly reuseWorkerOptOut?: boolean;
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
    readonly localDeviceId?: string;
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
    const localDeviceId = options?.localDeviceId?.trim();
    for (const row of rows) {
      const id = asString(row['id']);
      if (options?.activeWorkSessionIds?.has(id)) continue;
      const ownerPid = typeof row['owner_pid'] === 'number' ? (row['owner_pid'] as number) : undefined;
      const ownerToken = asOptString(row['owner_token']);
      const heartbeatAt = asOptString(row['heartbeat_at']);
      const syncOriginDeviceId = asOptString(row['sync_origin_device_id']);
      // Never treat a synced remote device's active snapshot (no local lease) as a local crash.
      if (
        syncOriginDeviceId &&
        ownerPid === undefined &&
        !ownerToken &&
        (!localDeviceId || syncOriginDeviceId !== localDeviceId)
      ) {
        continue;
      }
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
      const validGrants = new Set<string>(QUICK_ACTION_TURN_GRANTS);
      const validSources = new Set<string>(QUICK_ACTION_SOURCES);
      const rawGrants = Array.isArray(rec['turnGrants'])
        ? rec['turnGrants'].filter(
            (g): g is QuickActionTurnGrant => typeof g === 'string' && validGrants.has(g),
          )
        : [];
      const autoWrap = typeof rec['autoWrap'] === 'boolean' ? rec['autoWrap'] : undefined;
      const source =
        typeof rec['source'] === 'string' && validSources.has(rec['source'])
          ? (rec['source'] as SessionQuickActionSource)
          : undefined;
      const contextual = rec['contextual'] === true;
      const rawDirectDelivery = rec['directDelivery'];
      let directDelivery: SessionQuickAction['directDelivery'];
      if (rawDirectDelivery && typeof rawDirectDelivery === 'object' && !Array.isArray(rawDirectDelivery)) {
        const dd = rawDirectDelivery as Record<string, unknown>;
        const repoPaths = Array.isArray(dd['repoPaths'])
          ? dd['repoPaths']
              .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
              .map((p) => p.trim())
          : undefined;
        const parsedDd = {
          ...(repoPaths && repoPaths.length > 0 ? { repoPaths } : {}),
          ...(typeof dd['push'] === 'boolean' ? { push: dd['push'] } : {}),
          ...(typeof dd['secretScan'] === 'boolean' ? { secretScan: dd['secretScan'] } : {}),
          ...(typeof dd['completeSession'] === 'boolean'
            ? { completeSession: dd['completeSession'] }
            : {}),
          ...(typeof dd['autoWrap'] === 'boolean' ? { autoWrap: dd['autoWrap'] } : {}),
        };
        if (Object.keys(parsedDd).length > 0) {
          directDelivery = parsedDd;
        }
      }
      out.push({
        id,
        label,
        kind: kind as SessionQuickActionKind,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(recommended ? { recommended: true } : {}),
        ...(rawGrants.length > 0 ? { turnGrants: rawGrants } : {}),
        ...(autoWrap !== undefined ? { autoWrap } : {}),
        ...(source !== undefined ? { source } : {}),
        ...(contextual ? { contextual: true } : {}),
        ...(directDelivery ? { directDelivery } : {}),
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
    const rawStructured = parseJson<StructuredHandoffSummary>(row['structured_summary_json']);
    const structuredSummary =
      rawStructured && typeof rawStructured === 'object' && typeof rawStructured.conclusion === 'string'
        ? rawStructured
        : undefined;
    const distillFailureReason = asOptString(row['distill_failure_reason']);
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
      ...(structuredSummary !== undefined ? { structuredSummary } : {}),
      ...(distillFailureReason !== undefined ? { distillFailureReason } : {}),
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
    readonly structuredSummary?: StructuredHandoffSummary;
    readonly distillFailureReason?: string;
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
            headline, summary_markdown, structured_summary_json, distill_failure_reason,
            artifacts_json, follow_up_hint, quick_actions_json,
            summary_source, delivery_state, duration_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          input.structuredSummary ? JSON.stringify(input.structuredSummary) : null,
          input.distillFailureReason ?? null,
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
   * Atomically updates summary presentation fields (and optionally contextual quickActions
   * when callers have verified no authoritative approval/structured actions are overwritten)
   * on a still-pending handoff row.
   * Never mutates `work_session_status`, `outcome`, `delivery_state`, or `artifacts_json`.
   */
  updateSessionHandoffSummaryEnrichment(
    id: string,
    patch: {
      readonly headline: string;
      readonly summaryMarkdown: string;
      readonly structuredSummary?: StructuredHandoffSummary;
      readonly followUpHint?: string;
      readonly quickActions?: readonly SessionQuickAction[];
      readonly summarySource: SessionHandoffSummarySource;
    },
  ): SessionHandoffView | undefined {
    const now = nowIso();
    const res = this.db
      .prepare(`
        UPDATE session_handoffs
        SET headline = ?,
            summary_markdown = ?,
            structured_summary_json = COALESCE(?, structured_summary_json),
            distill_failure_reason = NULL,
            follow_up_hint = COALESCE(?, follow_up_hint),
            quick_actions_json = COALESCE(?, quick_actions_json),
            summary_source = ?,
            updated_at = ?
        WHERE id = ? AND delivery_state = 'pending'
      `)
      .run(
        patch.headline,
        patch.summaryMarkdown,
        patch.structuredSummary ? JSON.stringify(patch.structuredSummary) : null,
        patch.followUpHint ?? null,
        patch.quickActions ? JSON.stringify(patch.quickActions) : null,
        patch.summarySource,
        now,
        id,
      );
    if (Number(res.changes) === 0) return undefined;
    return this.getSessionHandoffById(id);
  }

  markSessionHandoffDistillFailed(id: string, reason: string): SessionHandoffView | undefined {
    const now = nowIso();
    const cleanReason = reason.trim() || 'failed';
    const res = this.db
      .prepare(`
        UPDATE session_handoffs
        SET distill_failure_reason = ?,
            updated_at = ?
        WHERE id = ? AND delivery_state = 'pending' AND summary_source != 'llm'
      `)
      .run(cleanReason, now, id);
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

  /**
   * Exports a complete `WorkSession` aggregate (main row + tasks/plans/checkpoints/handoffs/wrapup)
   * ready for Tier 2 cross-device sanitization.
   */
  exportWorkSessionSyncSnapshot(
    workSessionId: string,
    options?: { readonly originDeviceId?: string; readonly originDeviceName?: string },
  ): SyncWorkSessionSnapshotInput | undefined {
    const workSession = this.getWorkSessionById(workSessionId);
    if (!workSession) return undefined;
    const domain = this.getDomainById(workSession.domainId);
    if (!domain) return undefined;
    const tasks = this.listSessionTasks('work_session', workSession.id);
    const plans = this.listSessionPlans(workSession.id);
    const checkpoints = this.listSessionCheckpoints(workSession.id, 100);
    const handoffs = this.listSessionHandoffs({ workSessionId: workSession.id, limit: 100 });
    const wrapup = this.getSessionWrapup(workSession.id) ?? null;

    return {
      workSession,
      domainSlug: domain.slug,
      ...(options?.originDeviceId ? { originDeviceId: options.originDeviceId } : {}),
      ...(options?.originDeviceName ? { originDeviceName: options.originDeviceName } : {}),
      tasks,
      plans,
      checkpoints,
      handoffs,
      wrapup,
    };
  }

  private resolveNonCollidingChildId(
    table: 'session_tasks' | 'session_plans' | 'session_checkpoints' | 'session_handoffs' | 'session_wrapups',
    prefix: string,
    rawId: string,
    workSessionId: string,
    usedInBatch: Set<string>,
  ): string {
    const clean = rawId.trim() || newId(prefix);
    const isOccupiedByOtherSession = (candidate: string): boolean => {
      if (table === 'session_tasks') {
        const row = this.db
          .prepare('SELECT scope_type, scope_id FROM session_tasks WHERE id = ?')
          .get(candidate) as { scope_type?: string; scope_id?: string } | undefined;
        return Boolean(
          row && (row.scope_type !== 'work_session' || row.scope_id !== workSessionId),
        );
      }
      const row = this.db
        .prepare(`SELECT work_session_id FROM ${table} WHERE id = ?`)
        .get(candidate) as { work_session_id?: string } | undefined;
      return Boolean(row && row.work_session_id !== workSessionId);
    };

    if (!usedInBatch.has(clean) && !isOccupiedByOtherSession(clean)) {
      usedInBatch.add(clean);
      return clean;
    }

    let candidate = deterministicRemappedId(prefix, workSessionId, clean);
    let salt = 1;
    while (usedInBatch.has(candidate) || isOccupiedByOtherSession(candidate)) {
      salt += 1;
      candidate = deterministicRemappedId(prefix, workSessionId, `${clean}#${salt}`);
    }
    usedInBatch.add(candidate);
    return candidate;
  }

  /**
   * Atomically applies a synced `WorkSession` aggregate snapshot into local SQLite:
   * - Maps `domainSlug` -> local `domains.id` (creating a placeholder domain if absent).
   * - Disambiguates colliding `work_sessions.code` (`S-n`) deterministically without touching
   *   existing local sessions, keeping codes stable across subsequent updates of the same `id`.
   * - Preserves machine-local state (`cwd`, `worktree_json`, `owner_*`, `transcript_session_id`,
   *   `worker_session_id`, `digested_session_id`, `digested_message_id`).
   * - Defensively remaps any cross-session child PK collision while maintaining parent/child FKs.
   */
  applySyncedWorkSessionSnapshot(
    payload: SyncWorkSessionPayload,
    options: { readonly fallbackCwd?: string } = {},
  ): {
    readonly workSession: WorkSession;
    readonly codeDisambiguated: boolean;
    readonly created: boolean;
  } {
    const fallbackCwd = options.fallbackCwd?.trim() || process.cwd();
    const domainSlug = payload.domainSlug.trim().toLowerCase();
    const now = nowIso();

    return this.runInTransaction(() => {
      // 1. Resolve domainSlug -> local domain row (lazy-create minimal placeholder if needed).
      let domain = this.getDomainBySlug(domainSlug);
      if (!domain) {
        domain = this.createDomain({
          slug: domainSlug,
          name: domainSlug,
          description: '',
        });
      }

      const existing = this.getWorkSessionById(payload.id);
      const otherCodeRows = this.db
        .prepare('SELECT code FROM work_sessions WHERE id != ?')
        .all(payload.id) as Array<{ code: string }>;
      const occupiedCodes = new Set(otherCodeRows.map((r) => r.code.trim().toUpperCase()));

      const codeResolution = resolveLocalWorkSessionCode({
        workSessionId: payload.id,
        remoteCode: payload.code,
        ...(payload.originDeviceId ? { originDeviceId: payload.originDeviceId } : {}),
        ...(payload.originDeviceName ? { originDeviceName: payload.originDeviceName } : {}),
        ...(existing ? { existingLocalCode: existing.code } : {}),
        occupiedCodes,
      });

      const resolvedCwd = existing?.cwd || domain.defaultCwd?.trim() || fallbackCwd;
      const status = mapLegacyTaskStatusToWorkSessionStatus(payload.status);
      const policy = normalizeStoredWorkSessionPolicy(payload.policy);
      const workflowSteps = normalizeStoredWorkflowSteps(payload.workflowSteps);
      const permissionMode = normalizePermissionMode(payload.permissionMode) ?? null;
      const activePlanVersion =
        typeof payload.activePlanVersion === 'number' && Number.isInteger(payload.activePlanVersion)
          ? payload.activePlanVersion
          : null;
      const createdAt = payload.createdAt?.trim() || existing?.createdAt || now;
      const updatedAt = payload.updatedAt?.trim() || now;
      const syncOriginDeviceId =
        payload.originDeviceId?.trim() || existing?.syncOriginDeviceId || null;
      const syncOriginDeviceName =
        payload.originDeviceName?.trim() || existing?.syncOriginDeviceName || null;
      const syncRemoteCode = payload.code.trim().toUpperCase() || existing?.syncRemoteCode || null;
      const orcVersion = payload.orcVersion?.trim() || existing?.orcVersion || null;
      const orcCommit = payload.orcCommit?.trim() || existing?.orcCommit || null;
      const lastOrcVersion = payload.lastOrcVersion?.trim() || existing?.lastOrcVersion || null;
      const lastOrcCommit = payload.lastOrcCommit?.trim() || existing?.lastOrcCommit || null;

      if (existing) {
        this.db
          .prepare(
            `UPDATE work_sessions
             SET domain_id = ?,
                 title = ?,
                 goal = ?,
                 status = ?,
                 policy_json = ?,
                 workflow_steps_json = ?,
                 permission_mode = ?,
                 auto_created = ?,
                 route_reason = ?,
                 verification_summary = ?,
                 active_plan_version = ?,
                 archived_at = ?,
                 sync_origin_device_id = ?,
                 sync_origin_device_name = ?,
                 sync_remote_code = ?,
                 orc_version = ?,
                 orc_commit = ?,
                 last_orc_version = ?,
                 last_orc_commit = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            domain.id,
            payload.title,
            payload.goal,
            status,
            JSON.stringify(policy),
            workflowSteps && workflowSteps.length > 0 ? JSON.stringify(workflowSteps) : null,
            permissionMode,
            payload.autoCreated ? 1 : 0,
            payload.routeReason ?? null,
            payload.verificationSummary ?? null,
            activePlanVersion,
            payload.archivedAt ?? null,
            syncOriginDeviceId,
            syncOriginDeviceName,
            syncRemoteCode,
            orcVersion,
            orcCommit,
            lastOrcVersion,
            lastOrcCommit,
            updatedAt,
            payload.id,
          );
      } else {
        const transcriptId = newId('ses');
        this.db
          .prepare(
            `INSERT INTO sessions (
               id, domain_id, kind, work_session_id, session_task_id, title,
               binding_json, acp_session_id, cwd, orc_version, orc_commit, last_orc_version, last_orc_commit,
               created_at, updated_at
             ) VALUES (?, ?, 'work', ?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            transcriptId,
            domain.id,
            payload.id,
            `[${codeResolution.code}] ${payload.title}`,
            resolvedCwd,
            orcVersion,
            orcCommit,
            lastOrcVersion,
            lastOrcCommit,
            createdAt,
            updatedAt,
          );

        this.db
          .prepare(
            `INSERT INTO work_sessions (
               id, domain_id, code, title, goal, status, policy_json, workflow_steps_json,
               permission_mode, auto_created, route_reason, verification_summary,
               cwd, worktree_json, role_failover_json, origin_session_id, transcript_session_id,
               active_plan_version, archived_at, owner_pid, owner_token, heartbeat_at,
               sync_origin_device_id, sync_origin_device_name, sync_remote_code,
               orc_version, orc_commit, last_orc_version, last_orc_commit,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            payload.id,
            domain.id,
            codeResolution.code,
            payload.title,
            payload.goal,
            status,
            JSON.stringify(policy),
            workflowSteps && workflowSteps.length > 0 ? JSON.stringify(workflowSteps) : null,
            permissionMode,
            payload.autoCreated ? 1 : 0,
            payload.routeReason ?? null,
            payload.verificationSummary ?? null,
            resolvedCwd,
            transcriptId,
            activePlanVersion,
            payload.archivedAt ?? null,
            syncOriginDeviceId,
            syncOriginDeviceName,
            syncRemoteCode,
            orcVersion,
            orcCommit,
            lastOrcVersion,
            lastOrcCommit,
            createdAt,
            updatedAt,
          );
      }

      // 2. Replace session_tasks atomically (preserving local worker_session_id & topological FK order).
      const existingTaskWorkers = new Map<string, string>();
      const existingTaskRows = this.db
        .prepare(
          "SELECT id, worker_session_id FROM session_tasks WHERE scope_type = 'work_session' AND scope_id = ? AND worker_session_id IS NOT NULL",
        )
        .all(payload.id) as Array<{ id: string; worker_session_id: string }>;
      for (const r of existingTaskRows) {
        existingTaskWorkers.set(r.id, r.worker_session_id);
      }

      this.db
        .prepare("DELETE FROM session_tasks WHERE scope_type = 'work_session' AND scope_id = ?")
        .run(payload.id);

      const usedTaskIds = new Set<string>();
      const taskIdMap = new Map<string, string>();
      for (const t of payload.tasks) {
        const mappedId = this.resolveNonCollidingChildId(
          'session_tasks',
          'tsk',
          t.id,
          payload.id,
          usedTaskIds,
        );
        taskIdMap.set(t.id, mappedId);
      }

      // Topological sort so parent rows are inserted before children (FK parent_id).
      const pendingTasks = [...payload.tasks];
      const insertedTaskIds = new Set<string>();
      const orderedTasks: typeof pendingTasks = [];
      const incomingRawIds = new Set(payload.tasks.map((t) => t.id));
      let progressed = true;
      while (pendingTasks.length > 0 && progressed) {
        progressed = false;
        for (let i = 0; i < pendingTasks.length; ) {
          const t = pendingTasks[i]!;
          const rawParent = t.parentId && incomingRawIds.has(t.parentId) ? t.parentId : undefined;
          if (!rawParent || insertedTaskIds.has(rawParent)) {
            orderedTasks.push(t);
            insertedTaskIds.add(t.id);
            pendingTasks.splice(i, 1);
            progressed = true;
          } else {
            i += 1;
          }
        }
      }
      // Fallback for any broken/cyclic parent reference.
      for (const t of pendingTasks) {
        orderedTasks.push(t);
      }

      const usedTaskKeys = new Set<string>();
      const insertTaskStmt = this.db.prepare(
        `INSERT INTO session_tasks (
           id, scope_type, scope_id, key, parent_id, position,
           step_id, origin, task_kind, priority, proposed_by_task_id,
           title, objective, acceptance, acceptance_spec_json,
           depends_on_json, role_id, binding_json, reuse_worker_from_task_key, reuse_worker_opt_out,
           status, worker_session_id, note, summary, artifacts_json, error, permission_denials_json,
           attempts, started_at, finished_at, created_at, updated_at
         ) VALUES (?, 'work_session', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertedMappedIds = new Set<string>();
      for (const t of orderedTasks) {
        const mappedId = taskIdMap.get(t.id)!;
        const mappedParent =
          t.parentId && taskIdMap.has(t.parentId) && insertedMappedIds.has(taskIdMap.get(t.parentId)!)
            ? taskIdMap.get(t.parentId)!
            : null;
        const mappedProposedBy =
          t.proposedByTaskId ? (taskIdMap.get(t.proposedByTaskId) ?? t.proposedByTaskId) : null;
        let cleanKey: string | null = t.key?.trim() || null;
        if (cleanKey) {
          if (usedTaskKeys.has(cleanKey)) {
            cleanKey = null;
          } else {
            usedTaskKeys.add(cleanKey);
          }
        }
        const taskStatus = normalizeSessionTaskStatus(t.status);
        const taskOrigin = normalizeSessionTaskOrigin(t.origin) ?? 'planned';
        const taskKind = normalizeSessionTaskKind(t.taskKind) ?? 'task';
        const preservedWorker = existingTaskWorkers.get(mappedId) ?? existingTaskWorkers.get(t.id) ?? null;

        insertTaskStmt.run(
          mappedId,
          payload.id,
          cleanKey,
          mappedParent,
          Number.isFinite(t.position) ? Math.floor(t.position) : 0,
          t.stepId ?? null,
          taskOrigin,
          taskKind,
          typeof t.priority === 'number' && Number.isFinite(t.priority) ? Math.floor(t.priority) : 0,
          mappedProposedBy,
          t.title,
          t.objective ?? '',
          t.acceptance ?? '',
          t.acceptanceSpec ? JSON.stringify(t.acceptanceSpec) : null,
          JSON.stringify(Array.isArray(t.dependsOn) ? t.dependsOn : []),
          t.roleId ?? null,
          t.binding ? JSON.stringify(t.binding) : null,
          t.reuseWorkerFromTaskKey ?? null,
          t.reuseWorkerOptOut ? 1 : 0,
          taskStatus,
          preservedWorker,
          t.note ?? null,
          t.summary ?? null,
          JSON.stringify(Array.isArray(t.artifacts) ? t.artifacts : []),
          t.error ?? null,
          Array.isArray(t.permissionDenials) && t.permissionDenials.length > 0
            ? JSON.stringify(t.permissionDenials)
            : null,
          typeof t.attempts === 'number' && Number.isFinite(t.attempts) ? Math.max(0, Math.floor(t.attempts)) : 0,
          t.startedAt ?? null,
          t.finishedAt ?? null,
          t.createdAt || createdAt,
          t.updatedAt || updatedAt,
        );
        insertedMappedIds.add(mappedId);
      }

      // 3. Replace session_plans (deduplicated by version).
      this.db.prepare('DELETE FROM session_plans WHERE work_session_id = ?').run(payload.id);
      const usedPlanIds = new Set<string>();
      const seenPlanVersions = new Set<number>();
      const insertPlanStmt = this.db.prepare(
        `INSERT INTO session_plans (id, work_session_id, version, markdown, sections_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const plan of payload.plans) {
        const ver = Math.floor(plan.version);
        if (!Number.isFinite(ver) || ver <= 0 || seenPlanVersions.has(ver)) continue;
        seenPlanVersions.add(ver);
        const mappedPlanId = this.resolveNonCollidingChildId(
          'session_plans',
          'pln',
          plan.id,
          payload.id,
          usedPlanIds,
        );
        const planStatus =
          plan.status === 'draft' || plan.status === 'approved' || plan.status === 'superseded'
            ? plan.status
            : 'draft';
        insertPlanStmt.run(
          mappedPlanId,
          payload.id,
          ver,
          plan.markdown ?? '',
          JSON.stringify(plan.sections ?? { analysis: '', steps: '', risks: '', acceptance: '' }),
          planStatus,
          plan.createdAt || createdAt,
        );
      }

      // 4. Replace session_checkpoints (deduplicated by version).
      this.db.prepare('DELETE FROM session_checkpoints WHERE work_session_id = ?').run(payload.id);
      const usedCpIds = new Set<string>();
      const seenCpVersions = new Set<number>();
      const insertCpStmt = this.db.prepare(
        `INSERT INTO session_checkpoints (
           id, work_session_id, version, stage, confirmed_intent, criterion,
           decisions_json, blockers_json, next_action, context_summary, active_task_keys_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const cp of payload.checkpoints) {
        const ver = Math.floor(cp.version);
        if (!Number.isFinite(ver) || ver <= 0 || seenCpVersions.has(ver)) continue;
        seenCpVersions.add(ver);
        const mappedCpId = this.resolveNonCollidingChildId(
          'session_checkpoints',
          'chk',
          cp.id,
          payload.id,
          usedCpIds,
        );
        insertCpStmt.run(
          mappedCpId,
          payload.id,
          ver,
          mapLegacyTaskStatusToWorkSessionStatus(cp.stage),
          cp.confirmedIntent ?? null,
          cp.criterion ?? null,
          JSON.stringify(Array.isArray(cp.decisions) ? cp.decisions : []),
          JSON.stringify(Array.isArray(cp.blockers) ? cp.blockers : []),
          cp.nextAction ?? '',
          cp.contextSummary ?? '',
          JSON.stringify(Array.isArray(cp.activeTaskKeys) ? cp.activeTaskKeys : []),
          cp.createdAt || createdAt,
        );
      }

      // 5. Replace session_handoffs (preserving local digested_session_id / digested_message_id).
      const existingDigested = new Map<
        string,
        { readonly sessionId: string | null; readonly messageId: string | null }
      >();
      const existingHandoffRows = this.db
        .prepare(
          'SELECT id, digested_session_id, digested_message_id FROM session_handoffs WHERE work_session_id = ?',
        )
        .all(payload.id) as Array<{
        id: string;
        digested_session_id: string | null;
        digested_message_id: string | null;
      }>;
      for (const r of existingHandoffRows) {
        existingDigested.set(r.id, {
          sessionId: r.digested_session_id,
          messageId: r.digested_message_id,
        });
      }

      this.db.prepare('DELETE FROM session_handoffs WHERE work_session_id = ?').run(payload.id);
      const usedHandoffIds = new Set<string>();
      const insertHandoffStmt = this.db.prepare(
        `INSERT INTO session_handoffs (
           id, domain_id, work_session_id, origin_session_id, work_session_status, outcome,
           headline, summary_markdown, structured_summary_json, distill_failure_reason,
           artifacts_json, follow_up_hint, quick_actions_json, summary_source, delivery_state,
           digested_session_id, digested_message_id,
           disposition_kind, disposition_label, disposition_detail, disposed_at,
           duration_ms, created_at, updated_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const h of payload.handoffs) {
        const mappedHandoffId = this.resolveNonCollidingChildId(
          'session_handoffs',
          'hof',
          h.id,
          payload.id,
          usedHandoffIds,
        );
        const outcome =
          h.outcome === 'awaiting_action' ||
          h.outcome === 'done' ||
          h.outcome === 'failed' ||
          h.outcome === 'blocked'
            ? h.outcome
            : 'awaiting_action';
        const summarySource = h.summarySource === 'llm' ? 'llm' : 'heuristic';
        const deliveryState =
          h.deliveryState === 'pending' ||
          h.deliveryState === 'digested' ||
          h.deliveryState === 'dismissed' ||
          h.deliveryState === 'superseded'
            ? h.deliveryState
            : 'pending';
        const dispositionKind = isSessionHandoffDispositionKind(h.dispositionKind)
          ? h.dispositionKind
          : null;
        const localDigest = existingDigested.get(mappedHandoffId) ?? existingDigested.get(h.id);

        insertHandoffStmt.run(
          mappedHandoffId,
          domain.id,
          payload.id,
          mapLegacyTaskStatusToWorkSessionStatus(h.workSessionStatus),
          outcome,
          h.headline ?? '',
          h.summaryMarkdown ?? '',
          h.structuredSummary ? JSON.stringify(h.structuredSummary) : null,
          h.distillFailureReason ?? null,
          JSON.stringify(Array.isArray(h.artifacts) ? h.artifacts : []),
          h.followUpHint ?? null,
          JSON.stringify(Array.isArray(h.quickActions) ? h.quickActions : []),
          summarySource,
          deliveryState,
          localDigest?.sessionId ?? null,
          localDigest?.messageId ?? null,
          dispositionKind,
          h.dispositionLabel ?? null,
          h.dispositionDetail ?? null,
          h.disposedAt ?? null,
          typeof h.durationMs === 'number' && Number.isFinite(h.durationMs)
            ? Math.max(0, Math.floor(h.durationMs))
            : 0,
          h.createdAt || createdAt,
          h.updatedAt || updatedAt,
        );
      }

      // 6. Replace session_wrapups (unique per work_session_id).
      this.db.prepare('DELETE FROM session_wrapups WHERE work_session_id = ?').run(payload.id);
      if (payload.wrapup) {
        const usedWrapIds = new Set<string>();
        const mappedWrapId = this.resolveNonCollidingChildId(
          'session_wrapups',
          'wrp',
          payload.wrapup.id,
          payload.id,
          usedWrapIds,
        );
        this.db
          .prepare(
            `INSERT INTO session_wrapups (
               id, work_session_id, domain_id, delivery_summary,
               knowledge_added_json, knowledge_corrected_json, lessons_learned_json,
               follow_ups_json, external_sync_notes_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            mappedWrapId,
            payload.id,
            domain.id,
            payload.wrapup.deliverySummary ?? '',
            JSON.stringify(Array.isArray(payload.wrapup.knowledgeAdded) ? payload.wrapup.knowledgeAdded : []),
            JSON.stringify(
              Array.isArray(payload.wrapup.knowledgeCorrected) ? payload.wrapup.knowledgeCorrected : [],
            ),
            JSON.stringify(
              Array.isArray(payload.wrapup.lessonsLearned) ? payload.wrapup.lessonsLearned : [],
            ),
            JSON.stringify(Array.isArray(payload.wrapup.followUps) ? payload.wrapup.followUps : []),
            JSON.stringify(
              Array.isArray(payload.wrapup.externalSyncNotes) ? payload.wrapup.externalSyncNotes : [],
            ),
            payload.wrapup.createdAt || createdAt,
            payload.wrapup.updatedAt || updatedAt,
          );
      }

      return {
        workSession: this.getWorkSessionById(payload.id)!,
        codeDisambiguated: codeResolution.disambiguated,
        created: !existing,
      };
    });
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
    readonly permissionDenials?: readonly TaskPermissionDenial[] | null;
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
      const nextPermissionDenials =
        input.permissionDenials === null
          ? null
          : input.permissionDenials !== undefined
            ? input.permissionDenials.length > 0
              ? JSON.stringify(input.permissionDenials)
              : null
            : existing.permissionDenials && existing.permissionDenials.length > 0
              ? JSON.stringify(existing.permissionDenials)
              : null;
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
        nextPermissionDenials,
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
           SET status = ?, summary = ?, artifacts_json = ?, error = ?, permission_denials_json = ?, finished_at = ?, updated_at = ?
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

  // ---- Config Audit Logs ----

  private getRawDomainSnapshot(slug: string): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT * FROM domains WHERE slug = ?').get(slug) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: asString(row['id']),
      slug: asString(row['slug']),
      name: asString(row['name']),
      description: asString(row['description']),
      defaultCwd: asOptString(row['default_cwd']) ?? null,
      systemPrompt: asOptString(row['system_prompt']) ?? null,
      defaultBinding: parseJson<AgentBinding>(row['default_binding_json']) ?? null,
      allowedProviders: parseJson<string[]>(row['allowed_providers_json']) ?? null,
      envPassthrough: parseJson<string[]>(row['env_passthrough_json']) ?? null,
      policy: normalizeStoredDomainPolicy(parseJson<unknown>(row['policy_json'])) ?? null,
      isActive: asNumber(row['is_active']) === 1,
    };
  }

  private getRawLocalDomainOverrideSnapshot(slug: string): Record<string, unknown> | null {
    const row = this.db
      .prepare('SELECT * FROM local_domain_overrides WHERE domain_slug = ?')
      .get(slug) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      domainSlug: asString(row['domain_slug']),
      defaultCwd: asOptString(row['default_cwd']) ?? null,
      isActive: asNumber(row['is_active']) === 1,
    };
  }

  private getRawProviderSnapshot(id: string): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: asString(row['id']),
      name: asString(row['name']),
      kind: asString(row['kind']),
      baseUrl: asString(row['base_url']),
      apiKeyEnv: asOptString(row['api_key_env']) ?? null,
      secretRef: asOptString(row['secret_ref']) ?? null,
      defaultModel: asString(row['default_model']),
      models: parseJson<string[]>(row['models_json']) ?? [],
      enabled: asNumber(row['enabled']) === 1,
    };
  }

  private getRawSettingSnapshot(key: string): { readonly exists: boolean; readonly value: unknown } {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return { exists: false, value: null };
    return { exists: true, value: JSON.parse(row.value_json) as unknown };
  }

  getConfigEntitySnapshot(
    entityType: ConfigAuditEntityType,
    entityKey: string,
  ): { readonly exists: boolean; readonly value: unknown } {
    switch (entityType) {
      case 'domain': {
        const snap = this.getRawDomainSnapshot(entityKey);
        return snap ? { exists: true, value: snap } : { exists: false, value: null };
      }
      case 'local_domain_override': {
        const snap = this.getRawLocalDomainOverrideSnapshot(entityKey);
        return snap ? { exists: true, value: snap } : { exists: false, value: null };
      }
      case 'provider': {
        const snap = this.getRawProviderSnapshot(entityKey);
        return snap ? { exists: true, value: snap } : { exists: false, value: null };
      }
      case 'setting':
        return this.getRawSettingSnapshot(entityKey);
    }
  }

  applyConfigEntityRollbackState(
    entityType: ConfigAuditEntityType,
    entityKey: string,
    target: { readonly exists: boolean; readonly value: unknown },
  ): void {
    const now = nowIso();
    switch (entityType) {
      case 'domain': {
        if (!target.exists) {
          const existing = this.getDomainBySlug(entityKey);
          if (!existing) {
            return;
          }
          const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM domains').get() as {
            cnt: number;
          };
          if (asNumber(totalRow.cnt) <= 1) {
            throw new Error(
              `Cannot rollback creation of the last remaining domain '${entityKey}'.`,
            );
          }
          if (existing.isActive) {
            throw new Error(
              `Cannot rollback creation of active domain '${entityKey}'. Switch to another domain first.`,
            );
          }
          const counts = this.getDomainLinkedCounts(existing.id);
          if (counts.workSessions > 0 || counts.sessions > 0) {
            throw new Error(
              `Cannot rollback creation of domain '${entityKey}': it still has ${counts.workSessions} work session(s) and ${counts.sessions} session(s). Reassign or remove linked sessions first.`,
            );
          }
          this.db
            .prepare(`
              DELETE FROM session_tasks
              WHERE (scope_type = 'work_session' AND scope_id IN (SELECT id FROM work_sessions WHERE domain_id = ?))
                 OR (scope_type = 'main' AND scope_id IN (SELECT id FROM sessions WHERE domain_id = ?))
            `)
            .run(existing.id, existing.id);
          this.db
            .prepare('DELETE FROM local_domain_overrides WHERE domain_slug = ?')
            .run(existing.slug);
          this.db.prepare('DELETE FROM domains WHERE id = ?').run(existing.id);
          return;
        }
        const snap = target.value as Record<string, unknown>;
        const domainId = asOptString(snap['id']) ?? newId('dom');
        const slug = asOptString(snap['slug']) ?? entityKey;
        const name = asString(snap['name']);
        const description = typeof snap['description'] === 'string' ? snap['description'] : '';
        const defaultCwd = asOptString(snap['defaultCwd']) ?? null;
        const systemPrompt = asOptString(snap['systemPrompt']) ?? null;
        const defaultBinding =
          snap['defaultBinding'] !== null && snap['defaultBinding'] !== undefined
            ? JSON.stringify(snap['defaultBinding'])
            : null;
        const allowedProviders =
          snap['allowedProviders'] !== null && snap['allowedProviders'] !== undefined
            ? JSON.stringify(snap['allowedProviders'])
            : null;
        const envPassthrough =
          snap['envPassthrough'] !== null && snap['envPassthrough'] !== undefined
            ? JSON.stringify(snap['envPassthrough'])
            : null;
        const policy =
          snap['policy'] !== null && snap['policy'] !== undefined
            ? JSON.stringify(snap['policy'])
            : null;
        const isActive = snap['isActive'] ? 1 : 0;

        if (isActive === 1) {
          this.db.prepare('UPDATE domains SET is_active = 0 WHERE slug != ?').run(slug);
        }

        this.db
          .prepare(`
            INSERT INTO domains (
              id, slug, name, description, default_cwd, system_prompt,
              default_binding_json, allowed_providers_json, env_passthrough_json,
              policy_json, is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(slug) DO UPDATE SET
              name = excluded.name,
              description = excluded.description,
              default_cwd = excluded.default_cwd,
              system_prompt = excluded.system_prompt,
              default_binding_json = excluded.default_binding_json,
              allowed_providers_json = excluded.allowed_providers_json,
              env_passthrough_json = excluded.env_passthrough_json,
              policy_json = excluded.policy_json,
              is_active = excluded.is_active,
              updated_at = excluded.updated_at
          `)
          .run(
            domainId,
            slug,
            name,
            description,
            defaultCwd,
            systemPrompt,
            defaultBinding,
            allowedProviders,
            envPassthrough,
            policy,
            isActive,
            now,
            now,
          );
        return;
      }
      case 'local_domain_override': {
        if (!target.exists) {
          this.db
            .prepare('DELETE FROM local_domain_overrides WHERE domain_slug = ?')
            .run(entityKey);
          return;
        }
        const snap = target.value as Record<string, unknown>;
        const domainSlug = asOptString(snap['domainSlug']) ?? entityKey;
        const defaultCwd = asOptString(snap['defaultCwd']) ?? null;
        const isActive = snap['isActive'] ? 1 : 0;
        if (isActive === 1) {
          this.db
            .prepare('UPDATE local_domain_overrides SET is_active = 0 WHERE domain_slug != ?')
            .run(domainSlug);
        }
        this.db
          .prepare(`
            INSERT INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(domain_slug) DO UPDATE SET
              default_cwd = excluded.default_cwd,
              is_active = excluded.is_active,
              updated_at = excluded.updated_at
          `)
          .run(domainSlug, defaultCwd, isActive, now);
        return;
      }
      case 'provider': {
        if (!target.exists) {
          this.db.prepare('DELETE FROM providers WHERE id = ?').run(entityKey);
          return;
        }
        const snap = target.value as Record<string, unknown>;
        const id = asOptString(snap['id']) ?? entityKey;
        const name = asString(snap['name']);
        const kind = asString(snap['kind']);
        const baseUrl = asString(snap['baseUrl']);
        const apiKeyEnv = asOptString(snap['apiKeyEnv']) ?? null;
        const secretRef = asOptString(snap['secretRef']) ?? null;
        const defaultModel = asString(snap['defaultModel']);
        const models = Array.isArray(snap['models']) ? JSON.stringify(snap['models']) : '[]';
        const enabled = snap['enabled'] ? 1 : 0;
        this.db
          .prepare(`
            INSERT INTO providers (
              id, name, kind, base_url, api_key_env, secret_ref,
              default_model, models_json, enabled, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              kind = excluded.kind,
              base_url = excluded.base_url,
              api_key_env = excluded.api_key_env,
              secret_ref = excluded.secret_ref,
              default_model = excluded.default_model,
              models_json = excluded.models_json,
              enabled = excluded.enabled,
              updated_at = excluded.updated_at
          `)
          .run(
            id,
            name,
            kind,
            baseUrl,
            apiKeyEnv,
            secretRef,
            defaultModel,
            models,
            enabled,
            now,
            now,
          );
        return;
      }
      case 'setting': {
        if (!target.exists) {
          this.db.prepare('DELETE FROM settings WHERE key = ?').run(entityKey);
          return;
        }
        this.db
          .prepare(`
            INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
              value_json = excluded.value_json,
              updated_at = excluded.updated_at
          `)
          .run(entityKey, JSON.stringify(target.value), now);
        return;
      }
    }
  }

  /**
   * Reverts a `renameDomain(oldSlug, newSlug)` operation in place inside the caller's write
   * transaction without deleting the `domains` row, preserving the single/active domain
   * invariants and preventing `ON DELETE CASCADE` loss of linked sessions/delegations/logs.
   */
  rollbackDomainRenameInPlace(params: {
    readonly oldSlug: string;
    readonly newSlug: string;
    readonly targetDomain: Record<string, unknown>;
    readonly targetOverride?: Record<string, unknown> | null;
  }): void {
    const now = nowIso();
    const { oldSlug, newSlug, targetDomain, targetOverride } = params;
    const domainId = asOptString(targetDomain['id']);
    if (!domainId) {
      throw new Error(`Cannot rollback domain rename '${newSlug}' -> '${oldSlug}': missing domain id.`);
    }
    const existing = this.db.prepare('SELECT id FROM domains WHERE id = ?').get(domainId) as
      | { id: string }
      | undefined;
    if (!existing) {
      throw new Error(
        `Cannot rollback domain rename '${newSlug}' -> '${oldSlug}': domain id '${domainId}' no longer exists.`,
      );
    }

    const name = asString(targetDomain['name']);
    const description =
      typeof targetDomain['description'] === 'string' ? targetDomain['description'] : '';
    const defaultCwd = asOptString(targetDomain['defaultCwd']) ?? null;
    const systemPrompt = asOptString(targetDomain['systemPrompt']) ?? null;
    const defaultBinding =
      targetDomain['defaultBinding'] !== null && targetDomain['defaultBinding'] !== undefined
        ? JSON.stringify(targetDomain['defaultBinding'])
        : null;
    const allowedProviders =
      targetDomain['allowedProviders'] !== null && targetDomain['allowedProviders'] !== undefined
        ? JSON.stringify(targetDomain['allowedProviders'])
        : null;
    const envPassthrough =
      targetDomain['envPassthrough'] !== null && targetDomain['envPassthrough'] !== undefined
        ? JSON.stringify(targetDomain['envPassthrough'])
        : null;
    const policy =
      targetDomain['policy'] !== null && targetDomain['policy'] !== undefined
        ? JSON.stringify(targetDomain['policy'])
        : null;
    const isActive = targetDomain['isActive'] ? 1 : 0;

    if (isActive === 1) {
      this.db.prepare('UPDATE domains SET is_active = 0 WHERE id != ?').run(domainId);
    }

    this.db
      .prepare(`
        UPDATE domains
        SET slug = ?, name = ?, description = ?, default_cwd = ?, system_prompt = ?,
            default_binding_json = ?, allowed_providers_json = ?, env_passthrough_json = ?,
            policy_json = ?, is_active = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        oldSlug,
        name,
        description,
        defaultCwd,
        systemPrompt,
        defaultBinding,
        allowedProviders,
        envPassthrough,
        policy,
        isActive,
        now,
        domainId,
      );

    this.db.prepare('DELETE FROM local_domain_overrides WHERE domain_slug = ?').run(newSlug);
    if (targetOverride) {
      const ovCwd = asOptString(targetOverride['defaultCwd']) ?? null;
      const ovActive = targetOverride['isActive'] ? 1 : 0;
      if (ovActive === 1) {
        this.db
          .prepare('UPDATE local_domain_overrides SET is_active = 0 WHERE domain_slug != ?')
          .run(oldSlug);
      }
      this.db
        .prepare(`
          INSERT INTO local_domain_overrides (domain_slug, default_cwd, is_active, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(domain_slug) DO UPDATE SET
            default_cwd = excluded.default_cwd,
            is_active = excluded.is_active,
            updated_at = excluded.updated_at
        `)
        .run(oldSlug, ovCwd, ovActive, now);
    }

    this.db
      .prepare('UPDATE sync_entity_versions SET domain_slug = ? WHERE domain_slug = ?')
      .run(oldSlug, newSlug);
    this.db
      .prepare("DELETE FROM sync_entity_versions WHERE entity_type = 'domain' AND entity_id = ?")
      .run(oldSlug);
    this.db
      .prepare(
        "UPDATE sync_entity_versions SET entity_id = ?, domain_slug = ? WHERE entity_type = 'domain' AND entity_id = ?",
      )
      .run(oldSlug, oldSlug, newSlug);

    this.db
      .prepare('UPDATE sync_conflicts SET domain_slug = ? WHERE domain_slug = ?')
      .run(oldSlug, newSlug);
    this.db
      .prepare(
        "UPDATE sync_conflicts SET entity_id = ?, domain_slug = ? WHERE entity_type = 'domain' AND entity_id = ?",
      )
      .run(oldSlug, oldSlug, newSlug);
  }

  private mapConfigAuditRow(row: Record<string, unknown>): ConfigAuditEntry {
    const actor = asOptString(row['actor']);
    const reason = asOptString(row['reason']);
    const batchId = asOptString(row['batch_id']);
    const rollbackOfId = asOptString(row['rollback_of_id']);
    const summary = asOptString(row['summary']);
    const beforeJson = typeof row['before_json'] === 'string' ? row['before_json'] : null;
    const afterJson = typeof row['after_json'] === 'string' ? row['after_json'] : null;
    return {
      id: asString(row['id']),
      seq: asNumber(row['seq']),
      createdAt: asString(row['created_at']),
      entityType: asString(row['entity_type']) as ConfigAuditEntityType,
      entityKey: asString(row['entity_key']),
      action: asString(row['action']) as ConfigAuditAction,
      beforeJson,
      afterJson,
      source: asString(row['source']) as ConfigAuditSource,
      ...(actor !== undefined ? { actor } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(batchId !== undefined ? { batchId } : {}),
      ...(rollbackOfId !== undefined ? { rollbackOfId } : {}),
      ...(summary !== undefined ? { summary } : {}),
    };
  }

  private recordConfigAuditIfEnabled(input: {
    readonly entityType: ConfigAuditEntityType;
    readonly entityKey: string;
    readonly action: ConfigAuditAction;
    readonly before: { readonly exists: boolean; readonly value: unknown };
    readonly after: { readonly exists: boolean; readonly value: unknown };
  }): ConfigAuditEntry | undefined {
    const ctx = getConfigAuditContext();
    if (ctx?.suppress) {
      return undefined;
    }
    return this.insertConfigAuditLog({
      entityType: input.entityType,
      entityKey: input.entityKey,
      action: input.action,
      beforeJson: input.before.exists ? canonicalAuditJsonStringify(input.before.value) : null,
      afterJson: input.after.exists ? canonicalAuditJsonStringify(input.after.value) : null,
      source: ctx?.source ?? 'system',
      ...(ctx?.actor !== undefined ? { actor: ctx.actor } : {}),
      ...(ctx?.reason !== undefined ? { reason: ctx.reason } : {}),
      ...(ctx?.batchId !== undefined ? { batchId: ctx.batchId } : {}),
      ...(ctx?.rollbackOfId !== undefined ? { rollbackOfId: ctx.rollbackOfId } : {}),
      summary: buildConfigAuditSummary({
        entityType: input.entityType,
        entityKey: input.entityKey,
        action: input.action,
        before: input.before.exists ? input.before.value : null,
        after: input.after.exists ? input.after.value : null,
        ...(ctx?.rollbackOfId !== undefined ? { rollbackOfId: ctx.rollbackOfId } : {}),
      }),
    });
  }

  insertConfigAuditLog(input: {
    readonly entityType: ConfigAuditEntityType;
    readonly entityKey: string;
    readonly action: ConfigAuditAction;
    readonly beforeJson: string | null;
    readonly afterJson: string | null;
    readonly source: ConfigAuditSource;
    readonly actor?: string;
    readonly reason?: string;
    readonly batchId?: string;
    readonly rollbackOfId?: string;
    readonly summary?: string;
    readonly createdAt?: string;
  }): ConfigAuditEntry {
    return this.runInWriteTransaction(() => {
      const id = newId('aud');
      const createdAt = input.createdAt ?? nowIso();
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM config_audit_logs')
        .get() as { next_seq: number };
      const seq = asNumber(seqRow.next_seq);
      this.db
        .prepare(`
          INSERT INTO config_audit_logs (
            id, seq, created_at, entity_type, entity_key, action,
            before_json, after_json, source, actor, reason, batch_id, rollback_of_id, summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          seq,
          createdAt,
          input.entityType,
          input.entityKey,
          input.action,
          input.beforeJson,
          input.afterJson,
          input.source,
          input.actor ?? null,
          input.reason ?? null,
          input.batchId ?? null,
          input.rollbackOfId ?? null,
          input.summary ?? null,
        );
      return this.getConfigAuditLog(id)!;
    });
  }

  getConfigAuditLog(id: string): ConfigAuditEntry | undefined {
    const row = this.db
      .prepare('SELECT * FROM config_audit_logs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapConfigAuditRow(row) : undefined;
  }

  listConfigAuditLogs(filter: ConfigAuditFilter = {}): ConfigAuditEntry[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.entityType !== undefined) {
      conditions.push('entity_type = ?');
      params.push(filter.entityType);
    }
    if (filter.entityKey !== undefined) {
      conditions.push('entity_key = ?');
      params.push(filter.entityKey);
    }
    if (filter.action !== undefined) {
      conditions.push('action = ?');
      params.push(filter.action);
    }
    if (filter.source !== undefined) {
      conditions.push('source = ?');
      params.push(filter.source);
    }
    if (filter.batchId !== undefined) {
      conditions.push('batch_id = ?');
      params.push(filter.batchId);
    }
    if (filter.since !== undefined) {
      conditions.push('created_at >= ?');
      params.push(filter.since);
    }
    if (filter.until !== undefined) {
      conditions.push('created_at <= ?');
      params.push(filter.until);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitClause =
      filter.limit !== undefined && filter.limit > 0
        ? `LIMIT ${Math.floor(filter.limit)}`
        : filter.offset !== undefined && filter.offset > 0
          ? 'LIMIT -1'
          : '';
    const offsetClause =
      filter.offset !== undefined && filter.offset > 0
        ? `OFFSET ${Math.floor(filter.offset)}`
        : '';

    const sql = `
      SELECT * FROM config_audit_logs
      ${whereClause}
      ORDER BY seq DESC
      ${limitClause} ${offsetClause}
    `;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapConfigAuditRow(r));
  }

  listConfigAuditLogsByBatch(batchId: string): ConfigAuditEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM config_audit_logs WHERE batch_id = ? ORDER BY seq DESC')
      .all(batchId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapConfigAuditRow(r));
  }

  pruneConfigAuditLogs(options: ConfigAuditPruneOptions = {}): ConfigAuditPruneResult {
    return this.runInWriteTransaction(() => {
      const nowMs = options.nowMs ?? Date.now();
      let deleted = 0;

      if (options.keepDays !== undefined && options.keepDays >= 0) {
        const cutoffIso = new Date(nowMs - options.keepDays * 86_400_000).toISOString();
        const res = this.db
          .prepare('DELETE FROM config_audit_logs WHERE created_at < ?')
          .run(cutoffIso);
        deleted += Number(res.changes ?? 0);
      }

      if (options.keepCount !== undefined && options.keepCount >= 0) {
        const keep = Math.floor(options.keepCount);
        const res = this.db
          .prepare(`
            DELETE FROM config_audit_logs
            WHERE id NOT IN (
              SELECT id FROM config_audit_logs ORDER BY seq DESC LIMIT ?
            )
          `)
          .run(keep);
        deleted += Number(res.changes ?? 0);
      }

      const remainingRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM config_audit_logs')
        .get() as { cnt: number };
      return {
        deleted,
        remaining: asNumber(remainingRow.cnt),
      };
    });
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CapabilityActorRole, WriteResult } from '../../domain/capability-contracts.js';
import {
  encodeLedgerCursor,
  type LedgerEntityView,
  type LedgerEventRecord,
  type LedgerGetResult,
  type LedgerHistoryResult,
  type LedgerOperationLookupResult,
  type LedgerScopeRef,
} from '../../domain/capability-ledger.js';
import {
  isClaimableWriteIntentStatus,
  type CapabilityWriteIntent,
  type WriteIntentStatus,
  type WriteIntentTargetKind,
} from '../../domain/capability-writes.js';
import type { TrackerLinkRecord } from '../../domain/capability-tracker.js';
import { resolveOrcHome } from '../secrets/secret-store.js';

export const CAPABILITY_LEDGER_DB_FILENAME = 'capability-ledger.db';
export const CAPABILITY_LEDGER_SCHEMA_VERSION = 3;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_BUSY_RETRIES = 12;

export interface CapabilityLedgerStoreOptions {
  readonly orcHome?: string;
  readonly dbPath?: string;
  readonly busyTimeoutMs?: number;
  readonly advisoryMaxEventsPerEntity?: number;
  readonly advisoryRetentionDays?: number;
}

export interface LedgerRetentionMetadata {
  readonly policyVersion: number;
  readonly schemaVersion: number;
  readonly mode: 'append-only';
  readonly archiveStrategy: 'export-and-rotate';
  readonly advisoryMaxEventsPerEntity: number | null;
  readonly advisoryRetentionDays: number | null;
  readonly notes: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AppendLedgerEventInput {
  readonly domain: string;
  readonly bindingKey: string;
  readonly bindingVersion: string;
  readonly entity: string;
  readonly eventId: string;
  readonly operationId?: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly evidenceRef: string;
  readonly corrects?: string;
  readonly payloadDigest: string;
  readonly requestId: string;
  readonly sessionId?: string;
  readonly actorRole: CapabilityActorRole;
}

interface RawLedgerEventRow {
  readonly seq: number;
  readonly receipt: string;
  readonly domain: string;
  readonly binding_key: string;
  readonly binding_version: string;
  readonly entity: string;
  readonly event_id: string;
  readonly operation_id: string | null;
  readonly occurred_at: string;
  readonly recorded_at: string;
  readonly summary: string;
  readonly evidence_ref: string;
  readonly corrects_receipt: string | null;
  readonly payload_digest: string;
  readonly request_id: string;
  readonly session_id: string | null;
  readonly actor_role: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newReceiptId(): string {
  return `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const msg = err instanceof Error ? err.message : String(err);
  const code = 'code' in err ? String((err as { code?: unknown }).code) : '';
  return (
    code === 'ERR_SQLITE_ERROR' &&
    (/database is locked/iu.test(msg) || /SQLITE_BUSY/iu.test(msg))
  ) || /database is locked/iu.test(msg) || /SQLITE_BUSY/iu.test(msg);
}

export interface CreateWriteIntentInput {
  readonly domain: string;
  readonly bindingKey: string;
  readonly bindingVersion: string;
  readonly contract: string;
  readonly providerId: string;
  readonly targetKind: WriteIntentTargetKind;
  readonly operationId: string;
  readonly payloadDigest: string;
  readonly payloadJson: string;
  readonly redactedPreview: string;
  readonly destination: string;
  readonly requiredPermission: string;
  readonly requiredForCloseout: boolean;
  readonly workSessionId?: string;
  readonly sessionId?: string;
}

export type CreateOrReuseWriteIntentResult =
  | {
      readonly ok: true;
      readonly intent: CapabilityWriteIntent;
      readonly reused: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: 'digest_mismatch';
      readonly existing: CapabilityWriteIntent;
      readonly detail: string;
    };

export interface ListWriteIntentsFilter {
  readonly domain?: string;
  readonly workSessionId?: string;
  readonly status?: WriteIntentStatus;
  readonly statuses?: readonly WriteIntentStatus[];
  readonly targetKind?: WriteIntentTargetKind;
  readonly limit?: number;
}

export type ClaimWriteIntentResult =
  | { readonly claimed: true; readonly intent: CapabilityWriteIntent }
  | {
      readonly claimed: false;
      readonly reason: 'not_found' | 'already_claimed' | 'not_claimable';
      readonly intent?: CapabilityWriteIntent;
    };

export interface RecordWriteIntentOutcomePatch {
  readonly status: WriteIntentStatus;
  readonly receipt?: string;
  readonly revision?: string;
  readonly jobRef?: string;
  readonly correlationId?: string;
  readonly conflictCurrentRevision?: string;
  readonly lastError?: string | null;
}

interface RawWriteIntentRow {
  readonly intent_id: string;
  readonly domain: string;
  readonly binding_key: string;
  readonly binding_version: string;
  readonly contract: string;
  readonly provider_id: string;
  readonly target_kind: WriteIntentTargetKind;
  readonly operation_id: string;
  readonly payload_digest: string;
  readonly protected_payload_ref: string;
  readonly redacted_preview: string;
  readonly destination: string;
  readonly required_permission: string;
  readonly required_for_closeout: number;
  readonly work_session_id: string | null;
  readonly session_id: string | null;
  readonly authorization_ref: string | null;
  readonly approved_by: string | null;
  readonly approved_at: string | null;
  readonly auth_revoked_at: string | null;
  readonly status: WriteIntentStatus;
  readonly receipt: string | null;
  readonly revision: string | null;
  readonly job_ref: string | null;
  readonly correlation_id: string | null;
  readonly conflict_current_revision: string | null;
  readonly last_error: string | null;
  readonly claim_owner: string | null;
  readonly claim_lease_expires_at: string | null;
  readonly attempt_count: number;
  readonly created_at: string;
  readonly updated_at: string;
}

function newIntentId(): string {
  return `wint_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function newPayloadRef(): string {
  return `pload_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function toWriteIntentRecord(row: RawWriteIntentRow): CapabilityWriteIntent {
  return {
    intentId: String(row.intent_id),
    domain: String(row.domain),
    bindingKey: String(row.binding_key),
    bindingVersion: String(row.binding_version),
    contract: String(row.contract),
    providerId: String(row.provider_id),
    targetKind: row.target_kind,
    operationId: String(row.operation_id),
    payloadDigest: String(row.payload_digest),
    protectedPayloadRef: String(row.protected_payload_ref),
    redactedPreview: String(row.redacted_preview),
    destination: String(row.destination),
    requiredPermission: String(row.required_permission),
    requiredForCloseout: Number(row.required_for_closeout) !== 0,
    ...(row.work_session_id ? { workSessionId: String(row.work_session_id) } : {}),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    ...(row.authorization_ref ? { authorizationRef: String(row.authorization_ref) } : {}),
    ...(row.approved_by ? { approvedBy: String(row.approved_by) } : {}),
    ...(row.approved_at ? { approvedAt: String(row.approved_at) } : {}),
    ...(row.auth_revoked_at ? { authRevokedAt: String(row.auth_revoked_at) } : {}),
    status: row.status,
    ...(row.receipt ? { receipt: String(row.receipt) } : {}),
    ...(row.revision ? { revision: String(row.revision) } : {}),
    ...(row.job_ref ? { jobRef: String(row.job_ref) } : {}),
    ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
    ...(row.conflict_current_revision
      ? { conflictCurrentRevision: String(row.conflict_current_revision) }
      : {}),
    ...(row.last_error ? { lastError: String(row.last_error) } : {}),
    ...(row.claim_owner ? { claimOwner: String(row.claim_owner) } : {}),
    ...(row.claim_lease_expires_at
      ? { claimLeaseExpiresAt: String(row.claim_lease_expires_at) }
      : {}),
    attemptCount: Number(row.attempt_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export interface UpsertTrackerLinkInput {
  readonly domain: string;
  readonly bindingKey: string;
  readonly bindingVersion: string;
  readonly project: string;
  readonly externalRef: string;
  readonly scopedRef: string;
  readonly workSessionId: string;
  readonly sessionCode?: string;
  readonly attemptId: string;
  readonly machineId?: string;
  readonly title?: string;
  readonly lastKnownStatus?: string;
  readonly lastKnownRevision?: string;
  readonly lastSyncedAt?: string;
}

export interface ListTrackerLinksFilter {
  readonly domain?: string;
  readonly workSessionId?: string;
  readonly scopedRef?: string;
  readonly externalRef?: string;
  readonly limit?: number;
}

interface RawTrackerLinkRow {
  readonly link_id: string;
  readonly domain: string;
  readonly binding_key: string;
  readonly binding_version: string;
  readonly project: string;
  readonly external_ref: string;
  readonly scoped_ref: string;
  readonly work_session_id: string;
  readonly session_code: string | null;
  readonly attempt_id: string;
  readonly machine_id: string | null;
  readonly title: string | null;
  readonly last_known_status: string | null;
  readonly last_known_revision: string | null;
  readonly last_synced_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function newTrackerLinkId(): string {
  return `tlnk_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function toTrackerLinkRecord(row: RawTrackerLinkRow): TrackerLinkRecord {
  return {
    linkId: String(row.link_id),
    domain: String(row.domain),
    bindingKey: String(row.binding_key),
    bindingVersion: String(row.binding_version),
    project: String(row.project),
    externalRef: String(row.external_ref),
    scopedRef: String(row.scoped_ref),
    workSessionId: String(row.work_session_id),
    ...(row.session_code ? { sessionCode: String(row.session_code) } : {}),
    attemptId: String(row.attempt_id),
    ...(row.machine_id ? { machineId: String(row.machine_id) } : {}),
    ...(row.title ? { title: String(row.title) } : {}),
    ...(row.last_known_status ? { lastKnownStatus: String(row.last_known_status) } : {}),
    ...(row.last_known_revision ? { lastKnownRevision: String(row.last_known_revision) } : {}),
    ...(row.last_synced_at ? { lastSyncedAt: String(row.last_synced_at) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toEventRecord(row: RawLedgerEventRow): LedgerEventRecord {
  return {
    seq: Number(row.seq),
    receipt: String(row.receipt),
    entity: String(row.entity),
    eventId: String(row.event_id),
    occurredAt: String(row.occurred_at),
    recordedAt: String(row.recorded_at),
    summary: String(row.summary),
    evidenceRef: String(row.evidence_ref),
    ...(row.corrects_receipt ? { corrects: String(row.corrects_receipt) } : {}),
    payloadDigest: String(row.payload_digest),
    ...(row.operation_id ? { operationId: String(row.operation_id) } : {}),
  };
}

/**
 * Isolated, lazily-opened append-only SQLite store for `ledger/v1` events.
 * Stored at `<orcHome>/capability-ledger.db` (separate from `orc.db`) so zero-config
 * deployments never create or touch the database file.
 */
export class CapabilityLedgerStore {
  private readonly resolvedDbPath: string;
  private readonly busyTimeoutMs: number;
  private readonly advisoryMaxEventsPerEntity: number | null;
  private readonly advisoryRetentionDays: number | null;
  private db: DatabaseSync | undefined;

  constructor(options: CapabilityLedgerStoreOptions = {}) {
    if (options.dbPath === ':memory:') {
      this.resolvedDbPath = ':memory:';
    } else if (options.dbPath) {
      this.resolvedDbPath = options.dbPath;
    } else {
      this.resolvedDbPath = path.join(
        resolveOrcHome(options.orcHome),
        CAPABILITY_LEDGER_DB_FILENAME,
      );
    }
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    this.advisoryMaxEventsPerEntity = options.advisoryMaxEventsPerEntity ?? 100_000;
    this.advisoryRetentionDays = options.advisoryRetentionDays ?? null;
  }

  get dbPath(): string {
    return this.resolvedDbPath;
  }

  isOpen(): boolean {
    return this.db !== undefined;
  }

  private ensureDb(): DatabaseSync {
    if (this.db) return this.db;

    if (this.resolvedDbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.resolvedDbPath), { recursive: true, mode: 0o700 });
    }

    const db = new DatabaseSync(this.resolvedDbPath);
    db.exec('PRAGMA foreign_keys = ON;');
    if (this.resolvedDbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(this.busyTimeoutMs))};`);
      db.exec('PRAGMA synchronous = FULL;');
      db.exec('PRAGMA temp_store = MEMORY;');
    }

    this.migrate(db);
    this.db = db;
    return db;
  }

  private migrate(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ledger_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const currentRow = db
      .prepare('SELECT MAX(version) AS version FROM ledger_schema_migrations')
      .get() as { version: number | null } | undefined;
    const currentVersion = Number(currentRow?.version ?? 0);

    if (currentVersion < 1) {
      this.runImmediateTransaction(db, () => {
        const recheck = db
          .prepare('SELECT MAX(version) AS version FROM ledger_schema_migrations')
          .get() as { version: number | null } | undefined;
        if (Number(recheck?.version ?? 0) >= 1) return;

        db.exec(`
          CREATE TABLE IF NOT EXISTS ledger_retention_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            policy_version INTEGER NOT NULL,
            mode TEXT NOT NULL CHECK (mode = 'append-only'),
            archive_strategy TEXT NOT NULL,
            advisory_max_events_per_entity INTEGER,
            advisory_retention_days INTEGER,
            notes TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS ledger_events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            receipt TEXT NOT NULL UNIQUE,
            domain TEXT NOT NULL,
            binding_key TEXT NOT NULL,
            binding_version TEXT NOT NULL,
            entity TEXT NOT NULL,
            event_id TEXT NOT NULL,
            operation_id TEXT,
            occurred_at TEXT NOT NULL,
            recorded_at TEXT NOT NULL,
            summary TEXT NOT NULL,
            evidence_ref TEXT NOT NULL,
            corrects_receipt TEXT,
            payload_digest TEXT NOT NULL,
            request_id TEXT NOT NULL,
            session_id TEXT,
            actor_role TEXT NOT NULL,
            UNIQUE(domain, binding_key, event_id),
            UNIQUE(domain, binding_key, operation_id)
          );

          CREATE INDEX IF NOT EXISTS idx_ledger_events_scope_entity_seq
            ON ledger_events(domain, binding_key, entity, seq ASC);

          CREATE INDEX IF NOT EXISTS idx_ledger_events_corrects
            ON ledger_events(domain, binding_key, corrects_receipt)
            WHERE corrects_receipt IS NOT NULL;

          CREATE TRIGGER IF NOT EXISTS trg_ledger_events_no_update
          BEFORE UPDATE ON ledger_events
          BEGIN
            SELECT RAISE(ABORT, 'ledger_events is append-only: UPDATE is forbidden');
          END;

          CREATE TRIGGER IF NOT EXISTS trg_ledger_events_no_delete
          BEFORE DELETE ON ledger_events
          BEGIN
            SELECT RAISE(ABORT, 'ledger_events is append-only: DELETE is forbidden');
          END;
        `);

        const ts = nowIso();
        db.prepare(
          `
            INSERT OR IGNORE INTO ledger_retention_meta (
              id, policy_version, mode, archive_strategy,
              advisory_max_events_per_entity, advisory_retention_days,
              notes, created_at, updated_at
            ) VALUES (1, 1, 'append-only', 'export-and-rotate', ?, ?, ?, ?, ?)
          `,
        ).run(
          this.advisoryMaxEventsPerEntity,
          this.advisoryRetentionDays,
          'Isolated local ledger store. Events are immutable; corrections append new rows referencing earlier receipts. Compact only by exporting verified snapshots and rotating database files.',
          ts,
          ts,
        );

        db.prepare('INSERT INTO ledger_schema_migrations (version, applied_at) VALUES (?, ?)').run(
          1,
          ts,
        );
      });
    }

    if (currentVersion < 2) {
      this.runImmediateTransaction(db, () => {
        const recheck = db
          .prepare('SELECT MAX(version) AS version FROM ledger_schema_migrations')
          .get() as { version: number | null } | undefined;
        if (Number(recheck?.version ?? 0) >= 2) return;

        db.exec(`
          CREATE TABLE IF NOT EXISTS capability_protected_payloads (
            payload_ref TEXT PRIMARY KEY,
            domain TEXT NOT NULL,
            binding_key TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS capability_write_intents (
            intent_id TEXT PRIMARY KEY,
            domain TEXT NOT NULL,
            binding_key TEXT NOT NULL,
            binding_version TEXT NOT NULL,
            contract TEXT NOT NULL,
            provider_id TEXT NOT NULL,
            target_kind TEXT NOT NULL,
            operation_id TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            protected_payload_ref TEXT NOT NULL REFERENCES capability_protected_payloads(payload_ref),
            redacted_preview TEXT NOT NULL,
            destination TEXT NOT NULL,
            required_permission TEXT NOT NULL,
            required_for_closeout INTEGER NOT NULL DEFAULT 1,
            work_session_id TEXT,
            session_id TEXT,
            authorization_ref TEXT,
            approved_by TEXT,
            approved_at TEXT,
            auth_revoked_at TEXT,
            status TEXT NOT NULL,
            receipt TEXT,
            revision TEXT,
            job_ref TEXT,
            correlation_id TEXT,
            conflict_current_revision TEXT,
            last_error TEXT,
            claim_owner TEXT,
            claim_lease_expires_at TEXT,
            attempt_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(domain, binding_key, operation_id)
          );

          CREATE INDEX IF NOT EXISTS idx_capability_write_intents_status_lease
            ON capability_write_intents(status, claim_lease_expires_at);

          CREATE INDEX IF NOT EXISTS idx_capability_write_intents_work_session
            ON capability_write_intents(work_session_id, status);
        `);

        const ts = nowIso();
        db.prepare('INSERT INTO ledger_schema_migrations (version, applied_at) VALUES (?, ?)').run(
          2,
          ts,
        );
      });
    }

    if (currentVersion < 3) {
      this.runImmediateTransaction(db, () => {
        const recheck = db
          .prepare('SELECT MAX(version) AS version FROM ledger_schema_migrations')
          .get() as { version: number | null } | undefined;
        if (Number(recheck?.version ?? 0) >= 3) return;

        db.exec(`
          CREATE TABLE IF NOT EXISTS tracker_links (
            link_id TEXT PRIMARY KEY,
            domain TEXT NOT NULL,
            binding_key TEXT NOT NULL,
            binding_version TEXT NOT NULL,
            project TEXT NOT NULL,
            external_ref TEXT NOT NULL,
            scoped_ref TEXT NOT NULL,
            work_session_id TEXT NOT NULL,
            session_code TEXT,
            attempt_id TEXT NOT NULL,
            machine_id TEXT,
            title TEXT,
            last_known_status TEXT,
            last_known_revision TEXT,
            last_synced_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(domain, binding_key, external_ref, work_session_id, attempt_id)
          );

          CREATE INDEX IF NOT EXISTS idx_tracker_links_scoped_ref
            ON tracker_links(scoped_ref);

          CREATE INDEX IF NOT EXISTS idx_tracker_links_external_ref
            ON tracker_links(domain, binding_key, external_ref);

          CREATE INDEX IF NOT EXISTS idx_tracker_links_work_session
            ON tracker_links(work_session_id);
        `);

        const ts = nowIso();
        db.prepare('INSERT INTO ledger_schema_migrations (version, applied_at) VALUES (?, ?)').run(
          CAPABILITY_LEDGER_SCHEMA_VERSION,
          ts,
        );
      });
    }
  }

  private runImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
    let attempt = 0;
    while (true) {
      let inTx = false;
      try {
        db.exec('BEGIN IMMEDIATE;');
        inTx = true;
        const result = fn();
        db.exec('COMMIT;');
        inTx = false;
        return result;
      } catch (err) {
        if (inTx) {
          try {
            db.exec('ROLLBACK;');
          } catch {
            // Ignore rollback errors if transaction already ended
          }
        }
        if (isSqliteBusyError(err) && attempt < MAX_BUSY_RETRIES) {
          attempt += 1;
          continue;
        }
        throw err;
      }
    }
  }

  getRetentionMetadata(): LedgerRetentionMetadata {
    const db = this.ensureDb();
    const row = db
      .prepare(
        `
          SELECT policy_version, mode, archive_strategy,
                 advisory_max_events_per_entity, advisory_retention_days,
                 notes, created_at, updated_at
          FROM ledger_retention_meta
          WHERE id = 1
        `,
      )
      .get() as {
      policy_version: number;
      mode: 'append-only';
      archive_strategy: 'export-and-rotate';
      advisory_max_events_per_entity: number | null;
      advisory_retention_days: number | null;
      notes: string;
      created_at: string;
      updated_at: string;
    };

    const versionRow = db
      .prepare('SELECT MAX(version) AS version FROM ledger_schema_migrations')
      .get() as { version: number | null } | undefined;

    return {
      policyVersion: Number(row.policy_version),
      schemaVersion: Number(versionRow?.version ?? CAPABILITY_LEDGER_SCHEMA_VERSION),
      mode: row.mode,
      archiveStrategy: row.archive_strategy,
      advisoryMaxEventsPerEntity:
        row.advisory_max_events_per_entity === null
          ? null
          : Number(row.advisory_max_events_per_entity),
      advisoryRetentionDays:
        row.advisory_retention_days === null ? null : Number(row.advisory_retention_days),
      notes: String(row.notes),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getEntity(scope: LedgerScopeRef & { readonly entity: string }): LedgerGetResult {
    const db = this.ensureDb();
    const observedAt = nowIso();

    const countRow = db
      .prepare(
        `
          SELECT COUNT(*) AS cnt
          FROM ledger_events
          WHERE domain = ? AND binding_key = ? AND entity = ?
        `,
      )
      .get(scope.domain, scope.bindingKey, scope.entity) as { cnt: number } | undefined;
    const eventCount = Number(countRow?.cnt ?? 0);

    if (eventCount === 0) {
      return {
        ok: false,
        reason: 'missing',
        entity: scope.entity,
        observedAt,
        detail: `No events recorded for entity '${scope.entity}' in binding '${scope.bindingKey}'.`,
      };
    }

    const latest = db
      .prepare(
        `
          SELECT seq, receipt, domain, binding_key, binding_version, entity, event_id,
                 operation_id, occurred_at, recorded_at, summary, evidence_ref,
                 corrects_receipt, payload_digest, request_id, session_id, actor_role
          FROM ledger_events
          WHERE domain = ? AND binding_key = ? AND entity = ?
          ORDER BY seq DESC
          LIMIT 1
        `,
      )
      .get(scope.domain, scope.bindingKey, scope.entity) as RawLedgerEventRow | undefined;

    if (!latest) {
      return {
        ok: false,
        reason: 'missing',
        entity: scope.entity,
        observedAt,
      };
    }

    const view: LedgerEntityView = {
      entity: scope.entity,
      scope: {
        domain: scope.domain,
        bindingKey: scope.bindingKey,
        provider: scope.provider,
      },
      revision: String(latest.seq),
      eventCount,
      latestReceipt: String(latest.receipt),
      latestEventId: String(latest.event_id),
      latestOccurredAt: String(latest.occurred_at),
      latestRecordedAt: String(latest.recorded_at),
      latestSummary: String(latest.summary),
      latestEvidenceRef: String(latest.evidence_ref),
      ...(latest.corrects_receipt ? { latestCorrects: String(latest.corrects_receipt) } : {}),
      observedAt,
    };

    return {
      ok: true,
      entity: view,
      observedAt,
    };
  }

  getHistory(
    scope: LedgerScopeRef & {
      readonly entity: string;
      readonly afterSeq: number;
      readonly limit: number;
    },
  ): LedgerHistoryResult {
    const db = this.ensureDb();
    const observedAt = nowIso();

    const rows = db
      .prepare(
        `
          SELECT seq, receipt, domain, binding_key, binding_version, entity, event_id,
                 operation_id, occurred_at, recorded_at, summary, evidence_ref,
                 corrects_receipt, payload_digest, request_id, session_id, actor_role
          FROM ledger_events
          WHERE domain = ? AND binding_key = ? AND entity = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?
        `,
      )
      .all(
        scope.domain,
        scope.bindingKey,
        scope.entity,
        scope.afterSeq,
        scope.limit + 1,
      ) as unknown as RawLedgerEventRow[];

    const hasMore = rows.length > scope.limit;
    const pageRows = hasMore ? rows.slice(0, scope.limit) : rows;
    const events = pageRows.map(toEventRecord);
    const lastEvent = events[events.length - 1];
    const nextCursor =
      hasMore && lastEvent
        ? encodeLedgerCursor({
            domain: scope.domain,
            bindingKey: scope.bindingKey,
            entity: scope.entity,
            afterSeq: lastEvent.seq,
          })
        : undefined;

    return {
      ok: true,
      entity: scope.entity,
      scope: {
        domain: scope.domain,
        bindingKey: scope.bindingKey,
        provider: scope.provider,
      },
      events,
      ...(nextCursor ? { nextCursor } : {}),
      hasMore,
      observedAt,
    };
  }

  lookupByOperationId(scope: {
    readonly domain: string;
    readonly bindingKey: string;
    readonly operationId: string;
  }): LedgerOperationLookupResult {
    const db = this.ensureDb();
    const observedAt = nowIso();

    const row = db
      .prepare(
        `
          SELECT seq, receipt, domain, binding_key, binding_version, entity, event_id,
                 operation_id, occurred_at, recorded_at, summary, evidence_ref,
                 corrects_receipt, payload_digest, request_id, session_id, actor_role
          FROM ledger_events
          WHERE domain = ? AND binding_key = ? AND operation_id = ?
          LIMIT 1
        `,
      )
      .get(scope.domain, scope.bindingKey, scope.operationId) as RawLedgerEventRow | undefined;

    if (!row) {
      return {
        found: false,
        observedAt,
      };
    }

    const event = toEventRecord(row);
    return {
      found: true,
      receipt: event.receipt,
      revision: String(event.seq),
      payloadDigest: event.payloadDigest,
      event,
      observedAt,
    };
  }

  appendEvent(input: AppendLedgerEventInput): WriteResult {
    const db = this.ensureDb();

    return this.runImmediateTransaction(db, (): WriteResult => {
      // 1. Check operationId uniqueness within (domain, binding_key).
      if (input.operationId) {
        const existingByOp = db
          .prepare(
            `
              SELECT seq, receipt, entity, event_id, payload_digest
              FROM ledger_events
              WHERE domain = ? AND binding_key = ? AND operation_id = ?
              LIMIT 1
            `,
          )
          .get(input.domain, input.bindingKey, input.operationId) as
          | {
              seq: number;
              receipt: string;
              entity: string;
              event_id: string;
              payload_digest: string;
            }
          | undefined;

        if (existingByOp) {
          if (
            existingByOp.payload_digest === input.payloadDigest &&
            existingByOp.entity === input.entity &&
            existingByOp.event_id === input.eventId
          ) {
            return {
              state: 'applied',
              receipt: String(existingByOp.receipt),
              revision: String(existingByOp.seq),
            };
          }
          return {
            state: 'conflict',
            currentRevision: String(existingByOp.seq),
            detail: `Operation ID '${input.operationId}' already committed with a different payload digest.`,
          };
        }
      }

      // 2. Check eventId uniqueness within (domain, binding_key).
      const existingByEvent = db
        .prepare(
          `
            SELECT seq, receipt, entity, payload_digest
            FROM ledger_events
            WHERE domain = ? AND binding_key = ? AND event_id = ?
            LIMIT 1
          `,
        )
        .get(input.domain, input.bindingKey, input.eventId) as
        | {
            seq: number;
            receipt: string;
            entity: string;
            payload_digest: string;
          }
        | undefined;

      if (existingByEvent) {
        if (
          existingByEvent.payload_digest === input.payloadDigest &&
          existingByEvent.entity === input.entity
        ) {
          return {
            state: 'applied',
            receipt: String(existingByEvent.receipt),
            revision: String(existingByEvent.seq),
          };
        }
        return {
          state: 'conflict',
          currentRevision: String(existingByEvent.seq),
          detail: `Event ID '${input.eventId}' already committed with a different payload digest.`,
        };
      }

      // 3. Validate correction target receipt within the same (domain, binding_key, entity).
      if (input.corrects) {
        const target = db
          .prepare(
            `
              SELECT receipt
              FROM ledger_events
              WHERE domain = ? AND binding_key = ? AND entity = ? AND receipt = ?
              LIMIT 1
            `,
          )
          .get(input.domain, input.bindingKey, input.entity, input.corrects) as
          | { receipt: string }
          | undefined;

        if (!target) {
          return {
            state: 'rejected',
            reason: 'invalid',
            detail: `Correction target receipt '${input.corrects}' does not exist for entity '${input.entity}' in binding '${input.bindingKey}'.`,
          };
        }
      }

      // 4. Append new immutable event row.
      const receipt = newReceiptId();
      const recordedAt = nowIso();
      const info = db
        .prepare(
          `
            INSERT INTO ledger_events (
              receipt, domain, binding_key, binding_version, entity,
              event_id, operation_id, occurred_at, recorded_at,
              summary, evidence_ref, corrects_receipt, payload_digest,
              request_id, session_id, actor_role
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          receipt,
          input.domain,
          input.bindingKey,
          input.bindingVersion,
          input.entity,
          input.eventId,
          input.operationId ?? null,
          input.occurredAt,
          recordedAt,
          input.summary,
          input.evidenceRef,
          input.corrects ?? null,
          input.payloadDigest,
          input.requestId,
          input.sessionId ?? null,
          input.actorRole,
        );

      return {
        state: 'applied',
        receipt,
        revision: String(info.lastInsertRowid),
      };
    });
  }

  // ---- Stage 3: Durable Write Intents & Cross-Process Claiming ----

  createOrReuseWriteIntent(input: CreateWriteIntentInput): CreateOrReuseWriteIntentResult {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): CreateOrReuseWriteIntentResult => {
      const existingRow = db
        .prepare(
          `
            SELECT * FROM capability_write_intents
            WHERE domain = ? AND binding_key = ? AND operation_id = ?
            LIMIT 1
          `,
        )
        .get(input.domain, input.bindingKey, input.operationId) as RawWriteIntentRow | undefined;

      if (existingRow) {
        const existing = toWriteIntentRecord(existingRow);
        if (
          existing.payloadDigest === input.payloadDigest &&
          existing.targetKind === input.targetKind
        ) {
          return { ok: true, intent: existing, reused: true };
        }
        return {
          ok: false,
          reason: 'digest_mismatch',
          existing,
          detail: `Operation ID '${input.operationId}' already exists in (${input.domain}, ${input.bindingKey}) with a different payload digest.`,
        };
      }

      const intentId = newIntentId();
      const payloadRef = newPayloadRef();
      const ts = nowIso();

      db.prepare(
        `
          INSERT INTO capability_protected_payloads (
            payload_ref, domain, binding_key, payload_digest, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `,
      ).run(
        payloadRef,
        input.domain,
        input.bindingKey,
        input.payloadDigest,
        input.payloadJson,
        ts,
      );

      db.prepare(
        `
          INSERT INTO capability_write_intents (
            intent_id, domain, binding_key, binding_version, contract, provider_id,
            target_kind, operation_id, payload_digest, protected_payload_ref,
            redacted_preview, destination, required_permission, required_for_closeout,
            work_session_id, session_id, status, attempt_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', 0, ?, ?)
        `,
      ).run(
        intentId,
        input.domain,
        input.bindingKey,
        input.bindingVersion,
        input.contract,
        input.providerId,
        input.targetKind,
        input.operationId,
        input.payloadDigest,
        payloadRef,
        input.redactedPreview,
        input.destination,
        input.requiredPermission,
        input.requiredForCloseout ? 1 : 0,
        input.workSessionId ?? null,
        input.sessionId ?? null,
        ts,
        ts,
      );

      const inserted = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ?')
        .get(intentId) as unknown as RawWriteIntentRow;
      return {
        ok: true,
        intent: toWriteIntentRecord(inserted),
        reused: false,
      };
    });
  }

  getWriteIntent(intentId: string): CapabilityWriteIntent | undefined {
    const db = this.ensureDb();
    const row = db
      .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ? LIMIT 1')
      .get(intentId) as RawWriteIntentRow | undefined;
    return row ? toWriteIntentRecord(row) : undefined;
  }

  getWriteIntentByOperationId(
    domain: string,
    bindingKey: string,
    operationId: string,
  ): CapabilityWriteIntent | undefined {
    const db = this.ensureDb();
    const row = db
      .prepare(
        `
          SELECT * FROM capability_write_intents
          WHERE domain = ? AND binding_key = ? AND operation_id = ?
          LIMIT 1
        `,
      )
      .get(domain, bindingKey, operationId) as RawWriteIntentRow | undefined;
    return row ? toWriteIntentRecord(row) : undefined;
  }

  listWriteIntents(filter: ListWriteIntentsFilter = {}): readonly CapabilityWriteIntent[] {
    const db = this.ensureDb();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.domain?.trim()) {
      clauses.push('domain = ?');
      params.push(filter.domain.trim().toLowerCase());
    }
    if (filter.workSessionId?.trim()) {
      clauses.push('work_session_id = ?');
      params.push(filter.workSessionId.trim());
    }
    if (filter.targetKind) {
      clauses.push('target_kind = ?');
      params.push(filter.targetKind);
    }
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    } else if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 200)));
    const rows = db
      .prepare(
        `
          SELECT * FROM capability_write_intents
          ${where}
          ORDER BY created_at ASC, intent_id ASC
          LIMIT ?
        `,
      )
      .all(...params, limit) as unknown as RawWriteIntentRow[];

    return rows.map(toWriteIntentRecord);
  }

  getProtectedPayload(payloadRef: string): string | undefined {
    const db = this.ensureDb();
    const row = db
      .prepare('SELECT payload_json FROM capability_protected_payloads WHERE payload_ref = ? LIMIT 1')
      .get(payloadRef) as { payload_json: string } | undefined;
    return row ? String(row.payload_json) : undefined;
  }

  approveWriteIntent(
    intentId: string,
    approval: {
      readonly authorizationRef: string;
      readonly approvedBy: string;
    },
  ): CapabilityWriteIntent {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): CapabilityWriteIntent => {
      const row = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ? LIMIT 1')
        .get(intentId) as RawWriteIntentRow | undefined;
      if (!row) {
        throw new Error(`Write intent '${intentId}' not found.`);
      }
      if (row.auth_revoked_at) {
        throw new Error(`Write intent '${intentId}' authorization was revoked.`);
      }
      if (row.status === 'approved' && row.authorization_ref === approval.authorizationRef) {
        return toWriteIntentRecord(row);
      }
      if (row.status !== 'prepared') {
        throw new Error(
          `Write intent '${intentId}' cannot be approved from status '${row.status}'.`,
        );
      }
      const ts = nowIso();
      db.prepare(
        `
          UPDATE capability_write_intents
          SET status = 'approved',
              authorization_ref = ?,
              approved_by = ?,
              approved_at = ?,
              updated_at = ?
          WHERE intent_id = ?
        `,
      ).run(approval.authorizationRef, approval.approvedBy, ts, ts, intentId);
      const updated = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ?')
        .get(intentId) as unknown as RawWriteIntentRow;
      return toWriteIntentRecord(updated);
    });
  }

  revokeWriteIntentAuthorization(intentId: string, reason?: string): CapabilityWriteIntent {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): CapabilityWriteIntent => {
      const row = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ? LIMIT 1')
        .get(intentId) as RawWriteIntentRow | undefined;
      if (!row) {
        throw new Error(`Write intent '${intentId}' not found.`);
      }
      const ts = nowIso();
      const nextStatus: WriteIntentStatus =
        row.status === 'prepared' || row.status === 'approved' ? 'rejected' : row.status;
      const errText = reason?.trim() || 'Authorization revoked';
      db.prepare(
        `
          UPDATE capability_write_intents
          SET auth_revoked_at = COALESCE(auth_revoked_at, ?),
              status = ?,
              last_error = ?,
              claim_owner = NULL,
              claim_lease_expires_at = NULL,
              updated_at = ?
          WHERE intent_id = ?
        `,
      ).run(ts, nextStatus, errText, ts, intentId);
      const updated = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ?')
        .get(intentId) as unknown as RawWriteIntentRow;
      return toWriteIntentRecord(updated);
    });
  }

  /**
   * Cancels undispatched (`prepared`/`approved`) intents for a cancelled session while
   * keeping already-dispatched/pending/applied intents intact so observed outcomes are
   * always recorded even after session cancellation.
   */
  cancelSessionWriteIntents(
    workSessionId: string,
    reason = 'Session cancelled before dispatch',
  ): readonly CapabilityWriteIntent[] {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): readonly CapabilityWriteIntent[] => {
      const ts = nowIso();
      db.prepare(
        `
          UPDATE capability_write_intents
          SET status = 'cancelled',
              last_error = ?,
              claim_owner = NULL,
              claim_lease_expires_at = NULL,
              updated_at = ?
          WHERE work_session_id = ?
            AND status IN ('prepared', 'approved')
        `,
      ).run(reason, ts, workSessionId);
      const rows = db
        .prepare(
          'SELECT * FROM capability_write_intents WHERE work_session_id = ? ORDER BY created_at ASC',
        )
        .all(workSessionId) as unknown as RawWriteIntentRow[];
      return rows.map(toWriteIntentRecord);
    });
  }

  claimWriteIntentAtomically(
    intentId: string,
    workerId: string,
    leaseMs: number,
    nowMs = Date.now(),
  ): ClaimWriteIntentResult {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): ClaimWriteIntentResult => {
      const row = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ? LIMIT 1')
        .get(intentId) as RawWriteIntentRow | undefined;
      if (!row) {
        return { claimed: false, reason: 'not_found' };
      }
      const intent = toWriteIntentRecord(row);
      if (!isClaimableWriteIntentStatus(intent.status)) {
        return { claimed: false, reason: 'not_claimable', intent };
      }

      const nowIsoStr = new Date(nowMs).toISOString();
      const leaseExpired =
        !row.claim_lease_expires_at || Date.parse(row.claim_lease_expires_at) <= nowMs;
      if (row.claim_owner && row.claim_owner !== workerId && !leaseExpired) {
        return { claimed: false, reason: 'already_claimed', intent };
      }

      const expiresAt = new Date(nowMs + Math.max(100, leaseMs)).toISOString();
      db.prepare(
        `
          UPDATE capability_write_intents
          SET claim_owner = ?,
              claim_lease_expires_at = ?,
              updated_at = ?
          WHERE intent_id = ?
        `,
      ).run(workerId, expiresAt, nowIsoStr, intentId);

      const updated = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ?')
        .get(intentId) as unknown as RawWriteIntentRow;
      return { claimed: true, intent: toWriteIntentRecord(updated) };
    });
  }

  markWriteIntentDispatched(
    intentId: string,
    workerId: string,
    correlationId: string,
  ): CapabilityWriteIntent {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): CapabilityWriteIntent => {
      const row = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ? LIMIT 1')
        .get(intentId) as RawWriteIntentRow | undefined;
      if (!row) {
        throw new Error(`Write intent '${intentId}' not found.`);
      }
      if (row.claim_owner && row.claim_owner !== workerId) {
        throw new Error(
          `Write intent '${intentId}' is claimed by '${row.claim_owner}', not '${workerId}'.`,
        );
      }
      const ts = nowIso();
      db.prepare(
        `
          UPDATE capability_write_intents
          SET status = 'dispatched',
              correlation_id = ?,
              attempt_count = attempt_count + 1,
              updated_at = ?
          WHERE intent_id = ?
        `,
      ).run(correlationId, ts, intentId);
      const updated = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ?')
        .get(intentId) as unknown as RawWriteIntentRow;
      return toWriteIntentRecord(updated);
    });
  }

  recordWriteIntentOutcome(
    intentId: string,
    workerId: string,
    patch: RecordWriteIntentOutcomePatch,
  ): CapabilityWriteIntent {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): CapabilityWriteIntent => {
      const row = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ? LIMIT 1')
        .get(intentId) as RawWriteIntentRow | undefined;
      if (!row) {
        throw new Error(`Write intent '${intentId}' not found.`);
      }
      if (row.claim_owner && row.claim_owner !== workerId) {
        throw new Error(
          `Write intent '${intentId}' is claimed by '${row.claim_owner}', not '${workerId}'.`,
        );
      }
      const ts = nowIso();
      const nextLastError =
        patch.lastError === null
          ? null
          : patch.lastError !== undefined
            ? patch.lastError
            : row.last_error;
      db.prepare(
        `
          UPDATE capability_write_intents
          SET status = ?,
              receipt = COALESCE(?, receipt),
              revision = COALESCE(?, revision),
              job_ref = COALESCE(?, job_ref),
              correlation_id = COALESCE(?, correlation_id),
              conflict_current_revision = COALESCE(?, conflict_current_revision),
              last_error = ?,
              claim_owner = NULL,
              claim_lease_expires_at = NULL,
              updated_at = ?
          WHERE intent_id = ?
        `,
      ).run(
        patch.status,
        patch.receipt ?? null,
        patch.revision ?? null,
        patch.jobRef ?? null,
        patch.correlationId ?? null,
        patch.conflictCurrentRevision ?? null,
        nextLastError,
        ts,
        intentId,
      );
      const updated = db
        .prepare('SELECT * FROM capability_write_intents WHERE intent_id = ?')
        .get(intentId) as unknown as RawWriteIntentRow;
      return toWriteIntentRecord(updated);
    });
  }

  releaseWriteIntentClaim(intentId: string, workerId: string): void {
    const db = this.ensureDb();
    this.runImmediateTransaction(db, () => {
      const ts = nowIso();
      db.prepare(
        `
          UPDATE capability_write_intents
          SET claim_owner = NULL,
              claim_lease_expires_at = NULL,
              updated_at = ?
          WHERE intent_id = ? AND claim_owner = ?
        `,
      ).run(ts, intentId, workerId);
    });
  }

  // ---- Stage 4: Many-to-One External Tracker Links ----

  upsertTrackerLink(input: UpsertTrackerLinkInput): TrackerLinkRecord {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): TrackerLinkRecord => {
      const existing = db
        .prepare(
          `
            SELECT * FROM tracker_links
            WHERE domain = ? AND binding_key = ? AND external_ref = ?
              AND work_session_id = ? AND attempt_id = ?
            LIMIT 1
          `,
        )
        .get(
          input.domain,
          input.bindingKey,
          input.externalRef,
          input.workSessionId,
          input.attemptId,
        ) as unknown as RawTrackerLinkRow | undefined;

      const ts = nowIso();
      if (existing) {
        db.prepare(
          `
            UPDATE tracker_links
            SET binding_version = ?,
                scoped_ref = ?,
                session_code = COALESCE(?, session_code),
                machine_id = COALESCE(?, machine_id),
                title = COALESCE(?, title),
                last_known_status = COALESCE(?, last_known_status),
                last_known_revision = COALESCE(?, last_known_revision),
                last_synced_at = COALESCE(?, last_synced_at),
                updated_at = ?
            WHERE link_id = ?
          `,
        ).run(
          input.bindingVersion,
          input.scopedRef,
          input.sessionCode ?? null,
          input.machineId ?? null,
          input.title ?? null,
          input.lastKnownStatus ?? null,
          input.lastKnownRevision ?? null,
          input.lastSyncedAt ?? null,
          ts,
          existing.link_id,
        );
        const updated = db
          .prepare('SELECT * FROM tracker_links WHERE link_id = ?')
          .get(existing.link_id) as unknown as RawTrackerLinkRow;
        return toTrackerLinkRecord(updated);
      }

      const linkId = newTrackerLinkId();
      db.prepare(
        `
          INSERT INTO tracker_links (
            link_id, domain, binding_key, binding_version, project,
            external_ref, scoped_ref, work_session_id, session_code,
            attempt_id, machine_id, title, last_known_status,
            last_known_revision, last_synced_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      ).run(
        linkId,
        input.domain,
        input.bindingKey,
        input.bindingVersion,
        input.project,
        input.externalRef,
        input.scopedRef,
        input.workSessionId,
        input.sessionCode ?? null,
        input.attemptId,
        input.machineId ?? null,
        input.title ?? null,
        input.lastKnownStatus ?? null,
        input.lastKnownRevision ?? null,
        input.lastSyncedAt ?? ts,
        ts,
        ts,
      );
      const inserted = db
        .prepare('SELECT * FROM tracker_links WHERE link_id = ?')
        .get(linkId) as unknown as RawTrackerLinkRow;
      return toTrackerLinkRecord(inserted);
    });
  }

  listTrackerLinks(filter: ListTrackerLinksFilter = {}): readonly TrackerLinkRecord[] {
    const db = this.ensureDb();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.domain?.trim()) {
      clauses.push('domain = ?');
      params.push(filter.domain.trim().toLowerCase());
    }
    if (filter.workSessionId?.trim()) {
      clauses.push('work_session_id = ?');
      params.push(filter.workSessionId.trim());
    }
    if (filter.scopedRef?.trim()) {
      clauses.push('scoped_ref = ?');
      params.push(filter.scopedRef.trim());
    }
    if (filter.externalRef?.trim()) {
      clauses.push('external_ref = ?');
      params.push(filter.externalRef.trim());
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 200)));
    const rows = db
      .prepare(
        `
          SELECT * FROM tracker_links
          ${where}
          ORDER BY created_at ASC, link_id ASC
          LIMIT ?
        `,
      )
      .all(...params, limit) as unknown as RawTrackerLinkRow[];
    return rows.map(toTrackerLinkRecord);
  }

  syncTrackerLinksStatus(input: {
    readonly domain: string;
    readonly bindingKey: string;
    readonly externalRef: string;
    readonly status: string;
    readonly revision: string;
    readonly title?: string;
    readonly syncedAt?: string;
  }): readonly TrackerLinkRecord[] {
    const db = this.ensureDb();
    return this.runImmediateTransaction(db, (): readonly TrackerLinkRecord[] => {
      const ts = input.syncedAt ?? nowIso();
      db.prepare(
        `
          UPDATE tracker_links
          SET last_known_status = ?,
              last_known_revision = ?,
              title = COALESCE(?, title),
              last_synced_at = ?,
              updated_at = ?
          WHERE domain = ? AND binding_key = ? AND external_ref = ?
        `,
      ).run(
        input.status,
        input.revision,
        input.title ?? null,
        ts,
        ts,
        input.domain,
        input.bindingKey,
        input.externalRef,
      );
      const rows = db
        .prepare(
          `
            SELECT * FROM tracker_links
            WHERE domain = ? AND binding_key = ? AND external_ref = ?
            ORDER BY created_at ASC
          `,
        )
        .all(input.domain, input.bindingKey, input.externalRef) as unknown as RawTrackerLinkRow[];
      return rows.map(toTrackerLinkRecord);
    });
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } finally {
      this.db = undefined;
    }
  }
}

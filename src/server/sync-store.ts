import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  canonicalJsonStringify,
  DEFAULT_SYNC_CHANGES_LIMIT,
  MAX_SYNC_CHANGES_LIMIT,
  normalizeSyncDomainScopeList,
  SYNC_DEVICE_TOKEN_PREFIX,
  validateSyncPushChange,
  type SyncAcceptedChange,
  type SyncChange,
  type SyncChangesResponse,
  type SyncConflict,
  type SyncDeviceInfo,
  type SyncDeviceRegisterResponse,
  type SyncEntityPayload,
  type SyncEntityType,
  type SyncOp,
  type SyncPushChange,
  type SyncPushResponse,
} from '../domain/sync.js';

const DEVICE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const MAX_DEVICE_NAME_CHARS = 128;

export interface SyncStoreOptions {
  /** Explicit SQLite file path (or `':memory:'` for in-memory tests). */
  readonly dbPath?: string;
  /** Data directory containing `orc-sync.db` (ignored when `dbPath` is provided). */
  readonly dataDir?: string;
}

export interface RegisterSyncDeviceInput {
  readonly deviceId?: string;
  readonly deviceName: string;
}

export interface ListSyncChangesOptions {
  readonly since?: number;
  readonly domains?: readonly string[];
  readonly excludeDomains?: readonly string[];
  readonly limit?: number;
}

export interface SyncEntityRecord {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly version: number;
  readonly payload?: SyncEntityPayload | null;
  readonly deletedAt?: string;
  readonly updatedAt: string;
  readonly updatedByDeviceId: string;
}

interface DeviceRow {
  readonly id: string;
  readonly name: string;
  readonly token_hash: string;
  readonly created_at: string;
  readonly last_seen_at: string;
}

interface EntityRow {
  readonly entity_type: string;
  readonly entity_id: string;
  readonly domain_slug: string | null;
  readonly version: number;
  readonly payload_json: string | null;
  readonly deleted_at: string | null;
  readonly updated_at: string;
  readonly updated_by_device_id: string;
}

interface ChangelogRow {
  readonly seq: number;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly domain_slug: string | null;
  readonly version: number;
  readonly op: string;
  readonly payload_json: string | null;
  readonly device_id: string;
  readonly created_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newDeviceId(): string {
  return `dev_${crypto.randomUUID().replace(/-/gu, '').slice(0, 12)}`;
}

export function hashSyncToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateSyncDeviceToken(): string {
  return `${SYNC_DEVICE_TOKEN_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
}

export function resolveSyncServerDbPath(options: SyncStoreOptions = {}): string {
  if (options.dbPath) {
    return options.dbPath === ':memory:' ? ':memory:' : path.resolve(options.dbPath);
  }
  const baseDir = options.dataDir
    ? path.resolve(options.dataDir)
    : path.join(os.homedir(), '.orc-server');
  return path.join(baseDir, 'orc-sync.db');
}

function parseStoredPayload(raw: string | null): SyncEntityPayload | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as SyncEntityPayload)
      : null;
  } catch {
    return null;
  }
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, 'utf8');
  const bBuf = Buffer.from(bHex, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

/**
 * Lightweight SQLite-backed store (`node:sqlite` + WAL) for `orc server` Tier 1 sync.
 * Persists only SHA-256 hashes of device tokens and maintains an append-only
 * `sync_changelog` alongside optimistic-locked `sync_entities`.
 */
export class SyncStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(options: SyncStoreOptions = {}) {
    this.dbPath = resolveSyncServerDbPath(options);
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sync_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_entities (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        domain_slug TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT,
        deleted_at TEXT,
        updated_at TEXT NOT NULL,
        updated_by_device_id TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_entities_domain
        ON sync_entities (domain_slug);

      CREATE TABLE IF NOT EXISTS sync_changelog (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        domain_slug TEXT,
        version INTEGER NOT NULL,
        op TEXT NOT NULL,
        payload_json TEXT,
        device_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sync_changelog_domain_seq
        ON sync_changelog (domain_slug, seq);
    `);
  }

  /**
   * Registers a device (or rotates the token for an existing `deviceId`) and stores
   * ONLY the SHA-256 hash of the issued Bearer token.
   */
  registerDevice(input: RegisterSyncDeviceInput): SyncDeviceRegisterResponse {
    const deviceName = typeof input.deviceName === 'string' ? input.deviceName.trim() : '';
    if (!deviceName) {
      throw new Error('deviceName must be a non-empty string.');
    }
    if (deviceName.length > MAX_DEVICE_NAME_CHARS) {
      throw new Error(`deviceName exceeds ${MAX_DEVICE_NAME_CHARS} characters.`);
    }

    let deviceId: string;
    if (input.deviceId !== undefined && input.deviceId.trim().length > 0) {
      deviceId = input.deviceId.trim();
      if (!DEVICE_ID_PATTERN.test(deviceId)) {
        throw new Error(
          `Invalid deviceId '${deviceId}'. Expected 1–64 chars matching [a-zA-Z0-9._-].`,
        );
      }
    } else {
      deviceId = newDeviceId();
    }

    const token = generateSyncDeviceToken();
    const tokenHash = hashSyncToken(token);
    const now = nowIso();

    this.db
      .prepare(
        `INSERT INTO sync_devices (id, name, token_hash, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           token_hash = excluded.token_hash,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(deviceId, deviceName, tokenHash, now, now);

    const row = this.db
      .prepare('SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices WHERE id = ?')
      .get(deviceId) as DeviceRow | undefined;

    return {
      deviceId,
      deviceName,
      token,
      createdAt: row?.created_at ?? now,
    };
  }

  /**
   * Verifies a Bearer device token against its stored SHA-256 hash and updates `last_seen_at`.
   */
  verifyDeviceToken(token: string): SyncDeviceInfo | undefined {
    const trimmed = token.trim();
    if (!trimmed) return undefined;

    const tokenHash = hashSyncToken(trimmed);
    const row = this.db
      .prepare(
        'SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices WHERE token_hash = ?',
      )
      .get(tokenHash) as DeviceRow | undefined;

    if (!row || !timingSafeHexEqual(row.token_hash, tokenHash)) {
      return undefined;
    }

    const now = nowIso();
    this.db.prepare('UPDATE sync_devices SET last_seen_at = ? WHERE id = ?').run(now, row.id);

    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: now,
    };
  }

  getDevice(deviceId: string): SyncDeviceInfo | undefined {
    const row = this.db
      .prepare('SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices WHERE id = ?')
      .get(deviceId) as DeviceRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  listDevices(): SyncDeviceInfo[] {
    const rows = this.db
      .prepare(
        'SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices ORDER BY created_at ASC',
      )
      .all() as unknown as DeviceRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    }));
  }

  revokeDevice(deviceId: string): boolean {
    const res = this.db.prepare('DELETE FROM sync_devices WHERE id = ?').run(deviceId);
    return Number(res.changes ?? 0) > 0;
  }

  getLatestSeq(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM sync_changelog')
      .get() as { readonly latest_seq?: number | bigint } | undefined;
    return Number(row?.latest_seq ?? 0);
  }

  getEntity(entityType: SyncEntityType, entityId: string): SyncEntityRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
         FROM sync_entities
         WHERE entity_type = ? AND entity_id = ?`,
      )
      .get(entityType, entityId) as EntityRow | undefined;
    if (!row) return undefined;
    return {
      entityType: row.entity_type as SyncEntityType,
      entityId: row.entity_id,
      ...(row.domain_slug ? { domainSlug: row.domain_slug } : {}),
      version: Number(row.version),
      payload: parseStoredPayload(row.payload_json),
      ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
      updatedAt: row.updated_at,
      updatedByDeviceId: row.updated_by_device_id,
    };
  }

  /**
   * Cursor-based incremental changelog query.
   * Global entities (`domain_slug IS NULL`, i.e. `provider` and `setting`) always pass
   * domain filters; domain-scoped entities respect both `domains` allowlist and
   * `excludeDomains` denylist (with `excludeDomains` taking precedence).
   */
  listChanges(options: ListSyncChangesOptions = {}): SyncChangesResponse {
    const rawSince = options.since ?? 0;
    const since = Number.isSafeInteger(rawSince) && rawSince >= 0 ? rawSince : 0;

    const rawLimit = options.limit ?? DEFAULT_SYNC_CHANGES_LIMIT;
    const limit = Math.max(
      1,
      Math.min(
        MAX_SYNC_CHANGES_LIMIT,
        Number.isFinite(rawLimit) ? Math.floor(rawLimit) : DEFAULT_SYNC_CHANGES_LIMIT,
      ),
    );

    const domains = options.domains ? normalizeSyncDomainScopeList(options.domains) : [];
    const excludeDomains = options.excludeDomains
      ? normalizeSyncDomainScopeList(options.excludeDomains)
      : [];

    const conditions: string[] = ['seq > ?'];
    const params: (string | number)[] = [since];

    if (domains.length > 0) {
      const placeholders = domains.map(() => '?').join(', ');
      conditions.push(`(domain_slug IS NULL OR domain_slug IN (${placeholders}))`);
      params.push(...domains);
    }

    if (excludeDomains.length > 0) {
      const placeholders = excludeDomains.map(() => '?').join(', ');
      conditions.push(`(domain_slug IS NULL OR domain_slug NOT IN (${placeholders}))`);
      params.push(...excludeDomains);
    }

    params.push(limit + 1);

    const sql = `
      SELECT seq, entity_type, entity_id, domain_slug, version, op, payload_json, device_id, created_at
      FROM sync_changelog
      WHERE ${conditions.join(' AND ')}
      ORDER BY seq ASC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params) as unknown as ChangelogRow[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const latestSeq = this.getLatestSeq();

    const changes: SyncChange[] = pageRows.map((row) => ({
      seq: Number(row.seq),
      entityType: row.entity_type as SyncEntityType,
      entityId: row.entity_id,
      ...(row.domain_slug ? { domainSlug: row.domain_slug } : {}),
      version: Number(row.version),
      op: row.op as SyncOp,
      payload: row.op === 'delete' ? null : parseStoredPayload(row.payload_json),
      deviceId: row.device_id,
      createdAt: row.created_at,
    }));

    const nextSeq = hasMore
      ? changes[changes.length - 1]!.seq
      : Math.max(since, latestSeq);

    return {
      changes,
      latestSeq,
      nextSeq,
      hasMore,
    };
  }

  /**
   * Transactionally applies a batch of client changes using `baseVersion` optimistic locking.
   * Non-conflicting changes advance `version` and append to `sync_changelog`; conflicting
   * changes are left untouched and returned in `conflicts[]` with current remote state.
   * Identical retries from the same device at `baseVersion === currentVersion - 1` are
   * treated idempotently.
   */
  pushChanges(deviceId: string, changes: readonly SyncPushChange[]): SyncPushResponse {
    const trimmedDeviceId = deviceId.trim();
    if (!trimmedDeviceId) {
      throw new Error('deviceId is required for pushChanges.');
    }

    const validated = changes.map((raw, idx) => validateSyncPushChange(raw, idx));

    const selectEntityStmt = this.db.prepare(
      `SELECT entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
       FROM sync_entities
       WHERE entity_type = ? AND entity_id = ?`,
    );
    const selectLatestEntitySeqStmt = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq
       FROM sync_changelog
       WHERE entity_type = ? AND entity_id = ? AND version = ?`,
    );
    const upsertEntityStmt = this.db.prepare(
      `INSERT INTO sync_entities (
         entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_type, entity_id) DO UPDATE SET
         domain_slug = excluded.domain_slug,
         version = excluded.version,
         payload_json = excluded.payload_json,
         deleted_at = excluded.deleted_at,
         updated_at = excluded.updated_at,
         updated_by_device_id = excluded.updated_by_device_id`,
    );
    const insertChangelogStmt = this.db.prepare(
      `INSERT INTO sync_changelog (
         entity_type, entity_id, domain_slug, version, op, payload_json, device_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const accepted: SyncAcceptedChange[] = [];
    const conflicts: SyncConflict[] = [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { change, domainSlug } of validated) {
        const existing = selectEntityStmt.get(change.entityType, change.entityId) as
          | EntityRow
          | undefined;
        const currentVersion = existing ? Number(existing.version) : 0;
        const payloadJson =
          change.op === 'upsert' ? canonicalJsonStringify(change.payload ?? {}) : null;

        if (change.baseVersion !== currentVersion) {
          // Check for exact idempotent retry by the same device.
          if (
            existing &&
            existing.updated_by_device_id === trimmedDeviceId &&
            currentVersion === change.baseVersion + 1
          ) {
            const existingOp: SyncOp = existing.deleted_at ? 'delete' : 'upsert';
            const samePayload =
              existingOp === change.op &&
              (existingOp === 'delete' || existing.payload_json === payloadJson);
            if (samePayload) {
              const seqRow = selectLatestEntitySeqStmt.get(
                change.entityType,
                change.entityId,
                currentVersion,
              ) as { readonly seq?: number | bigint } | undefined;
              accepted.push({
                entityType: change.entityType,
                entityId: change.entityId,
                ...(domainSlug !== null ? { domainSlug } : {}),
                version: currentVersion,
                seq: Number(seqRow?.seq ?? this.getLatestSeq()),
                op: change.op,
              });
              continue;
            }
          }

          if (existing) {
            const remoteOp: SyncOp = existing.deleted_at ? 'delete' : 'upsert';
            conflicts.push({
              entityType: change.entityType,
              entityId: change.entityId,
              ...(existing.domain_slug
                ? { domainSlug: existing.domain_slug }
                : domainSlug !== null
                  ? { domainSlug }
                  : {}),
              baseVersion: change.baseVersion,
              remoteVersion: currentVersion,
              remoteOp,
              remotePayload: remoteOp === 'delete' ? null : parseStoredPayload(existing.payload_json),
              remoteUpdatedAt: existing.updated_at,
              remoteUpdatedByDeviceId: existing.updated_by_device_id,
              reason: remoteOp === 'delete' ? 'deleted_remotely' : 'version_mismatch',
            });
          } else {
            conflicts.push({
              entityType: change.entityType,
              entityId: change.entityId,
              ...(domainSlug !== null ? { domainSlug } : {}),
              baseVersion: change.baseVersion,
              remoteVersion: 0,
              remoteOp: 'delete',
              remotePayload: null,
              remoteUpdatedAt: '',
              remoteUpdatedByDeviceId: '',
              reason: 'deleted_remotely',
            });
          }
          continue;
        }

        const nextVersion = currentVersion + 1;
        const now = nowIso();
        const deletedAt = change.op === 'delete' ? now : null;

        upsertEntityStmt.run(
          change.entityType,
          change.entityId,
          domainSlug,
          nextVersion,
          payloadJson,
          deletedAt,
          now,
          trimmedDeviceId,
        );

        const changelogRes = insertChangelogStmt.run(
          change.entityType,
          change.entityId,
          domainSlug,
          nextVersion,
          change.op,
          payloadJson,
          trimmedDeviceId,
          now,
        );

        accepted.push({
          entityType: change.entityType,
          entityId: change.entityId,
          ...(domainSlug !== null ? { domainSlug } : {}),
          version: nextVersion,
          seq: Number(changelogRes.lastInsertRowid),
          op: change.op,
        });
      }

      const latestSeq = this.getLatestSeq();
      this.db.exec('COMMIT');

      return {
        accepted,
        conflicts,
        latestSeq,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction already aborted.
      }
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

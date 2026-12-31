import crypto from 'node:crypto';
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
} from '../../domain/sync.js';
import type {
  ISyncStore,
  ListSyncChangesOptions,
  RegisterSyncDeviceInput,
  SqlDialect,
  SqlDriver,
  SqlParam,
  SyncEntityRecord,
  SyncStorageDriver,
} from './types.js';

const DEVICE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const MAX_DEVICE_NAME_CHARS = 128;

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
  readonly version: number | bigint | string;
  readonly payload_json: string | null;
  readonly deleted_at: string | null;
  readonly updated_at: string;
  readonly updated_by_device_id: string;
}

interface ChangelogRow {
  readonly seq: number | bigint | string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly domain_slug: string | null;
  readonly version: number | bigint | string;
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
 * Shared dialect-agnostic `ISyncStore` implementation for SQLite, PostgreSQL, and MySQL.
 * Centralizes validation, canonical JSON serialization, SHA-256 token hashing,
 * optimistic locking, idempotent retry detection, and cursor pagination.
 */
export class SqlSyncStore implements ISyncStore {
  readonly driver: SyncStorageDriver;
  readonly targetDisplay: string;
  readonly dbPath?: string;

  protected readonly sqlDriver: SqlDriver;
  protected readonly dialect: SqlDialect;
  private closed = false;

  constructor(driver: SqlDriver, dialect: SqlDialect) {
    this.sqlDriver = driver;
    this.dialect = dialect;
    this.driver = driver.driver;
    this.targetDisplay = driver.targetDisplay;
    if (driver.dbPath !== undefined) {
      this.dbPath = driver.dbPath;
    }
  }

  async init(): Promise<void> {
    await this.sqlDriver.initSchema(this.dialect);
  }

  /**
   * Registers a device (or rotates the token for an existing `deviceId`) and stores
   * ONLY the SHA-256 hash of the issued Bearer token.
   */
  async registerDevice(input: RegisterSyncDeviceInput): Promise<SyncDeviceRegisterResponse> {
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

    await this.sqlDriver.run(this.dialect.upsertDeviceSql, [
      deviceId,
      deviceName,
      tokenHash,
      now,
      now,
    ]);

    const row = await this.sqlDriver.get<DeviceRow>(
      'SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices WHERE id = ?',
      [deviceId],
    );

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
  async verifyDeviceToken(token: string): Promise<SyncDeviceInfo | undefined> {
    const trimmed = token.trim();
    if (!trimmed) return undefined;

    const tokenHash = hashSyncToken(trimmed);
    const row = await this.sqlDriver.get<DeviceRow>(
      'SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices WHERE token_hash = ?',
      [tokenHash],
    );

    if (!row || !timingSafeHexEqual(row.token_hash, tokenHash)) {
      return undefined;
    }

    const now = nowIso();
    await this.sqlDriver.run('UPDATE sync_devices SET last_seen_at = ? WHERE id = ?', [
      now,
      row.id,
    ]);

    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: now,
    };
  }

  async getDevice(deviceId: string): Promise<SyncDeviceInfo | undefined> {
    const row = await this.sqlDriver.get<DeviceRow>(
      'SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices WHERE id = ?',
      [deviceId],
    );
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  async listDevices(): Promise<SyncDeviceInfo[]> {
    const rows = await this.sqlDriver.all<DeviceRow>(
      'SELECT id, name, token_hash, created_at, last_seen_at FROM sync_devices ORDER BY created_at ASC',
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    }));
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    const res = await this.sqlDriver.run('DELETE FROM sync_devices WHERE id = ?', [deviceId]);
    return res.changes > 0;
  }

  async getLatestSeq(): Promise<number> {
    const row = await this.sqlDriver.get<{ readonly latest_seq?: number | bigint | string }>(
      'SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM sync_changelog',
    );
    return Number(row?.latest_seq ?? 0);
  }

  async getEntity(
    entityType: SyncEntityType,
    entityId: string,
  ): Promise<SyncEntityRecord | undefined> {
    const row = await this.sqlDriver.get<EntityRow>(
      `SELECT entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
       FROM sync_entities
       WHERE entity_type = ? AND entity_id = ?`,
      [entityType, entityId],
    );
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
  async listChanges(options: ListSyncChangesOptions = {}): Promise<SyncChangesResponse> {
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
    const params: SqlParam[] = [since];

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

    const rows = await this.sqlDriver.all<ChangelogRow>(sql, params);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const latestSeq = await this.getLatestSeq();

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

    const nextSeq = hasMore ? changes[changes.length - 1]!.seq : Math.max(since, latestSeq);

    return {
      changes,
      latestSeq,
      nextSeq,
      hasMore,
    };
  }

  /**
   * Transactionally applies a batch of client changes using `baseVersion` optimistic locking.
   * Acquires the dialect's write lock inside the transaction so `sync_changelog.seq` is
   * strictly monotonic with commit visibility across concurrent writers.
   */
  async pushChanges(
    deviceId: string,
    changes: readonly SyncPushChange[],
  ): Promise<SyncPushResponse> {
    const trimmedDeviceId = deviceId.trim();
    if (!trimmedDeviceId) {
      throw new Error('deviceId is required for pushChanges.');
    }

    const validated = changes.map((raw, idx) => validateSyncPushChange(raw, idx));

    const selectEntitySql = `
      SELECT entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
      FROM sync_entities
      WHERE entity_type = ? AND entity_id = ?
    `;
    const selectLatestEntitySeqSql = `
      SELECT COALESCE(MAX(seq), 0) AS seq
      FROM sync_changelog
      WHERE entity_type = ? AND entity_id = ? AND version = ?
    `;
    const selectLatestSeqSql = 'SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM sync_changelog';

    return this.sqlDriver.withWriteTransaction(async (tx) => {
      await this.dialect.acquireWriteLock(tx);

      const accepted: SyncAcceptedChange[] = [];
      const conflicts: SyncConflict[] = [];

      for (const { change, domainSlug } of validated) {
        const existing = await tx.get<EntityRow>(selectEntitySql, [
          change.entityType,
          change.entityId,
        ]);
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
              const seqRow = await tx.get<{ readonly seq?: number | bigint | string }>(
                selectLatestEntitySeqSql,
                [change.entityType, change.entityId, currentVersion],
              );
              const seqVal = Number(seqRow?.seq ?? 0);
              const fallbackSeqRow =
                seqVal > 0
                  ? undefined
                  : await tx.get<{ readonly latest_seq?: number | bigint | string }>(
                      selectLatestSeqSql,
                    );
              accepted.push({
                entityType: change.entityType,
                entityId: change.entityId,
                ...(domainSlug !== null ? { domainSlug } : {}),
                version: currentVersion,
                seq: seqVal > 0 ? seqVal : Number(fallbackSeqRow?.latest_seq ?? 0),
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

        await tx.run(this.dialect.upsertEntitySql, [
          change.entityType,
          change.entityId,
          domainSlug,
          nextVersion,
          payloadJson,
          deletedAt,
          now,
          trimmedDeviceId,
        ]);

        const changelogParams: SqlParam[] = [
          change.entityType,
          change.entityId,
          domainSlug,
          nextVersion,
          change.op,
          payloadJson,
          trimmedDeviceId,
          now,
        ];

        let seq: number;
        if (this.dialect.usesReturningForChangelogSeq) {
          const inserted = await tx.get<{ readonly seq?: number | bigint | string }>(
            this.dialect.insertChangelogSql,
            changelogParams,
          );
          if (!inserted || inserted.seq === undefined) {
            throw new Error('Failed to retrieve sequence ID from sync_changelog insert.');
          }
          seq = Number(inserted.seq);
        } else {
          const changelogRes = await tx.run(this.dialect.insertChangelogSql, changelogParams);
          seq = Number(changelogRes.lastInsertId ?? 0);
        }

        accepted.push({
          entityType: change.entityType,
          entityId: change.entityId,
          ...(domainSlug !== null ? { domainSlug } : {}),
          version: nextVersion,
          seq,
          op: change.op,
        });
      }

      const latestSeqRow = await tx.get<{ readonly latest_seq?: number | bigint | string }>(
        selectLatestSeqSql,
      );

      return {
        accepted,
        conflicts,
        latestSeq: Number(latestSeqRow?.latest_seq ?? 0),
      };
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.sqlDriver.close();
  }
}

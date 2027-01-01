import type {
  SyncChangesResponse,
  SyncDeviceInfo,
  SyncDeviceRegisterResponse,
  SyncEntityPayload,
  SyncEntityType,
  SyncPushChange,
  SyncPushResponse,
} from '../../domain/sync.js';

export const SYNC_STORAGE_DRIVERS = ['sqlite', 'postgres', 'mysql'] as const;
export type SyncStorageDriver = (typeof SYNC_STORAGE_DRIVERS)[number];

export interface SyncStoreOptions {
  /**
   * Explicit database URL (`sqlite://`, `file:`, `:memory:`, `postgres://`,
   * `postgresql://`, `mysql://`). Takes precedence over `dbPath` and `dataDir`.
   */
  readonly dbUrl?: string;
  /** Explicit SQLite file path (or `':memory:'` for in-memory tests). */
  readonly dbPath?: string;
  /** Data directory containing `orc-sync.db` (ignored when `dbUrl` or `dbPath` is provided). */
  readonly dataDir?: string;
}

export type SyncStoreConfig =
  | {
      readonly driver: 'sqlite';
      /** Resolved filesystem path or `':memory:'`. */
      readonly dbPath: string;
      /** Redacted display string safe for logs and CLI output. */
      readonly targetDisplay: string;
    }
  | {
      readonly driver: 'postgres' | 'mysql';
      /** Full database connection URL (may contain credentials — never log directly). */
      readonly url: string;
      /** Credential-redacted display string safe for logs and CLI output. */
      readonly targetDisplay: string;
    };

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

export interface VerifyDeviceTokenOptions {
  /** When `false`, validates the token without mutating `last_seen_at` (default: `true`). */
  readonly touchLastSeen?: boolean;
}

export interface SyncEntityCountStats {
  readonly active: number;
  readonly deleted: number;
}

export interface SyncStoreStats {
  readonly latestSeq: number;
  readonly deviceCount: number;
  readonly changelogCount: number;
  readonly entityCounts: Record<SyncEntityType, SyncEntityCountStats>;
  readonly domains: string[];
}

export interface ListSyncEntitiesOptions {
  readonly entityType?: SyncEntityType;
  readonly domainSlug?: string;
  readonly includeDeleted?: boolean;
  readonly search?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListSyncEntitiesResult {
  readonly items: SyncEntityRecord[];
  readonly total: number;
}

export interface SyncChangelogRow {
  readonly seq: number;
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly version: number;
  readonly op: 'upsert' | 'delete';
  readonly payload?: SyncEntityPayload | null;
  readonly deviceId: string;
  readonly createdAt: string;
}

export interface ListRecentChangesOptions {
  readonly beforeSeq?: number;
  readonly entityType?: SyncEntityType;
  readonly entityId?: string;
  readonly domainSlug?: string;
  readonly deviceId?: string;
  readonly limit?: number;
}

export interface ListRecentChangesResult {
  readonly items: SyncChangelogRow[];
  readonly hasMore: boolean;
}

/**
 * Unified async storage contract for `orc` Tier 1 sync server backends
 * (SQLite, PostgreSQL, and MySQL).
 */
export interface ISyncStore {
  readonly driver: SyncStorageDriver;
  /** Credential-redacted database target safe for logs and CLI output. */
  readonly targetDisplay: string;
  /** Resolved SQLite file path (or `':memory:'`); omitted for remote SQL backends. */
  readonly dbPath?: string;

  registerDevice(input: RegisterSyncDeviceInput): Promise<SyncDeviceRegisterResponse>;
  verifyDeviceToken(
    token: string,
    options?: VerifyDeviceTokenOptions,
  ): Promise<SyncDeviceInfo | undefined>;
  getDevice(deviceId: string): Promise<SyncDeviceInfo | undefined>;
  listDevices(): Promise<SyncDeviceInfo[]>;
  revokeDevice(deviceId: string): Promise<boolean>;
  getLatestSeq(): Promise<number>;
  getStats(): Promise<SyncStoreStats>;
  getEntity(
    entityType: SyncEntityType,
    entityId: string,
  ): Promise<SyncEntityRecord | undefined>;
  listEntities(options?: ListSyncEntitiesOptions): Promise<ListSyncEntitiesResult>;
  listRecentChanges(options?: ListRecentChangesOptions): Promise<ListRecentChangesResult>;
  listChanges(options?: ListSyncChangesOptions): Promise<SyncChangesResponse>;
  pushChanges(deviceId: string, changes: readonly SyncPushChange[]): Promise<SyncPushResponse>;
  close(): Promise<void>;
}

export type SqlParam = string | number | bigint | null;

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertId?: number | bigint;
}

export interface SqlExecutor {
  all<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<T | undefined>;
  run(sql: string, params?: readonly SqlParam[]): Promise<SqlRunResult>;
}

export interface SqlTransaction extends SqlExecutor {
  // Marker interface for transaction-scoped executors.
}

export interface SqlDialect {
  readonly driver: SyncStorageDriver;
  readonly schemaStatements: readonly string[];
  readonly upsertDeviceSql: string;
  readonly upsertEntitySql: string;
  readonly insertChangelogSql: string;
  /** When true, `insertChangelogSql` uses `RETURNING seq` and should be executed via `get()`. */
  readonly usesReturningForChangelogSeq: boolean;
  /** Rewrites `?` placeholders into backend-native syntax (e.g. `$1..$n` for PostgreSQL). */
  formatPlaceholders(sql: string): string;
  /** Acquires a transaction-scoped write lock so `sync_changelog.seq` stays monotonic. */
  acquireWriteLock(tx: SqlTransaction): Promise<void>;
}

export interface SqlDriver extends SqlExecutor {
  readonly driver: SyncStorageDriver;
  readonly targetDisplay: string;
  readonly dbPath?: string;
  initSchema(dialect: SqlDialect): Promise<void>;
  /** Executes `fn` inside a serialized database transaction. */
  withWriteTransaction<T>(fn: (tx: SqlTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

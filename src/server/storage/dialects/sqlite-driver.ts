import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  SqlDialect,
  SqlDriver,
  SqlParam,
  SqlRunResult,
  SqlTransaction,
} from '../types.js';

export const sqliteDialect: SqlDialect = {
  driver: 'sqlite',
  schemaStatements: [
    'PRAGMA synchronous = NORMAL;',
    'PRAGMA foreign_keys = ON;',
    'PRAGMA busy_timeout = 5000;',
    `CREATE TABLE IF NOT EXISTS sync_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sync_entities (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      domain_slug TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT,
      deleted_at TEXT,
      updated_at TEXT NOT NULL,
      updated_by_device_id TEXT NOT NULL,
      PRIMARY KEY (entity_type, entity_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sync_entities_domain
      ON sync_entities (domain_slug)`,
    `CREATE TABLE IF NOT EXISTS sync_changelog (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      domain_slug TEXT,
      version INTEGER NOT NULL,
      op TEXT NOT NULL,
      payload_json TEXT,
      device_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sync_changelog_domain_seq
      ON sync_changelog (domain_slug, seq)`,
  ],
  upsertDeviceSql: `
    INSERT INTO sync_devices (id, name, token_hash, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      token_hash = excluded.token_hash,
      last_seen_at = excluded.last_seen_at
  `,
  upsertEntitySql: `
    INSERT INTO sync_entities (
      entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_type, entity_id) DO UPDATE SET
      domain_slug = excluded.domain_slug,
      version = excluded.version,
      payload_json = excluded.payload_json,
      deleted_at = excluded.deleted_at,
      updated_at = excluded.updated_at,
      updated_by_device_id = excluded.updated_by_device_id
  `,
  insertChangelogSql: `
    INSERT INTO sync_changelog (
      entity_type, entity_id, domain_slug, version, op, payload_json, device_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,
  usesReturningForChangelogSeq: false,
  formatPlaceholders: (sql: string): string => sql,
  async acquireWriteLock(): Promise<void> {
    // SQLite acquires a reserved write lock at `BEGIN IMMEDIATE`.
  },
};

/**
 * `node:sqlite` (`DatabaseSync`) adapter with WAL mode (for file-backed DBs)
 * and promise-chained `BEGIN IMMEDIATE` write transaction serialization.
 */
export class SqliteSqlDriver implements SqlDriver {
  readonly driver = 'sqlite' as const;
  readonly dbPath: string;
  readonly targetDisplay: string;

  private readonly db: DatabaseSync;
  private writeQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.targetDisplay = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
  }

  /** Synchronously applies WAL mode (when file-backed) and schema statements. */
  initSchemaSync(dialect: SqlDialect): void {
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    for (const stmt of dialect.schemaStatements) {
      this.db.exec(stmt);
    }
  }

  async initSchema(dialect: SqlDialect): Promise<void> {
    this.initSchemaSync(dialect);
  }

  private execAll<T>(sql: string, params: readonly SqlParam[] = []): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  private execGet<T>(sql: string, params: readonly SqlParam[] = []): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  private execRun(sql: string, params: readonly SqlParam[] = []): SqlRunResult {
    const res = this.db.prepare(sql).run(...params);
    return {
      changes: Number(res.changes ?? 0),
      lastInsertId: res.lastInsertRowid,
    };
  }

  async all<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]> {
    return this.execAll<T>(sql, params);
  }

  async get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<T | undefined> {
    return this.execGet<T>(sql, params);
  }

  async run(sql: string, params?: readonly SqlParam[]): Promise<SqlRunResult> {
    return this.execRun(sql, params);
  }

  async withWriteTransaction<T>(fn: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    // Serialize async callers sharing a single DatabaseSync connection so
    // `BEGIN IMMEDIATE` transactions never overlap across event-loop yields.
    let releaseQueue!: () => void;
    const prev = this.writeQueue;
    this.writeQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await prev;

    const tx: SqlTransaction = {
      all: async <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) =>
        this.execAll<R>(sql, params),
      get: async <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) =>
        this.execGet<R>(sql, params),
      run: async (sql: string, params?: readonly SqlParam[]) => this.execRun(sql, params),
    };

    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(tx);
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if transaction already aborted.
        }
        throw err;
      }
    } finally {
      releaseQueue();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.writeQueue;
    this.db.close();
  }
}

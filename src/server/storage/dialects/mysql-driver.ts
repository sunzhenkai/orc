import type {
  SqlDialect,
  SqlDriver,
  SqlParam,
  SqlRunResult,
  SqlTransaction,
} from '../types.js';
import { redactDbUrl } from '../url.js';

/** Minimal structural subset of `mysql2/promise`'s ResultSetHeader. */
export interface MysqlResultSetHeader {
  readonly affectedRows?: number;
  readonly insertId?: number | bigint;
}

/** Minimal structural subset of `mysql2/promise`'s PoolConnection. */
export interface MysqlPoolConnection {
  query<T = unknown>(sql: string, values?: readonly SqlParam[]): Promise<[T, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

/** Minimal structural subset of `mysql2/promise`'s Pool. */
export interface MysqlPool {
  query<T = unknown>(sql: string, values?: readonly SqlParam[]): Promise<[T, unknown]>;
  getConnection(): Promise<MysqlPoolConnection>;
  end(): Promise<void>;
}

export type MysqlPoolFactory = (url: string) => Promise<MysqlPool> | MysqlPool;

export const MYSQL_WRITE_LOCK_SQL = 'SELECT id FROM sync_write_lock WHERE id = 1 FOR UPDATE';

export const mysqlDialect: SqlDialect = {
  driver: 'mysql',
  schemaStatements: [
    `CREATE TABLE IF NOT EXISTS sync_devices (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      token_hash VARCHAR(64) NOT NULL,
      created_at VARCHAR(64) NOT NULL,
      last_seen_at VARCHAR(64) NOT NULL,
      UNIQUE KEY uq_sync_devices_token_hash (token_hash)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    `CREATE TABLE IF NOT EXISTS sync_entities (
      entity_type VARCHAR(64) NOT NULL,
      entity_id VARCHAR(191) NOT NULL,
      domain_slug VARCHAR(191) NULL,
      version BIGINT NOT NULL DEFAULT 1,
      payload_json LONGTEXT NULL,
      deleted_at VARCHAR(64) NULL,
      updated_at VARCHAR(64) NOT NULL,
      updated_by_device_id VARCHAR(64) NOT NULL,
      PRIMARY KEY (entity_type, entity_id),
      KEY idx_sync_entities_domain (domain_slug)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    `CREATE TABLE IF NOT EXISTS sync_changelog (
      seq BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      entity_type VARCHAR(64) NOT NULL,
      entity_id VARCHAR(191) NOT NULL,
      domain_slug VARCHAR(191) NULL,
      version BIGINT NOT NULL,
      op VARCHAR(32) NOT NULL,
      payload_json LONGTEXT NULL,
      device_id VARCHAR(64) NOT NULL,
      created_at VARCHAR(64) NOT NULL,
      KEY idx_sync_changelog_domain_seq (domain_slug, seq)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    `CREATE TABLE IF NOT EXISTS sync_write_lock (
      id INT NOT NULL PRIMARY KEY
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    'INSERT IGNORE INTO sync_write_lock (id) VALUES (1)',
  ],
  // MySQL 8.0.19+ row-alias upsert avoids deprecated VALUES() function syntax.
  upsertDeviceSql: `
    INSERT INTO sync_devices (id, name, token_hash, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?)
    AS new_row
    ON DUPLICATE KEY UPDATE
      name = new_row.name,
      token_hash = new_row.token_hash,
      last_seen_at = new_row.last_seen_at
  `,
  upsertEntitySql: `
    INSERT INTO sync_entities (
      entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    AS new_row
    ON DUPLICATE KEY UPDATE
      domain_slug = new_row.domain_slug,
      version = new_row.version,
      payload_json = new_row.payload_json,
      deleted_at = new_row.deleted_at,
      updated_at = new_row.updated_at,
      updated_by_device_id = new_row.updated_by_device_id
  `,
  insertChangelogSql: `
    INSERT INTO sync_changelog (
      entity_type, entity_id, domain_slug, version, op, payload_json, device_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,
  usesReturningForChangelogSeq: false,
  formatPlaceholders: (sql: string): string => sql,
  async acquireWriteLock(tx: SqlTransaction): Promise<void> {
    await tx.get(MYSQL_WRITE_LOCK_SQL);
  },
};

function isModuleNotFoundError(err: unknown, pkgName: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { readonly code?: unknown }).code;
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
    return true;
  }
  const msg = err instanceof Error ? err.message : '';
  return (
    msg.includes(`Cannot find package '${pkgName}'`) ||
    msg.includes(`Cannot find module '${pkgName}'`)
  );
}

export type MysqlModuleLoader = () => Promise<unknown>;

async function defaultCreateMysqlPool(
  url: string,
  moduleLoader: MysqlModuleLoader = () => import('mysql2/promise' as string),
): Promise<MysqlPool> {
  let mysqlMod: unknown;
  try {
    mysqlMod = await moduleLoader();
  } catch (err) {
    if (isModuleNotFoundError(err, 'mysql2')) {
      throw new Error(
        "MySQL sync backend requires optional dependency 'mysql2'. Install it with: pnpm add mysql2 (or npm install mysql2).",
      );
    }
    throw err;
  }

  const candidate = mysqlMod as {
    readonly createPool?: (uri: string) => MysqlPool;
    readonly default?: {
      readonly createPool?: (uri: string) => MysqlPool;
    };
  };
  const createPool = candidate.createPool ?? candidate.default?.createPool;
  if (typeof createPool !== 'function') {
    throw new Error("Loaded 'mysql2/promise' module does not export createPool().");
  }
  return createPool(url);
}

function toRunResult(header: unknown): SqlRunResult {
  if (!header || typeof header !== 'object') {
    return { changes: 0 };
  }
  const rec = header as MysqlResultSetHeader;
  return {
    changes: Number(rec.affectedRows ?? 0),
    ...(rec.insertId !== undefined ? { lastInsertId: rec.insertId } : {}),
  };
}

export interface MysqlSqlDriverOptions {
  readonly url: string;
  readonly targetDisplay?: string;
  /** Optional custom pool factory (for unit tests without a live MySQL server). */
  readonly poolFactory?: MysqlPoolFactory;
  /** Optional dynamic module loader override (for unit tests simulating missing `mysql2`). */
  readonly moduleLoader?: MysqlModuleLoader;
}

/**
 * MySQL 8+ `SqlDriver` using dynamic `import('mysql2/promise')` with inline structural
 * types and single-row `sync_write_lock` (`FOR UPDATE`) transaction serialization.
 */
export class MysqlSqlDriver implements SqlDriver {
  readonly driver = 'mysql' as const;
  readonly targetDisplay: string;

  private readonly url: string;
  private readonly poolFactory: MysqlPoolFactory;
  private pool: MysqlPool | undefined;
  private closed = false;

  constructor(options: MysqlSqlDriverOptions) {
    this.url = options.url;
    this.targetDisplay = options.targetDisplay ?? redactDbUrl(options.url);
    this.poolFactory =
      options.poolFactory ?? ((url) => defaultCreateMysqlPool(url, options.moduleLoader));
  }

  private async ensurePool(): Promise<MysqlPool> {
    if (this.closed) {
      throw new Error('MysqlSqlDriver is closed.');
    }
    if (!this.pool) {
      this.pool = await this.poolFactory(this.url);
    }
    return this.pool;
  }

  async initSchema(dialect: SqlDialect): Promise<void> {
    const pool = await this.ensurePool();
    for (const stmt of dialect.schemaStatements) {
      await pool.query(stmt);
    }
  }

  async all<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]> {
    const pool = await this.ensurePool();
    const [rows] = await pool.query<T[]>(sql, params && params.length > 0 ? params : undefined);
    return Array.isArray(rows) ? rows : [];
  }

  async get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<T | undefined> {
    const rows = await this.all<T>(sql, params);
    return rows[0];
  }

  async run(sql: string, params?: readonly SqlParam[]): Promise<SqlRunResult> {
    const pool = await this.ensurePool();
    const [result] = await pool.query<MysqlResultSetHeader>(
      sql,
      params && params.length > 0 ? params : undefined,
    );
    return toRunResult(result);
  }

  async withWriteTransaction<T>(fn: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    const pool = await this.ensurePool();
    const conn = await pool.getConnection();

    const tx: SqlTransaction = {
      all: async <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => {
        const [rows] = await conn.query<R[]>(
          sql,
          params && params.length > 0 ? params : undefined,
        );
        return Array.isArray(rows) ? rows : [];
      },
      get: async <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => {
        const [rows] = await conn.query<R[]>(
          sql,
          params && params.length > 0 ? params : undefined,
        );
        return Array.isArray(rows) ? rows[0] : undefined;
      },
      run: async (sql: string, params?: readonly SqlParam[]) => {
        const [result] = await conn.query<MysqlResultSetHeader>(
          sql,
          params && params.length > 0 ? params : undefined,
        );
        return toRunResult(result);
      },
    };

    try {
      await conn.beginTransaction();
      try {
        const result = await fn(tx);
        await conn.commit();
        return result;
      } catch (err) {
        try {
          await conn.rollback();
        } catch {
          // Ignore rollback failure so the original error surfaces.
        }
        throw err;
      }
    } finally {
      conn.release();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = this.pool;
    this.pool = undefined;
    if (active) {
      await active.end();
    }
  }
}

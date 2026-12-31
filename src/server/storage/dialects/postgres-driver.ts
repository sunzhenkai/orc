import type {
  SqlDialect,
  SqlDriver,
  SqlParam,
  SqlRunResult,
  SqlTransaction,
} from '../types.js';
import { redactDbUrl } from '../url.js';

/** Minimal structural subset of `pg`'s QueryResult (no `@types/pg` required). */
export interface PgQueryResult<Row = Record<string, unknown>> {
  readonly rows: Row[];
  readonly rowCount?: number | null;
}

/** Minimal structural subset of `pg`'s PoolClient (no `@types/pg` required). */
export interface PgPoolClient {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: readonly SqlParam[],
  ): Promise<PgQueryResult<Row>>;
  release(err?: Error | boolean): void;
}

/** Minimal structural subset of `pg`'s Pool (no `@types/pg` required). */
export interface PgPool {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: readonly SqlParam[],
  ): Promise<PgQueryResult<Row>>;
  connect(): Promise<PgPoolClient>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

export type PgPoolFactory = (connectionString: string) => Promise<PgPool> | PgPool;

/**
 * Rewrites `?` parameter placeholders to PostgreSQL positional `$1..$n`,
 * leaving `?` inside single- or double-quoted SQL literals untouched.
 */
export function rewritePgPlaceholders(sql: string): string {
  let out = '';
  let index = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (inSingleQuote) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out += "'";
          i += 1;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }
    if (inDoubleQuote) {
      out += ch;
      if (ch === '"') {
        if (sql[i + 1] === '"') {
          out += '"';
          i += 1;
        } else {
          inDoubleQuote = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
    } else if (ch === '"') {
      inDoubleQuote = true;
      out += ch;
    } else if (ch === '?') {
      index += 1;
      out += `$${index}`;
    } else {
      out += ch;
    }
  }

  return out;
}

export const POSTGRES_WRITE_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended('orc_sync_write_lock', 0))";

export const postgresDialect: SqlDialect = {
  driver: 'postgres',
  schemaStatements: [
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
      version BIGINT NOT NULL DEFAULT 1,
      payload_json TEXT,
      deleted_at TEXT,
      updated_at TEXT NOT NULL,
      updated_by_device_id TEXT NOT NULL,
      PRIMARY KEY (entity_type, entity_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sync_entities_domain
      ON sync_entities (domain_slug)`,
    `CREATE TABLE IF NOT EXISTS sync_changelog (
      seq BIGSERIAL PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      domain_slug TEXT,
      version BIGINT NOT NULL,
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
      name = EXCLUDED.name,
      token_hash = EXCLUDED.token_hash,
      last_seen_at = EXCLUDED.last_seen_at
  `,
  upsertEntitySql: `
    INSERT INTO sync_entities (
      entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_type, entity_id) DO UPDATE SET
      domain_slug = EXCLUDED.domain_slug,
      version = EXCLUDED.version,
      payload_json = EXCLUDED.payload_json,
      deleted_at = EXCLUDED.deleted_at,
      updated_at = EXCLUDED.updated_at,
      updated_by_device_id = EXCLUDED.updated_by_device_id
  `,
  insertChangelogSql: `
    INSERT INTO sync_changelog (
      entity_type, entity_id, domain_slug, version, op, payload_json, device_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING seq
  `,
  usesReturningForChangelogSeq: true,
  formatPlaceholders: rewritePgPlaceholders,
  async acquireWriteLock(tx: SqlTransaction): Promise<void> {
    await tx.get(POSTGRES_WRITE_LOCK_SQL);
  },
};

function isModuleNotFoundError(err: unknown, pkgName: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { readonly code?: unknown }).code;
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
    return true;
  }
  const msg = err instanceof Error ? err.message : '';
  return msg.includes(`Cannot find package '${pkgName}'`) || msg.includes(`Cannot find module '${pkgName}'`);
}

export type PgModuleLoader = () => Promise<unknown>;

async function defaultCreatePgPool(
  connectionString: string,
  moduleLoader: PgModuleLoader = () => import('pg' as string),
): Promise<PgPool> {
  let pgMod: unknown;
  try {
    pgMod = await moduleLoader();
  } catch (err) {
    if (isModuleNotFoundError(err, 'pg')) {
      throw new Error(
        "PostgreSQL sync backend requires optional dependency 'pg'. Install it with: pnpm add pg (or npm install pg).",
      );
    }
    throw err;
  }

  const candidate = pgMod as {
    readonly Pool?: new (config: { readonly connectionString: string }) => PgPool;
    readonly default?: {
      readonly Pool?: new (config: { readonly connectionString: string }) => PgPool;
    };
  };
  const PoolCtor = candidate.Pool ?? candidate.default?.Pool;
  if (typeof PoolCtor !== 'function') {
    throw new Error("Loaded 'pg' module does not export a Pool constructor.");
  }
  const pool = new PoolCtor({ connectionString });
  pool.on?.('error', (err) => {
    process.stderr.write(`[orc-sync] postgres pool error: ${err.message}\n`);
  });
  return pool;
}

export interface PostgresSqlDriverOptions {
  readonly url: string;
  readonly targetDisplay?: string;
  /** Optional custom pool factory (for unit tests without a live PostgreSQL server). */
  readonly poolFactory?: PgPoolFactory;
  /** Optional dynamic module loader override (for unit tests simulating missing `pg`). */
  readonly moduleLoader?: PgModuleLoader;
}

/**
 * PostgreSQL `SqlDriver` using dynamic `import('pg')` with inline structural types
 * and transaction-scoped advisory locking for monotonic `sync_changelog.seq`.
 */
export class PostgresSqlDriver implements SqlDriver {
  readonly driver = 'postgres' as const;
  readonly targetDisplay: string;

  private readonly url: string;
  private readonly poolFactory: PgPoolFactory;
  private pool: PgPool | undefined;
  private closed = false;

  constructor(options: PostgresSqlDriverOptions) {
    this.url = options.url;
    this.targetDisplay = options.targetDisplay ?? redactDbUrl(options.url);
    this.poolFactory =
      options.poolFactory ??
      ((connectionString) => defaultCreatePgPool(connectionString, options.moduleLoader));
  }

  private async ensurePool(): Promise<PgPool> {
    if (this.closed) {
      throw new Error('PostgresSqlDriver is closed.');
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
    const res = await pool.query<T>(
      rewritePgPlaceholders(sql),
      params && params.length > 0 ? params : undefined,
    );
    return res.rows;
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
    const res = await pool.query(
      rewritePgPlaceholders(sql),
      params && params.length > 0 ? params : undefined,
    );
    return {
      changes: Number(res.rowCount ?? 0),
    };
  }

  async withWriteTransaction<T>(fn: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    const pool = await this.ensurePool();
    const client = await pool.connect();
    let failed = false;

    const tx: SqlTransaction = {
      all: async <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => {
        const res = await client.query<R>(
          rewritePgPlaceholders(sql),
          params && params.length > 0 ? params : undefined,
        );
        return res.rows;
      },
      get: async <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => {
        const res = await client.query<R>(
          rewritePgPlaceholders(sql),
          params && params.length > 0 ? params : undefined,
        );
        return res.rows[0];
      },
      run: async (sql: string, params?: readonly SqlParam[]) => {
        const res = await client.query(
          rewritePgPlaceholders(sql),
          params && params.length > 0 ? params : undefined,
        );
        return {
          changes: Number(res.rowCount ?? 0),
        };
      },
    };

    try {
      await client.query('BEGIN');
      try {
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        failed = true;
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback failure so the original error surfaces.
        }
        throw err;
      }
    } finally {
      client.release(failed || undefined);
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

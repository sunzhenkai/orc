import {
  mysqlDialect,
  MysqlSqlDriver,
  type MysqlPool,
  type MysqlPoolConnection,
  type MysqlPoolFactory,
  type MysqlResultSetHeader,
} from './dialects/mysql-driver.js';
import {
  postgresDialect,
  PostgresSqlDriver,
  rewritePgPlaceholders,
  type PgPool,
  type PgPoolClient,
  type PgPoolFactory,
  type PgQueryResult,
} from './dialects/postgres-driver.js';
import { sqliteDialect, SqliteSqlDriver } from './dialects/sqlite-driver.js';
import { generateSyncDeviceToken, hashSyncToken, SqlSyncStore } from './sql-sync-store.js';
import {
  SYNC_STORAGE_DRIVERS,
  type ISyncStore,
  type ListRecentChangesOptions,
  type ListRecentChangesResult,
  type ListSyncChangesOptions,
  type ListSyncEntitiesOptions,
  type ListSyncEntitiesResult,
  type RegisterSyncDeviceInput,
  type SqlDialect,
  type SqlDriver,
  type SqlExecutor,
  type SqlParam,
  type SqlRunResult,
  type SqlTransaction,
  type SyncChangelogRow,
  type SyncEntityCountStats,
  type SyncEntityRecord,
  type SyncStorageDriver,
  type SyncStoreConfig,
  type SyncStoreOptions,
  type SyncStoreStats,
  type VerifyDeviceTokenOptions,
} from './types.js';
import { parseSyncStoreConfig, redactDbUrl, resolveSyncServerDbPath } from './url.js';

export interface CreateSyncStoreOptions extends SyncStoreOptions {
  /** Optional custom PostgreSQL pool factory (for unit testing). */
  readonly pgPoolFactory?: PgPoolFactory;
  /** Optional custom MySQL pool factory (for unit testing). */
  readonly mysqlPoolFactory?: MysqlPoolFactory;
}

/**
 * Creates and initializes a unified `ISyncStore` for SQLite, PostgreSQL, or MySQL
 * based on `dbUrl` (or `dbPath` / `dataDir` SQLite fallback).
 */
export async function createSyncStore(options: CreateSyncStoreOptions = {}): Promise<SqlSyncStore> {
  const config = parseSyncStoreConfig(options);

  let store: SqlSyncStore;
  switch (config.driver) {
    case 'sqlite': {
      const driver = new SqliteSqlDriver(config.dbPath);
      store = new SqlSyncStore(driver, sqliteDialect);
      break;
    }
    case 'postgres': {
      const driver = new PostgresSqlDriver({
        url: config.url,
        targetDisplay: config.targetDisplay,
        ...(options.pgPoolFactory ? { poolFactory: options.pgPoolFactory } : {}),
      });
      store = new SqlSyncStore(driver, postgresDialect);
      break;
    }
    case 'mysql': {
      const driver = new MysqlSqlDriver({
        url: config.url,
        targetDisplay: config.targetDisplay,
        ...(options.mysqlPoolFactory ? { poolFactory: options.mysqlPoolFactory } : {}),
      });
      store = new SqlSyncStore(driver, mysqlDialect);
      break;
    }
  }

  try {
    await store.init();
  } catch (err) {
    try {
      await store.close();
    } catch {
      // Preserve the initialization error.
    }
    throw err;
  }

  return store;
}

export {
  generateSyncDeviceToken,
  hashSyncToken,
  mysqlDialect,
  MysqlSqlDriver,
  parseSyncStoreConfig,
  postgresDialect,
  PostgresSqlDriver,
  redactDbUrl,
  resolveSyncServerDbPath,
  rewritePgPlaceholders,
  sqliteDialect,
  SqliteSqlDriver,
  SqlSyncStore,
  SYNC_STORAGE_DRIVERS,
};

export type {
  ISyncStore,
  ListRecentChangesOptions,
  ListRecentChangesResult,
  ListSyncChangesOptions,
  ListSyncEntitiesOptions,
  ListSyncEntitiesResult,
  MysqlPool,
  MysqlPoolConnection,
  MysqlPoolFactory,
  MysqlResultSetHeader,
  PgPool,
  PgPoolClient,
  PgPoolFactory,
  PgQueryResult,
  RegisterSyncDeviceInput,
  SqlDialect,
  SqlDriver,
  SqlExecutor,
  SqlParam,
  SqlRunResult,
  SqlTransaction,
  SyncChangelogRow,
  SyncEntityCountStats,
  SyncEntityRecord,
  SyncStorageDriver,
  SyncStoreConfig,
  SyncStoreOptions,
  SyncStoreStats,
  VerifyDeviceTokenOptions,
};

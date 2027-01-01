import {
  createSyncStore,
  generateSyncDeviceToken,
  hashSyncToken,
  parseSyncStoreConfig,
  redactDbUrl,
  resolveSyncServerDbPath,
  sqliteDialect,
  SqliteSqlDriver,
  SqlSyncStore,
  type ISyncStore,
  type ListRecentChangesOptions,
  type ListRecentChangesResult,
  type ListSyncChangesOptions,
  type ListSyncEntitiesOptions,
  type ListSyncEntitiesResult,
  type RegisterSyncDeviceInput,
  type SyncChangelogRow,
  type SyncEntityCountStats,
  type SyncEntityRecord,
  type SyncStorageDriver,
  type SyncStoreConfig,
  type SyncStoreOptions,
  type SyncStoreStats,
  type VerifyDeviceTokenOptions,
} from './storage/index.js';

/**
 * Backward-compatible SQLite-backed `SyncStore` (`node:sqlite` + WAL) for `orc server`.
 * For PostgreSQL or MySQL backends, use `createSyncStore({ dbUrl })` instead.
 */
export class SyncStore extends SqlSyncStore {
  override readonly dbPath: string;

  constructor(options: SyncStoreOptions = {}) {
    const config = parseSyncStoreConfig(options);
    if (config.driver !== 'sqlite') {
      throw new Error(
        `SyncStore constructor only supports SQLite. For '${config.driver}', use await createSyncStore({ dbUrl }).`,
      );
    }
    const driver = new SqliteSqlDriver(config.dbPath);
    driver.initSchemaSync(sqliteDialect);
    super(driver, sqliteDialect);
    this.dbPath = config.dbPath;
  }
}

export {
  createSyncStore,
  generateSyncDeviceToken,
  hashSyncToken,
  parseSyncStoreConfig,
  redactDbUrl,
  resolveSyncServerDbPath,
  SqlSyncStore,
};

export type {
  ISyncStore,
  ListRecentChangesOptions,
  ListRecentChangesResult,
  ListSyncChangesOptions,
  ListSyncEntitiesOptions,
  ListSyncEntitiesResult,
  RegisterSyncDeviceInput,
  SyncChangelogRow,
  SyncEntityCountStats,
  SyncEntityRecord,
  SyncStorageDriver,
  SyncStoreConfig,
  SyncStoreOptions,
  SyncStoreStats,
  VerifyDeviceTokenOptions,
};

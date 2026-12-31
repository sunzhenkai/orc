import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSyncStore,
  hashSyncToken,
  mysqlDialect,
  MysqlSqlDriver,
  parseSyncStoreConfig,
  postgresDialect,
  PostgresSqlDriver,
  redactDbUrl,
  rewritePgPlaceholders,
  type ISyncStore,
  type MysqlPool,
  type MysqlPoolConnection,
  type MysqlResultSetHeader,
  type PgPool,
  type PgPoolClient,
  type PgQueryResult,
  type SqlParam,
} from '../src/server/storage/index.js';
import { SyncStore } from '../src/server/sync-store.js';

type SyncStoreFactory = () => Promise<ISyncStore>;

interface RecordedQuery {
  readonly sql: string;
  readonly params?: readonly SqlParam[];
}

function runSyncStoreContractTests(label: string, factory: SyncStoreFactory): void {
  describe(`ISyncStore contract · ${label}`, () => {
    let store: ISyncStore | undefined;

    afterEach(async () => {
      if (store) {
        const s = store;
        store = undefined;
        await s.close();
      }
    });

    it('registers, verifies, rotates, lists, gets, and revokes devices with hashed tokens only', async () => {
      store = await factory();

      // Validation errors
      await expect(store.registerDevice({ deviceName: '   ' })).rejects.toThrow(/non-empty/i);
      await expect(store.registerDevice({ deviceName: 'x'.repeat(129) })).rejects.toThrow(/128/);
      await expect(
        store.registerDevice({ deviceId: '../bad', deviceName: 'Bad ID' }),
      ).rejects.toThrow(/Invalid deviceId/i);

      // Register auto-generated & explicit device IDs
      const devA = await store.registerDevice({ deviceId: 'dev-a', deviceName: 'Host A' });
      const devB = await store.registerDevice({ deviceName: 'Host B' });
      expect(devA.deviceId).toBe('dev-a');
      expect(devA.token.startsWith('orc_sync_')).toBe(true);
      expect(devB.deviceId.startsWith('dev_')).toBe(true);

      // Verify valid and invalid tokens
      const verifiedA = await store.verifyDeviceToken(devA.token);
      expect(verifiedA).toMatchObject({ id: 'dev-a', name: 'Host A' });
      expect(await store.verifyDeviceToken('   ')).toBeUndefined();
      expect(await store.verifyDeviceToken('orc_sync_wrong')).toBeUndefined();

      // getDevice & listDevices
      expect(await store.getDevice('dev-a')).toMatchObject({ id: 'dev-a', name: 'Host A' });
      expect(await store.getDevice('missing')).toBeUndefined();
      const listed = await store.listDevices();
      expect(listed.map((d) => d.id)).toEqual(['dev-a', devB.deviceId]);

      // Token rotation invalidates old token and preserves createdAt
      const rotatedA = await store.registerDevice({ deviceId: 'dev-a', deviceName: 'Host A v2' });
      expect(rotatedA.token).not.toBe(devA.token);
      expect(rotatedA.createdAt).toBe(devA.createdAt);
      expect(await store.verifyDeviceToken(devA.token)).toBeUndefined();
      expect(await store.verifyDeviceToken(rotatedA.token)).toMatchObject({
        id: 'dev-a',
        name: 'Host A v2',
      });

      // Revoke
      expect(await store.revokeDevice('dev-a')).toBe(true);
      expect(await store.revokeDevice('dev-a')).toBe(false);
      expect(await store.getDevice('dev-a')).toBeUndefined();
      expect(await store.verifyDeviceToken(rotatedA.token)).toBeUndefined();
    });

    it('supports pushChanges, getEntity, getLatestSeq, optimistic locking, and idempotent retries', async () => {
      store = await factory();

      expect(await store.getLatestSeq()).toBe(0);
      expect(await store.getEntity('domain', 'alpha')).toBeUndefined();
      await expect(store.pushChanges('   ', [])).rejects.toThrow(/deviceId/i);

      // Initial batch push (upsert + global setting + provider)
      const push1 = await store.pushChanges('dev-a', [
        {
          entityType: 'domain',
          entityId: 'alpha',
          baseVersion: 0,
          op: 'upsert',
          payload: { slug: 'alpha', name: 'Alpha', description: '' },
        },
        {
          entityType: 'setting',
          entityId: 'review_preferences',
          baseVersion: 0,
          op: 'upsert',
          payload: { key: 'review_preferences', value: { defaultEngine: 'builtin' } },
        },
      ]);
      expect(push1.conflicts).toHaveLength(0);
      expect(push1.accepted).toHaveLength(2);
      expect(push1.accepted.map((a) => a.seq)).toEqual([1, 2]);
      expect(push1.latestSeq).toBe(2);
      expect(await store.getLatestSeq()).toBe(2);

      const alpha = await store.getEntity('domain', 'alpha');
      expect(alpha).toMatchObject({
        entityType: 'domain',
        entityId: 'alpha',
        domainSlug: 'alpha',
        version: 1,
        updatedByDeviceId: 'dev-a',
        payload: { slug: 'alpha', name: 'Alpha', description: '' },
      });
      expect(alpha?.deletedAt).toBeUndefined();

      // Exact idempotent retry from same device at baseVersion === currentVersion - 1
      // (with differently ordered keys to verify canonicalJsonStringify matching)
      const retry1 = await store.pushChanges('dev-a', [
        {
          entityType: 'domain',
          entityId: 'alpha',
          baseVersion: 0,
          op: 'upsert',
          payload: { description: '', name: 'Alpha', slug: 'alpha' },
        },
      ]);
      expect(retry1.conflicts).toHaveLength(0);
      expect(retry1.accepted).toHaveLength(1);
      expect(retry1.accepted[0]).toMatchObject({
        entityType: 'domain',
        entityId: 'alpha',
        version: 1,
        seq: 1,
        op: 'upsert',
      });
      expect(await store.getLatestSeq()).toBe(2);

      // Same device with different payload at stale baseVersion => version_mismatch conflict
      const diverge = await store.pushChanges('dev-a', [
        {
          entityType: 'domain',
          entityId: 'alpha',
          baseVersion: 0,
          op: 'upsert',
          payload: { slug: 'alpha', name: 'Alpha Changed', description: '' },
        },
      ]);
      expect(diverge.accepted).toHaveLength(0);
      expect(diverge.conflicts).toHaveLength(1);
      expect(diverge.conflicts[0]).toMatchObject({
        entityType: 'domain',
        entityId: 'alpha',
        baseVersion: 0,
        remoteVersion: 1,
        remoteOp: 'upsert',
        reason: 'version_mismatch',
      });

      // Stale write on missing entity (baseVersion > 0) => deleted_remotely conflict
      const missingConflict = await store.pushChanges('dev-b', [
        {
          entityType: 'domain',
          entityId: 'ghost',
          baseVersion: 2,
          op: 'upsert',
          payload: { slug: 'ghost', name: 'Ghost', description: '' },
        },
      ]);
      expect(missingConflict.accepted).toHaveLength(0);
      expect(missingConflict.conflicts[0]).toMatchObject({
        entityType: 'domain',
        entityId: 'ghost',
        baseVersion: 2,
        remoteVersion: 0,
        remoteOp: 'delete',
        reason: 'deleted_remotely',
      });

      // Delete entity and verify idempotent delete retry + conflict from another device
      const del1 = await store.pushChanges('dev-b', [
        {
          entityType: 'domain',
          entityId: 'alpha',
          baseVersion: 1,
          op: 'delete',
        },
      ]);
      expect(del1.conflicts).toHaveLength(0);
      expect(del1.accepted[0]).toMatchObject({ version: 2, seq: 3, op: 'delete' });

      const deletedAlpha = await store.getEntity('domain', 'alpha');
      expect(deletedAlpha?.version).toBe(2);
      expect(deletedAlpha?.deletedAt).toBeDefined();
      expect(deletedAlpha?.payload).toBeNull();

      const delRetry = await store.pushChanges('dev-b', [
        {
          entityType: 'domain',
          entityId: 'alpha',
          baseVersion: 1,
          op: 'delete',
        },
      ]);
      expect(delRetry.conflicts).toHaveLength(0);
      expect(delRetry.accepted[0]).toMatchObject({ version: 2, seq: 3, op: 'delete' });

      const staleAfterDel = await store.pushChanges('dev-a', [
        {
          entityType: 'domain',
          entityId: 'alpha',
          baseVersion: 1,
          op: 'upsert',
          payload: { slug: 'alpha', name: 'Stale Resurrect', description: '' },
        },
      ]);
      expect(staleAfterDel.conflicts[0]).toMatchObject({
        reason: 'deleted_remotely',
        remoteOp: 'delete',
        remoteVersion: 2,
      });
    });

    it('filters listChanges by domain allowlist/denylist and paginates monotonically', async () => {
      store = await factory();

      await store.pushChanges('dev-a', [
        {
          entityType: 'domain',
          entityId: 'alpha',
          baseVersion: 0,
          op: 'upsert',
          payload: { slug: 'alpha', name: 'Alpha', description: '' },
        },
        {
          entityType: 'domain',
          entityId: 'beta',
          baseVersion: 0,
          op: 'upsert',
          payload: { slug: 'beta', name: 'Beta', description: '' },
        },
        {
          entityType: 'provider',
          entityId: 'openai',
          baseVersion: 0,
          op: 'upsert',
          payload: {
            id: 'openai',
            name: 'OpenAI',
            kind: 'openai-compatible',
            baseUrl: 'https://api.openai.com/v1',
            apiKeyEnv: 'OPENAI_API_KEY',
            defaultModel: 'gpt-4.1',
            models: ['gpt-4.1'],
            enabled: true,
          },
        },
        {
          entityType: 'domain',
          entityId: 'gamma',
          baseVersion: 0,
          op: 'upsert',
          payload: { slug: 'gamma', name: 'Gamma', description: '' },
        },
      ]);

      // Paginate full stream limit=2
      const p1 = await store.listChanges({ since: 0, limit: 2 });
      expect(p1.changes.map((c) => c.seq)).toEqual([1, 2]);
      expect(p1.hasMore).toBe(true);
      expect(p1.nextSeq).toBe(2);
      expect(p1.latestSeq).toBe(4);

      const p2 = await store.listChanges({ since: p1.nextSeq, limit: 2 });
      expect(p2.changes.map((c) => c.seq)).toEqual([3, 4]);
      expect(p2.hasMore).toBe(false);
      expect(p2.nextSeq).toBe(4);

      // domains allowlist keeps global provider
      const onlyAlpha = await store.listChanges({ domains: ['alpha'] });
      expect(onlyAlpha.changes.map((c) => `${c.entityType}:${c.entityId}`)).toEqual([
        'domain:alpha',
        'provider:openai',
      ]);

      // excludeDomains takes precedence over domains allowlist
      const exclPrecedence = await store.listChanges({
        domains: ['alpha', 'beta'],
        excludeDomains: ['beta'],
      });
      expect(exclPrecedence.changes.map((c) => `${c.entityType}:${c.entityId}`)).toEqual([
        'domain:alpha',
        'provider:openai',
      ]);

      // since past latest returns empty page with nextSeq = since
      const caughtUp = await store.listChanges({ since: 10 });
      expect(caughtUp.changes).toHaveLength(0);
      expect(caughtUp.hasMore).toBe(false);
      expect(caughtUp.nextSeq).toBe(10);
      expect(caughtUp.latestSeq).toBe(4);
    });

    it('serializes concurrent pushChanges calls with strictly monotonic seq values and closes idempotently', async () => {
      store = await factory();

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          store!.pushChanges(`dev-${idx}`, [
            {
              entityType: 'domain',
              entityId: `dom-${idx}`,
              baseVersion: 0,
              op: 'upsert',
              payload: { slug: `dom-${idx}`, name: `Domain ${idx}`, description: '' },
            },
          ]),
        ),
      );

      const seqs = results
        .flatMap((r) => r.accepted.map((a) => a.seq))
        .sort((a, b) => a - b);
      expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(await store.getLatestSeq()).toBe(8);

      // close() must be safe to call multiple times
      await store.close();
      await store.close();
      store = undefined;
    });
  });
}

// 1. Run shared contract suite against SQLite (:memory:) via createSyncStore()
runSyncStoreContractTests('SQLite (:memory:)', () =>
  createSyncStore({ dbUrl: 'sqlite://:memory:' }),
);

// 2. Optional live PostgreSQL / MySQL contract suites (gated by env vars)
const livePgUrl = process.env['ORC_TEST_PG_URL']?.trim();
describe.runIf(Boolean(livePgUrl))('Live PostgreSQL contract suite', () => {
  runSyncStoreContractTests('PostgreSQL (live)', () => createSyncStore({ dbUrl: livePgUrl! }));
});

const liveMysqlUrl = process.env['ORC_TEST_MYSQL_URL']?.trim();
describe.runIf(Boolean(liveMysqlUrl))('Live MySQL contract suite', () => {
  runSyncStoreContractTests('MySQL (live)', () => createSyncStore({ dbUrl: liveMysqlUrl! }));
});

// 3. URL parsing & credential redaction unit tests
describe('parseSyncStoreConfig & redactDbUrl', () => {
  it('parses sqlite://, sqlite:, file:, and :memory: variants', () => {
    expect(parseSyncStoreConfig({ dbUrl: ':memory:' })).toEqual({
      driver: 'sqlite',
      dbPath: ':memory:',
      targetDisplay: ':memory:',
    });
    expect(parseSyncStoreConfig({ dbUrl: 'sqlite://:memory:' })).toEqual({
      driver: 'sqlite',
      dbPath: ':memory:',
      targetDisplay: ':memory:',
    });
    expect(parseSyncStoreConfig({ dbUrl: 'sqlite::memory:' })).toEqual({
      driver: 'sqlite',
      dbPath: ':memory:',
      targetDisplay: ':memory:',
    });
    expect(parseSyncStoreConfig({ dbUrl: 'file::memory:?cache=shared' })).toEqual({
      driver: 'sqlite',
      dbPath: ':memory:',
      targetDisplay: ':memory:',
    });
    expect(parseSyncStoreConfig({ dbUrl: 'sqlite:///tmp/orc-sync.db' })).toEqual({
      driver: 'sqlite',
      dbPath: path.resolve('/tmp/orc-sync.db'),
      targetDisplay: path.resolve('/tmp/orc-sync.db'),
    });
    expect(parseSyncStoreConfig({ dbUrl: 'file:///tmp/orc-file.db' })).toEqual({
      driver: 'sqlite',
      dbPath: path.resolve('/tmp/orc-file.db'),
      targetDisplay: path.resolve('/tmp/orc-file.db'),
    });
  });

  it('parses postgres://, postgresql://, and mysql:// with credential redaction', () => {
    const pgUrl = 'postgres://orc_user:s3cr3tPass@db.internal:5432/orc_sync?password=leak&sslmode=require';
    const pgCfg = parseSyncStoreConfig({ dbUrl: pgUrl });
    expect(pgCfg.driver).toBe('postgres');
    expect(pgCfg.targetDisplay).not.toContain('orc_user');
    expect(pgCfg.targetDisplay).not.toContain('s3cr3tPass');
    expect(pgCfg.targetDisplay).not.toContain('leak');
    expect(pgCfg.targetDisplay).toContain('***');
    expect(pgCfg.targetDisplay).toContain('db.internal:5432/orc_sync');
    expect(pgCfg.targetDisplay).toContain('sslmode=require');

    const pgLong = parseSyncStoreConfig({ dbUrl: 'postgresql://localhost/orc_sync' });
    expect(pgLong.driver).toBe('postgres');
    expect(pgLong.targetDisplay).toBe('postgresql://localhost/orc_sync');

    const mysqlUrl = 'mysql://root:topSecretPwd@mysql.local:3306/orc_sync?token=abc123';
    const mysqlCfg = parseSyncStoreConfig({ dbUrl: mysqlUrl });
    expect(mysqlCfg.driver).toBe('mysql');
    expect(mysqlCfg.targetDisplay).not.toContain('root');
    expect(mysqlCfg.targetDisplay).not.toContain('topSecretPwd');
    expect(mysqlCfg.targetDisplay).not.toContain('abc123');
    expect(mysqlCfg.targetDisplay).toContain('mysql.local:3306/orc_sync');
  });

  it('gives dbUrl precedence over dbPath and dataDir and rejects invalid schemes', () => {
    const cfg = parseSyncStoreConfig({
      dbUrl: 'mysql://u:p@host:3306/db',
      dbPath: '/tmp/ignored.db',
      dataDir: '/tmp/ignored-dir',
    });
    expect(cfg.driver).toBe('mysql');

    expect(() => parseSyncStoreConfig({ dbUrl: 'mongodb://host/db' })).toThrow(/Unsupported database URL scheme/i);
    expect(() => parseSyncStoreConfig({ dbUrl: 'postgres://' })).toThrow(/Hostname is required/i);
    expect(() => parseSyncStoreConfig({ dbUrl: 'mysql://' })).toThrow(/Hostname is required/i);

    // Fallback to dataDir / dbPath
    const fallback = parseSyncStoreConfig({ dataDir: '/tmp/orc-test-dir' });
    expect(fallback).toEqual({
      driver: 'sqlite',
      dbPath: path.resolve('/tmp/orc-test-dir', 'orc-sync.db'),
      targetDisplay: path.resolve('/tmp/orc-test-dir', 'orc-sync.db'),
    });

    // redactDbUrl handles malformed URLs with embedded credentials (including unescaped '/')
    const malformed = redactDbUrl('postgres://admin:secret@bad host:5432/db');
    expect(malformed).not.toContain('secret');
    expect(malformed).toContain('***@');

    const slashPass = redactDbUrl('postgres://user:pa/ss@host/db');
    expect(slashPass).not.toContain('user');
    expect(slashPass).not.toContain('pa/ss');
    expect(slashPass).toBe('postgres://***@host/db');

    const slashPassWithQuery = redactDbUrl('postgres://user:pa/ss@host/db?password=leak&sslmode=require');
    expect(slashPassWithQuery).not.toContain('pa/ss');
    expect(slashPassWithQuery).not.toContain('leak');
    expect(slashPassWithQuery).toBe('postgres://***@host/db?password=***&sslmode=require');

    // SyncStore constructor rejects non-SQLite URLs with guidance
    expect(() => new SyncStore({ dbUrl: 'postgres://localhost/orc_sync' })).toThrow(/createSyncStore/);
  });
});

// 4. PostgreSQL dialect & driver unit tests (mock Pool/Client)
describe('PostgresSqlDriver & postgresDialect', () => {
  it('rewrites ? placeholders to $1..$n without touching quoted literals', () => {
    expect(
      rewritePgPlaceholders("SELECT * FROM t WHERE a = ? AND b = '?' AND c = ? AND d = \"?\""),
    ).toBe("SELECT * FROM t WHERE a = $1 AND b = '?' AND c = $2 AND d = \"?\"");
    expect(
      rewritePgPlaceholders("SELECT 'it''s ?' AS label, col FROM t WHERE id = ?"),
    ).toBe("SELECT 'it''s ?' AS label, col FROM t WHERE id = $1");
  });

  it('runs PG DDL, rewrites placeholders, acquires pg_advisory_xact_lock, and reads RETURNING seq', async () => {
    const poolQueries: RecordedQuery[] = [];
    const txQueries: RecordedQuery[] = [];
    const releases: Array<Error | boolean | undefined> = [];
    let endCalled = 0;

    const client: PgPoolClient = {
      async query<Row = Record<string, unknown>>(
        text: string,
        values?: readonly SqlParam[],
      ): Promise<PgQueryResult<Row>> {
        txQueries.push({ sql: text, ...(values ? { params: values } : {}) });
        if (text.includes('pg_advisory_xact_lock')) {
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('FROM sync_entities')) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes('RETURNING seq')) {
          return { rows: [{ seq: '42' } as Row], rowCount: 1 };
        }
        if (text.includes('latest_seq')) {
          return { rows: [{ latest_seq: '42' } as Row], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
      release(err?: Error | boolean): void {
        releases.push(err);
      },
    };

    const pool: PgPool = {
      async query<Row = Record<string, unknown>>(
        text: string,
        values?: readonly SqlParam[],
      ): Promise<PgQueryResult<Row>> {
        poolQueries.push({ sql: text, ...(values ? { params: values } : {}) });
        if (text.includes('FROM sync_devices WHERE id = $1')) {
          return {
            rows: [
              {
                id: 'dev-pg',
                name: 'PG Host',
                token_hash: hashSyncToken('x'),
                created_at: '2026-01-01T00:00:00.000Z',
                last_seen_at: '2026-01-01T00:00:00.000Z',
              } as Row,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
      async connect(): Promise<PgPoolClient> {
        return client;
      },
      async end(): Promise<void> {
        endCalled += 1;
      },
    };

    const store = await createSyncStore({
      dbUrl: 'postgres://user:secret@pg.internal:5432/orc_sync',
      pgPoolFactory: () => pool,
    });

    expect(store.driver).toBe('postgres');
    expect(store.targetDisplay).not.toContain('secret');
    expect(store.dbPath).toBeUndefined();

    // Verify DDL statements executed on init
    const ddlCombined = poolQueries.map((q) => q.sql).join('\n');
    expect(ddlCombined).toContain('BIGSERIAL PRIMARY KEY');
    expect(ddlCombined).toContain('CREATE TABLE IF NOT EXISTS sync_devices');
    expect(ddlCombined).toContain('CREATE TABLE IF NOT EXISTS sync_entities');
    expect(ddlCombined).toContain('CREATE TABLE IF NOT EXISTS sync_changelog');
    expect(postgresDialect.usesReturningForChangelogSeq).toBe(true);

    // Verify registerDevice rewrites placeholders to $1..$5
    await store.registerDevice({ deviceId: 'dev-pg', deviceName: 'PG Host' });
    const upsertDeviceQuery = poolQueries.find((q) => q.sql.includes('INSERT INTO sync_devices'));
    expect(upsertDeviceQuery?.sql).toContain('VALUES ($1, $2, $3, $4, $5)');
    expect(upsertDeviceQuery?.sql).toContain('ON CONFLICT(id) DO UPDATE');

    // Verify pushChanges runs BEGIN -> advisory lock -> upsert -> INSERT ... RETURNING seq -> COMMIT
    const pushRes = await store.pushChanges('dev-pg', [
      {
        entityType: 'domain',
        entityId: 'pg-dom',
        baseVersion: 0,
        op: 'upsert',
        payload: { slug: 'pg-dom', name: 'PG Domain', description: '' },
      },
    ]);
    expect(pushRes.accepted[0]?.seq).toBe(42);
    expect(pushRes.latestSeq).toBe(42);
    expect(txQueries[0]?.sql).toBe('BEGIN');
    expect(txQueries[1]?.sql).toContain('pg_advisory_xact_lock');
    expect(txQueries.some((q) => q.sql.includes('RETURNING seq') && q.sql.includes('$8'))).toBe(
      true,
    );
    expect(txQueries[txQueries.length - 1]?.sql).toBe('COMMIT');
    expect(releases).toEqual([undefined]);

    await store.close();
    expect(endCalled).toBe(1);
  });

  it('rolls back and releases failed client on transaction error', async () => {
    const txSql: string[] = [];
    const releases: Array<Error | boolean | undefined> = [];
    const driver = new PostgresSqlDriver({
      url: 'postgres://localhost/orc_sync',
      poolFactory: () => ({
        async query() {
          return { rows: [], rowCount: 0 };
        },
        async connect() {
          return {
            async query(text: string) {
              txSql.push(text);
              return { rows: [], rowCount: 0 };
            },
            release(err?: Error | boolean) {
              releases.push(err);
            },
          };
        },
        async end() {},
      }),
    });

    await expect(
      driver.withWriteTransaction(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(txSql).toEqual(['BEGIN', 'ROLLBACK']);
    expect(releases).toEqual([true]);
    await driver.close();
  });

  it('attaches an error listener to the created pg pool to avoid unhandled idle disconnects', async () => {
    let errorListener: ((err: Error) => void) | undefined;
    const origWrite = process.stderr.write.bind(process.stderr);
    const stderrChunks: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    try {
      class FakePool implements PgPool {
        async query() {
          return { rows: [], rowCount: 0 };
        }
        async connect(): Promise<PgPoolClient> {
          throw new Error('not used');
        }
        async end() {}
        on(event: 'error', listener: (err: Error) => void) {
          if (event === 'error') {
            errorListener = listener;
          }
          return this;
        }
      }

      const driver = new PostgresSqlDriver({
        url: 'postgres://localhost/orc_sync',
        moduleLoader: async () => ({ Pool: FakePool }),
      });

      await driver.initSchema(postgresDialect);
      expect(errorListener).toBeTypeOf('function');
      expect(() => errorListener!(new Error('idle disconnect'))).not.toThrow();
      expect(stderrChunks.join('')).toContain('idle disconnect');
      await driver.close();
    } finally {
      process.stderr.write = origWrite;
    }
  });

  it('throws an actionable install error when optional pg package is missing', async () => {
    const driver = new PostgresSqlDriver({
      url: 'postgres://localhost/orc_sync',
      moduleLoader: async () => {
        const err = new Error("Cannot find package 'pg'") as NodeJS.ErrnoException;
        err.code = 'ERR_MODULE_NOT_FOUND';
        throw err;
      },
    });
    await expect(driver.initSchema(postgresDialect)).rejects.toThrow(/pnpm add pg/i);
  });
});

// 5. MySQL dialect & driver unit tests (mock Pool/Connection)
describe('MysqlSqlDriver & mysqlDialect', () => {
  it('runs VARCHAR/LONGTEXT DDL, locks sync_write_lock FOR UPDATE, uses row-alias upsert, and reads insertId', async () => {
    const poolQueries: RecordedQuery[] = [];
    const txQueries: RecordedQuery[] = [];
    let began = 0;
    let committed = 0;
    let released = 0;
    let endCalled = 0;

    const conn: MysqlPoolConnection = {
      async query<T = unknown>(sql: string, values?: readonly SqlParam[]): Promise<[T, unknown]> {
        txQueries.push({ sql, ...(values ? { params: values } : {}) });
        if (sql.includes('sync_write_lock') && sql.includes('FOR UPDATE')) {
          return [[{ id: 1 }] as T, undefined];
        }
        if (sql.includes('FROM sync_entities')) {
          return [[] as T, undefined];
        }
        if (sql.includes('INSERT INTO sync_changelog')) {
          return [{ affectedRows: 1, insertId: 77 } satisfies MysqlResultSetHeader as T, undefined];
        }
        if (sql.includes('latest_seq')) {
          return [[{ latest_seq: 77 }] as T, undefined];
        }
        return [{ affectedRows: 1 } satisfies MysqlResultSetHeader as T, undefined];
      },
      async beginTransaction(): Promise<void> {
        began += 1;
      },
      async commit(): Promise<void> {
        committed += 1;
      },
      async rollback(): Promise<void> {},
      release(): void {
        released += 1;
      },
    };

    const pool: MysqlPool = {
      async query<T = unknown>(sql: string, values?: readonly SqlParam[]): Promise<[T, unknown]> {
        poolQueries.push({ sql, ...(values ? { params: values } : {}) });
        if (sql.includes('FROM sync_devices WHERE id = ?')) {
          return [
            [
              {
                id: 'dev-my',
                name: 'MySQL Host',
                token_hash: hashSyncToken('y'),
                created_at: '2026-01-01T00:00:00.000Z',
                last_seen_at: '2026-01-01T00:00:00.000Z',
              },
            ] as T,
            undefined,
          ];
        }
        return [{ affectedRows: 1 } satisfies MysqlResultSetHeader as T, undefined];
      },
      async getConnection(): Promise<MysqlPoolConnection> {
        return conn;
      },
      async end(): Promise<void> {
        endCalled += 1;
      },
    };

    const store = await createSyncStore({
      dbUrl: 'mysql://user:secret@mysql.internal:3306/orc_sync',
      mysqlPoolFactory: () => pool,
    });

    expect(store.driver).toBe('mysql');
    expect(store.targetDisplay).not.toContain('secret');
    expect(store.dbPath).toBeUndefined();

    // Verify MySQL 8+ DDL invariants
    const ddlCombined = poolQueries.map((q) => q.sql).join('\n');
    expect(ddlCombined).toContain('COLLATE=utf8mb4_bin');
    expect(ddlCombined).not.toContain('utf8mb4_unicode_ci');
    expect(ddlCombined).toContain('VARCHAR(64)');
    expect(ddlCombined).toContain('VARCHAR(191)');
    expect(ddlCombined).toContain('LONGTEXT');
    expect(ddlCombined).toContain('AUTO_INCREMENT');
    expect(ddlCombined).toContain('CREATE TABLE IF NOT EXISTS sync_write_lock');
    expect(ddlCombined).toContain('INSERT IGNORE INTO sync_write_lock (id) VALUES (1)');
    expect(ddlCombined).not.toContain('CREATE INDEX IF NOT EXISTS');

    // Verify MySQL 8+ row-alias upsert (avoids deprecated VALUES() function in UPDATE clause)
    expect(mysqlDialect.upsertDeviceSql).toContain('AS new_row');
    expect(mysqlDialect.upsertDeviceSql).not.toMatch(/ON DUPLICATE KEY UPDATE[\s\S]*VALUES\s*\(/i);
    expect(mysqlDialect.upsertEntitySql).toContain('AS new_row');
    expect(mysqlDialect.upsertEntitySql).not.toMatch(/ON DUPLICATE KEY UPDATE[\s\S]*VALUES\s*\(/i);

    await store.registerDevice({ deviceId: 'dev-my', deviceName: 'MySQL Host' });

    const pushRes = await store.pushChanges('dev-my', [
      {
        entityType: 'domain',
        entityId: 'my-dom',
        baseVersion: 0,
        op: 'upsert',
        payload: { slug: 'my-dom', name: 'MySQL Domain', description: '' },
      },
    ]);
    expect(pushRes.accepted[0]?.seq).toBe(77);
    expect(pushRes.latestSeq).toBe(77);
    expect(began).toBe(1);
    expect(committed).toBe(1);
    expect(released).toBe(1);
    expect(txQueries[0]?.sql).toBe('SELECT id FROM sync_write_lock WHERE id = 1 FOR UPDATE');

    await store.close();
    expect(endCalled).toBe(1);
  });

  it('rolls back and releases connection on transaction error', async () => {
    let rolledBack = 0;
    let released = 0;
    const driver = new MysqlSqlDriver({
      url: 'mysql://localhost/orc_sync',
      poolFactory: () => ({
        async query<T = unknown>(): Promise<[T, unknown]> {
          return [[] as T, undefined];
        },
        async getConnection() {
          return {
            async query<T = unknown>(): Promise<[T, unknown]> {
              return [[] as T, undefined];
            },
            async beginTransaction() {},
            async commit() {},
            async rollback() {
              rolledBack += 1;
            },
            release() {
              released += 1;
            },
          };
        },
        async end() {},
      }),
    });

    await expect(
      driver.withWriteTransaction(async () => {
        throw new Error('mysql-boom');
      }),
    ).rejects.toThrow('mysql-boom');
    expect(rolledBack).toBe(1);
    expect(released).toBe(1);
    await driver.close();
  });

  it('throws an actionable install error when optional mysql2 package is missing', async () => {
    const driver = new MysqlSqlDriver({
      url: 'mysql://localhost/orc_sync',
      moduleLoader: async () => {
        const err = new Error("Cannot find package 'mysql2'") as NodeJS.ErrnoException;
        err.code = 'ERR_MODULE_NOT_FOUND';
        throw err;
      },
    });
    await expect(driver.initSchema(mysqlDialect)).rejects.toThrow(/pnpm add mysql2/i);
  });
});

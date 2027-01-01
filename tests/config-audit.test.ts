import { describe, expect, it } from 'vitest';
import {
  LATEST_MIGRATION_VERSION,
  SqliteStore,
} from '../src/adapters/storage/sqlite-store.js';
import type { SecretStore } from '../src/adapters/secrets/secret-store.js';
import type { SyncTransport } from '../src/adapters/sync/http-sync-client.js';
import { ConfigAuditService } from '../src/app/config-audit-service.js';
import { OrcApp } from '../src/app/orc-app.js';
import { SyncService } from '../src/app/sync-service.js';
import {
  CONFIG_AUDIT_REDACTED_VALUE,
  ConfigAuditConflictError,
  getConfigAuditContext,
  maskSensitiveConfigValue,
  runWithConfigAuditContext,
} from '../src/domain/config-audit.js';
import { DEFAULT_SYNC_TOKEN_SECRET_REF, SYNC_CONFIG_SETTING_KEY } from '../src/domain/sync.js';

function createInMemorySecretStore(initial: Record<string, string> = {}): SecretStore {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (ref) => map.get(ref),
    resolveSecret: (ref) => map.get(ref),
    resolveSecretAsync: async (ref) => map.get(ref),
    set: (ref, value) => {
      map.set(ref, value);
    },
    delete: (ref) => map.delete(ref),
    has: (ref) => map.has(ref),
    listRefs: () => Array.from(map.keys()),
  };
}

describe('config audit & rollback core (v28)', () => {
  it('migrates to v28 with config_audit_logs table and indexes', () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(28);
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const table = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='config_audit_logs'")
        .get() as { name?: string } | undefined;
      expect(table?.name).toBe('config_audit_logs');

      const indexes = store.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='config_audit_logs'",
        )
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexes.map((i) => i.name));
      expect(indexNames.has('idx_config_audit_logs_created_seq')).toBe(true);
      expect(indexNames.has('idx_config_audit_logs_entity_seq')).toBe(true);
      expect(indexNames.has('idx_config_audit_logs_batch')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('propagates AsyncLocalStorage context across nested and async calls and supports suppress', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const service = new ConfigAuditService(store);
    try {
      expect(getConfigAuditContext()).toBeUndefined();

      await runWithConfigAuditContext({ source: 'cli', actor: 'wii', batchId: 'b_async' }, async () => {
        expect(getConfigAuditContext()).toEqual({
          source: 'cli',
          actor: 'wii',
          batchId: 'b_async',
        });
        await Promise.resolve();
        runWithConfigAuditContext({ reason: 'nested update' }, () => {
          store.setSetting('ui_preferences', { theme: 'dark' });
        });
        runWithConfigAuditContext({ suppress: true }, () => {
          store.setSetting('suppressed_key', { hidden: true });
        });
      });

      const logs = service.list();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        entityType: 'setting',
        entityKey: 'ui_preferences',
        action: 'create',
        source: 'cli',
        actor: 'wii',
        reason: 'nested update',
        batchId: 'b_async',
      });
    } finally {
      store.close();
    }
  });

  it('audits domains, local_domain_overrides, providers, and settings with idempotent dedup and cache key filtering', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const service = new ConfigAuditService(store);
    try {
      // 1. Runtime cache keys are ignored
      store.setSetting('main_user_message_summaries', { s1: 'hello' });
      store.setSetting('provider_model_meta', { openai: { models: ['gpt-5'] } });
      store.deleteSetting('main_user_message_summaries');
      store.deleteSetting('provider_model_meta');
      expect(service.list()).toHaveLength(0);

      // 2. Settings create + idempotent no-op (different key order) + update + delete
      store.setSetting('review_preferences', { b: 2, a: 1 });
      store.setSetting('review_preferences', { a: 1, b: 2 }); // canonical no-op
      store.setSetting('review_preferences', { a: 1, b: 3 });
      store.deleteSetting('review_preferences');

      const settingLogs = service.list({ entityType: 'setting', entityKey: 'review_preferences' });
      expect(settingLogs.map((l) => l.action)).toEqual(['delete', 'update', 'create']);

      // 3. Providers create + no-op + update + delete
      store.upsertProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        secretRef: 'provider:openai',
        defaultModel: 'gpt-5',
        models: ['gpt-5'],
        enabled: true,
      });
      // Idempotent upsert
      store.upsertProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        secretRef: 'provider:openai',
        defaultModel: 'gpt-5',
        models: ['gpt-5'],
        enabled: true,
      });
      store.upsertProvider({
        id: 'openai',
        name: 'OpenAI Prod',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        secretRef: 'provider:openai',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-5-mini'],
        enabled: true,
      });
      store.deleteProvider('openai');

      const providerLogs = service.list({ entityType: 'provider', entityKey: 'openai' });
      expect(providerLogs.map((l) => l.action)).toEqual(['delete', 'update', 'create']);

      // 4. Domains + local_domain_overrides: create, no-op update, real update, setActiveDomain, delete
      store.createDomain({
        slug: 'work',
        name: 'Work',
        description: 'Work domain',
        defaultCwd: '/tmp/work',
      });
      // No-op update
      store.updateDomain('work', { name: 'Work' });
      // Real update
      store.updateDomain('work', { name: 'Work Updated', defaultCwd: '/tmp/work2' });
      // Activate work, then no-op activate work again, then switch back to default
      store.setActiveDomain('work');
      const countAfterActivate = service.list().length;
      store.setActiveDomain('work'); // no-op
      expect(service.list().length).toBe(countAfterActivate);
      store.setActiveDomain('default');
      store.deleteDomain('work');

      const workDomainLogs = service.list({ entityType: 'domain', entityKey: 'work' });
      expect(workDomainLogs.map((l) => l.action)).toEqual([
        'delete',
        'update', // deactivated
        'update', // activated
        'update', // name + cwd
        'create',
      ]);

      const workOverrideLogs = service.list({
        entityType: 'local_domain_override',
        entityKey: 'work',
      });
      expect(workOverrideLogs.map((l) => l.action)).toEqual([
        'delete',
        'update', // deactivated
        'update', // activated
        'update', // cwd changed
        'create',
      ]);
    } finally {
      store.close();
    }
  });

  it('masks sensitive values in diff display while preserving reference keys and raw DB snapshots for rollback', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const service = new ConfigAuditService(store);
    try {
      const initialVal = {
        api_key: 'sk-old-secret-123',
        clientSecret: 'cs-old',
        secret_ref: 'vault:prod/key',
        apiKeyEnv: 'MY_API_KEY',
        headers: {
          Authorization: 'Bearer old-token',
          'X-Client': 'orc',
        },
      };
      const updatedVal = {
        api_key: 'sk-new-secret-456',
        clientSecret: 'cs-new',
        secret_ref: 'vault:prod/key-v2',
        apiKeyEnv: 'MY_API_KEY_V2',
        headers: {
          Authorization: 'Bearer new-token',
          'X-Client': 'orc',
        },
      };

      store.setSetting('external_mcp_servers', initialVal);
      store.setSetting('external_mcp_servers', updatedVal);

      const [updateLog] = service.list({
        entityType: 'setting',
        entityKey: 'external_mcp_servers',
        action: 'update',
      });
      expect(updateLog).toBeDefined();

      // Raw DB retains exact unmasked values
      expect(updateLog!.beforeJson).toContain('sk-old-secret-123');
      expect(updateLog!.afterJson).toContain('sk-new-secret-456');

      // Display diff masks sensitive fields but preserves secret_ref & apiKeyEnv
      const diff = service.diff(updateLog!.id);
      expect(diff).toBeDefined();
      expect(diff!.before).toEqual({
        api_key: CONFIG_AUDIT_REDACTED_VALUE,
        clientSecret: CONFIG_AUDIT_REDACTED_VALUE,
        secret_ref: 'vault:prod/key',
        apiKeyEnv: 'MY_API_KEY',
        headers: {
          Authorization: CONFIG_AUDIT_REDACTED_VALUE,
          'X-Client': 'orc',
        },
      });
      expect(diff!.after).toEqual({
        api_key: CONFIG_AUDIT_REDACTED_VALUE,
        clientSecret: CONFIG_AUDIT_REDACTED_VALUE,
        secret_ref: 'vault:prod/key-v2',
        apiKeyEnv: 'MY_API_KEY_V2',
        headers: {
          Authorization: CONFIG_AUDIT_REDACTED_VALUE,
          'X-Client': 'orc',
        },
      });

      // Helper direct check
      expect(
        maskSensitiveConfigValue({
          password: 'pw',
          token: 'tok',
          apiKey: 'ak',
          api_key_env: 'ENV_NAME',
          secretRef: 'senv:foo',
        }),
      ).toEqual({
        password: CONFIG_AUDIT_REDACTED_VALUE,
        token: CONFIG_AUDIT_REDACTED_VALUE,
        apiKey: CONFIG_AUDIT_REDACTED_VALUE,
        api_key_env: 'ENV_NAME',
        secretRef: 'senv:foo',
      });

      // Rollback restores exact raw unmasked values from DB
      const rb = service.rollback(updateLog!.id, { reason: 'restore secret' });
      expect(rb.dryRun).toBe(false);
      expect(store.getSetting('external_mcp_servers')).toEqual(initialVal);
    } finally {
      store.close();
    }
  });

  it('supports single-entry rollback for create/update/delete, drift conflict check, force, dry-run, and append-only audit log', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const service = new ConfigAuditService(store);
    try {
      // 1. Undo create (deletes entity)
      store.upsertProvider({
        id: 'p1',
        name: 'Provider 1',
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5'],
        enabled: true,
      });
      const [createLog] = service.list({ entityType: 'provider', entityKey: 'p1', action: 'create' });
      expect(createLog).toBeDefined();

      // Dry-run does not mutate DB or insert rollback log
      const dryRes = service.rollback(createLog!.id, { dryRun: true });
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.items).toEqual([
        {
          targetAuditId: createLog!.id,
          entityType: 'provider',
          entityKey: 'p1',
          originalAction: 'create',
          operation: 'delete',
          drifted: false,
        },
      ]);
      expect(dryRes.auditEntries).toHaveLength(0);
      expect(store.getProvider('p1')).toBeDefined();

      const beforeCount = service.list().length;
      const undoCreate = service.rollback(createLog!.id, { reason: 'undo p1 create' });
      expect(store.getProvider('p1')).toBeUndefined();
      // Only 1 new append-only rollback entry was written (no duplicate delete entry)
      expect(service.list().length).toBe(beforeCount + 1);
      expect(undoCreate.auditEntries).toHaveLength(1);
      expect(undoCreate.auditEntries[0]).toMatchObject({
        entityType: 'provider',
        entityKey: 'p1',
        action: 'rollback',
        source: 'rollback',
        rollbackOfId: createLog!.id,
        reason: 'undo p1 create',
      });

      // 2. Undo update + drift conflict detection
      store.setSetting('role_profiles', { coder: { model: 'v1' } });
      store.setSetting('role_profiles', { coder: { model: 'v2' } });
      const [v2Log] = service.list({ entityType: 'setting', entityKey: 'role_profiles', action: 'update' });
      store.setSetting('role_profiles', { coder: { model: 'v3' } });

      // Trying to roll back v2 when current is v3 throws ConfigAuditConflictError
      expect(() => service.rollback(v2Log!.id)).toThrow(ConfigAuditConflictError);
      expect(store.getSetting('role_profiles')).toEqual({ coder: { model: 'v3' } });

      // Force rollback succeeds and restores v1
      const forcedRb = service.rollback(v2Log!.id, { force: true, reason: 'force restore v1' });
      expect(forcedRb.forced).toBe(true);
      expect(forcedRb.items[0]?.drifted).toBe(true);
      expect(store.getSetting('role_profiles')).toEqual({ coder: { model: 'v1' } });

      // 3. Undo delete (recreates deleted domain with original id)
      const createdDomain = store.createDomain({
        slug: 'lab',
        name: 'Lab',
        description: 'Experiment',
        defaultCwd: '/tmp/lab',
      });
      store.deleteDomain('lab');
      expect(store.getDomainBySlug('lab')).toBeUndefined();

      const [delDomainLog] = service.list({ entityType: 'domain', entityKey: 'lab', action: 'delete' });
      expect(delDomainLog).toBeDefined();
      const recreateRes = service.rollback(delDomainLog!.id);
      expect(recreateRes.items[0]?.operation).toBe('recreate');
      const restored = store.getDomainBySlug('lab');
      expect(restored).toBeDefined();
      expect(restored!.id).toBe(createdDomain.id);
      expect(restored!.name).toBe('Lab');
    } finally {
      store.close();
    }
  });

  it('rolls back an entire batch in reverse seq order atomically and supports dry-run', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const service = new ConfigAuditService(store);
    try {
      store.setSetting('k1', { v: 0 });

      runWithConfigAuditContext({ source: 'cli', batchId: 'batch_1' }, () => {
        store.setSetting('k1', { v: 1 });
        store.setSetting('k1', { v: 2 });
        store.setSetting('k2', { created: true });
      });

      // Dry-run simulates multi-step reverse rollback on k1 without mutating DB
      const dry = service.rollbackBatch('batch_1', { dryRun: true });
      expect(dry.dryRun).toBe(true);
      expect(dry.items).toHaveLength(3);
      expect(dry.items.map((i) => `${i.entityKey}:${i.operation}`)).toEqual([
        'k2:delete',
        'k1:restore',
        'k1:restore',
      ]);
      expect(store.getSetting('k1')).toEqual({ v: 2 });
      expect(store.getSetting('k2')).toEqual({ created: true });

      // Introduce drift on k2 -> batch rollback must fail atomically (k1 stays v2)
      store.setSetting('k2', { created: false });
      expect(() => service.rollbackBatch('batch_1')).toThrow(ConfigAuditConflictError);
      expect(store.getSetting('k1')).toEqual({ v: 2 });
      expect(store.getSetting('k2')).toEqual({ created: false });

      // Restore k2 to drifted-free state or force rollback
      const real = service.rollbackBatch('batch_1', { force: true, reason: 'revert batch_1' });
      expect(real.dryRun).toBe(false);
      expect(real.batchId).toBeDefined();
      expect(real.auditEntries).toHaveLength(3);
      expect(real.auditEntries.every((e) => e.action === 'rollback' && e.source === 'rollback')).toBe(
        true,
      );
      expect(store.getSetting('k1')).toEqual({ v: 0 });
      expect(store.getSetting('k2')).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('groups SyncService.pull config writes under source=sync and a shared batch_id', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const audit = new ConfigAuditService(store);
    const secrets = createInMemorySecretStore({
      [DEFAULT_SYNC_TOKEN_SECRET_REF]: 'orc_sync_test_token',
    });

    const fakeTransport: SyncTransport = {
      bootstrap: async () => {
        throw new Error('unused');
      },
      getChanges: async () => ({
        changes: [
          {
            seq: 1,
            entityType: 'domain',
            entityId: 'synced-dom',
            domainSlug: 'synced-dom',
            op: 'upsert',
            version: 1,
            deviceId: 'dev_remote',
            updatedAt: new Date().toISOString(),
            payload: {
              slug: 'synced-dom',
              name: 'Synced Domain',
              description: 'From remote',
            },
          },
          {
            seq: 2,
            entityType: 'provider',
            entityId: 'synced-prov',
            op: 'upsert',
            version: 1,
            deviceId: 'dev_remote',
            updatedAt: new Date().toISOString(),
            payload: {
              id: 'synced-prov',
              name: 'Synced Provider',
              kind: 'openai-compatible',
              baseUrl: 'https://example.invalid/v1',
              defaultModel: 'gpt-5',
              models: ['gpt-5'],
              enabled: true,
            },
          },
          {
            seq: 3,
            entityType: 'setting',
            entityId: 'review_preferences',
            op: 'upsert',
            version: 1,
            deviceId: 'dev_remote',
            updatedAt: new Date().toISOString(),
            payload: { value: { strict: true } },
          },
        ],
        nextSeq: 3,
        latestSeq: 3,
        hasMore: false,
      }),
      pushChanges: async () => {
        throw new Error('unused');
      },
    };

    try {
      store.setSetting(SYNC_CONFIG_SETTING_KEY, {
        serverUrl: 'http://sync.invalid',
        deviceId: 'dev_local',
        deviceName: 'Local',
        tokenSecretRef: DEFAULT_SYNC_TOKEN_SECRET_REF,
        lastSeq: 0,
        conflictStrategy: 'lww',
        excludeDomains: [],
        syncTasks: false,
        autoSync: false,
      });

      const sync = new SyncService(store, secrets, { client: fakeTransport });
      const pullRes = await sync.pull();
      expect(pullRes.applied).toBe(3);

      const syncLogs = audit.list({ source: 'sync' });
      expect(syncLogs.length).toBeGreaterThanOrEqual(3);
      const batchIds = new Set(syncLogs.map((l) => l.batchId));
      expect(batchIds.size).toBe(1);
      const pullBatchId = syncLogs[0]!.batchId!;
      expect(pullBatchId).toMatch(/^sync_pull_/u);

      // Rolling back the sync pull batch cleanly reverts all pulled entities
      audit.rollbackBatch(pullBatchId, { reason: 'undo sync pull' });
      expect(store.getDomainBySlug('synced-dom')).toBeUndefined();
      expect(store.getProvider('synced-prov')).toBeUndefined();
      expect(store.getSetting('review_preferences')).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('prunes old audit logs by keepDays and keepCount and wires OrcApp.configAudit', () => {
    const app = new OrcApp({ dbPath: ':memory:' });
    try {
      const nowMs = Date.parse('2026-06-15T00:00:00.000Z');
      app.store.insertConfigAuditLog({
        entityType: 'setting',
        entityKey: 'old_1',
        action: 'create',
        beforeJson: null,
        afterJson: '1',
        source: 'system',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      app.store.insertConfigAuditLog({
        entityType: 'setting',
        entityKey: 'recent_1',
        action: 'create',
        beforeJson: null,
        afterJson: '2',
        source: 'system',
        createdAt: '2026-06-10T00:00:00.000Z',
      });
      app.store.insertConfigAuditLog({
        entityType: 'setting',
        entityKey: 'recent_2',
        action: 'create',
        beforeJson: null,
        afterJson: '3',
        source: 'system',
        createdAt: '2026-06-12T00:00:00.000Z',
      });
      app.store.insertConfigAuditLog({
        entityType: 'setting',
        entityKey: 'recent_3',
        action: 'create',
        beforeJson: null,
        afterJson: '4',
        source: 'system',
        createdAt: '2026-06-14T00:00:00.000Z',
      });

      const byDays = app.configAudit.prune({ keepDays: 30, nowMs });
      expect(byDays).toEqual({ deleted: 1, remaining: 3 });

      const byCount = app.configAudit.prune({ keepCount: 2, nowMs });
      expect(byCount).toEqual({ deleted: 1, remaining: 2 });
      expect(app.configAudit.list().map((e) => e.entityKey)).toEqual(['recent_3', 'recent_2']);
    } finally {
      app.close();
    }
  });
});

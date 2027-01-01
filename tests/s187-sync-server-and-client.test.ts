import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import {
  sanitizeDomainForSync,
  sanitizeProviderForSync,
  sanitizeSettingForSync,
  SYNCABLE_SETTING_KEYS,
  validateSyncPayloadNoSecrets,
} from '../src/domain/sync.js';
import { createOrcSyncServer, type OrcSyncServerHandle } from '../src/server/sync-server.js';
import { hashSyncToken } from '../src/server/sync-store.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const liveServers: OrcSyncServerHandle[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(bootstrapToken = 'test-bootstrap-secret-token'): Promise<{
  readonly server: OrcSyncServerHandle;
  readonly dbPath: string;
}> {
  const dir = await makeTempDir('orc-s187-sync-server-');
  const dbPath = path.join(dir, 'orc-sync.db');
  const server = await createOrcSyncServer({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    bootstrapToken,
  });
  liveServers.push(server);
  return { server, dbPath };
}

afterEach(async () => {
  while (liveServers.length > 0) {
    const srv = liveServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function runCliJson(orcHome: string, argv: string[]): Promise<Record<string, unknown>> {
  const prevHome = process.env['ORC_HOME'];
  process.env['ORC_HOME'] = orcHome;
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cli = buildCli(() => createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} }));
    cli.exitOverride();
    await cli.parseAsync(['node', 'orc', '-y', ...argv]);
    return JSON.parse(chunks.join('')) as Record<string, unknown>;
  } finally {
    process.stdout.write = origWrite;
    if (prevHome === undefined) {
      delete process.env['ORC_HOME'];
    } else {
      process.env['ORC_HOME'] = prevHome;
    }
  }
}

describe('S-187 Phase 2 · Sync domain sanitization & secret-leak guardrails', () => {
  it('strips machine-local domain fields, strips provider plaintext secrets, and filters settings whitelist', () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(21);

    const sanitizedDomain = sanitizeDomainForSync({
      slug: 'Team-Prod',
      name: 'Team Prod',
      description: 'Shared team domain',
      systemPrompt: 'Follow MR policy',
      allowedProviders: ['openai'],
      envPassthrough: ['NODE_ENV'],
      policy: {
        delivery: {
          mode: 'mr_required',
          releaseStages: ['merge_mr', 'canary'],
          approvalRequiredStages: ['canary'],
        },
        safety: { permissionMode: 'ask', dangerGuard: 'strict', useWorktree: true },
      },
      // Simulate runtime extra machine-local properties
      ...({
        defaultCwd: '/home/alice/secret-workspace',
        isActive: true,
      } as Record<string, unknown>),
    });
    expect(sanitizedDomain.slug).toBe('team-prod');
    expect('defaultCwd' in sanitizedDomain).toBe(false);
    expect('isActive' in sanitizedDomain).toBe(false);
    expect(sanitizedDomain.policy?.delivery?.mode).toBe('mr_required');

    const sanitizedProvider = sanitizeProviderForSync({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      secretRef: 'provider:openai',
      defaultModel: 'gpt-4.1',
      models: ['gpt-4.1'],
      enabled: true,
      ...({ apiKey: 'test-placeholder-api-key-stripped' } as Record<string, unknown>),
    });
    expect(sanitizedProvider.apiKeyEnv).toBe('OPENAI_API_KEY');
    expect(sanitizedProvider.secretRef).toBe('provider:openai');
    expect('apiKey' in sanitizedProvider).toBe(false);

    // Whitelisted settings pass; local-only settings return undefined
    expect(SYNCABLE_SETTING_KEYS).toContain('review_preferences');
    expect(SYNCABLE_SETTING_KEYS).not.toContain('sync_config');
    expect(SYNCABLE_SETTING_KEYS).not.toContain('harnix_settings');
    expect(sanitizeSettingForSync('sync_config', { lastSeq: 1 })).toBeUndefined();
    expect(sanitizeSettingForSync('provider_model_meta', { foo: 'bar' })).toBeUndefined();

    const uiSanitized = sanitizeSettingForSync('ui_preferences', {
      deliveryMode: 'confirm_all',
      language: 'en',
      lastBoardTab: 'archive',
      showSessionSidebar: false,
      expandDetails: true,
    });
    expect(uiSanitized?.value).toEqual({
      deliveryMode: 'confirm_all',
      language: 'en',
    });

    // Secret-leak validator catches forbidden keys, headers, env entries, and raw tokens
    expect(
      validateSyncPayloadNoSecrets({
        id: 'openai',
        apiKeyEnv: 'OPENAI_API_KEY',
        secretRef: 'provider:openai',
        headers: { Authorization: '${MCP_AUTH}' },
      }).ok,
    ).toBe(true);

    expect(
      validateSyncPayloadNoSecrets({
        apiKey: 'plain-key',
      }).ok,
    ).toBe(false);
    expect(
      validateSyncPayloadNoSecrets({
        guidelines: 'Use sk-proj-1234567890abcdefghijklmno directly',
      }).ok,
    ).toBe(false);
    expect(
      validateSyncPayloadNoSecrets({
        headers: { Authorization: 'Bearer super_secret_token_value_12345' },
      }).ok,
    ).toBe(false);
    expect(
      validateSyncPayloadNoSecrets({
        env: { GITHUB_TOKEN: 'raw_unprefixed_token_value' },
      }).ok,
    ).toBe(false);
    expect(
      validateSyncPayloadNoSecrets({
        note: 'orc_sync_0123456789abcdef0123456789abcdef',
      }).ok,
    ).toBe(false);
  });
});

describe('S-187 Phase 2 · Live HTTP+SQLite Sync Server API', () => {
  it('enforces healthz, timing-safe registration, SHA-256 token storage, pagination, optimistic locks & secret rejection', async () => {
    const bootstrapToken = 'boot-token-xyz-987654';
    const { server, dbPath } = await startTestServer(bootstrapToken);

    // 1. GET /api/v1/healthz (unauthenticated)
    const healthRes = await fetch(`${server.url}/api/v1/healthz`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health).toMatchObject({
      status: 'ok',
      service: 'orc-sync',
      protocolVersion: 'v1',
      latestSeq: 0,
    });

    // 2. Reject invalid bootstrapToken
    const badReg = await fetch(`${server.url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'dev-a', bootstrapToken: 'wrong-token' }),
    });
    expect(badReg.status).toBe(401);

    // 3. Register two devices & verify ONLY SHA-256 token hash is stored in SQLite
    const regARes = await fetch(`${server.url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-a', deviceName: 'Host A', bootstrapToken }),
    });
    expect(regARes.status).toBe(201);
    const regA = (await regARes.json()) as { deviceId: string; token: string };
    expect(regA.deviceId).toBe('dev-a');
    expect(regA.token.startsWith('orc_sync_')).toBe(true);

    const regBRes = await fetch(`${server.url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-b', deviceName: 'Host B', bootstrapToken }),
    });
    expect(regBRes.status).toBe(201);
    const regB = (await regBRes.json()) as { deviceId: string; token: string };

    const inspectDb = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      const row = inspectDb
        .prepare('SELECT id, token_hash FROM sync_devices WHERE id = ?')
        .get('dev-a') as { id: string; token_hash: string };
      expect(row.token_hash).toBe(hashSyncToken(regA.token));
      expect(row.token_hash).not.toBe(regA.token);
    } finally {
      inspectDb.close();
    }

    // 4. Auth checks on sync endpoints
    const unauthChanges = await fetch(`${server.url}/api/v1/sync/changes`);
    expect(unauthChanges.status).toBe(401);

    const mismatchDevicePush = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.token}`,
      },
      body: JSON.stringify({ deviceId: 'dev-b', changes: [] }),
    });
    expect(mismatchDevicePush.status).toBe(403);

    // 5. Reject plaintext secret payloads, local domain fields, and non-whitelisted settings
    const secretPush = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.token}`,
      },
      body: JSON.stringify({
        deviceId: 'dev-a',
        changes: [
          {
            entityType: 'provider',
            entityId: 'openai',
            baseVersion: 0,
            op: 'upsert',
            payload: {
              id: 'openai',
              name: 'OpenAI',
              apiKey: 'sk-proj-leaked-secret-value-1234567890',
            },
          },
        ],
      }),
    });
    expect(secretPush.status).toBe(400);
    const secretErr = (await secretPush.json()) as { error: string };
    expect(secretErr.error).toBe('secret_leak_rejected');

    const localFieldPush = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.token}`,
      },
      body: JSON.stringify({
        deviceId: 'dev-a',
        changes: [
          {
            entityType: 'domain',
            entityId: 'work',
            baseVersion: 0,
            op: 'upsert',
            payload: { slug: 'work', name: 'Work', defaultCwd: '/tmp/local-path' },
          },
        ],
      }),
    });
    expect(localFieldPush.status).toBe(400);
    expect(((await localFieldPush.json()) as { error: string }).error).toBe(
      'local_field_forbidden',
    );

    const unsyncableSettingPush = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.token}`,
      },
      body: JSON.stringify({
        deviceId: 'dev-a',
        changes: [
          {
            entityType: 'setting',
            entityId: 'sync_config',
            baseVersion: 0,
            op: 'upsert',
            payload: { key: 'sync_config', value: {} },
          },
        ],
      }),
    });
    expect(unsyncableSettingPush.status).toBe(400);
    expect(((await unsyncableSettingPush.json()) as { error: string }).error).toBe(
      'unsyncable_setting',
    );

    // 6. Push 3 valid entities, verify cursor pagination + domain filtering + optimistic lock conflict
    const push1 = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.token}`,
      },
      body: JSON.stringify({
        deviceId: 'dev-a',
        changes: [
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
            entityType: 'setting',
            entityId: 'review_preferences',
            baseVersion: 0,
            op: 'upsert',
            payload: { key: 'review_preferences', value: { defaultEngine: 'builtin' } },
          },
        ],
      }),
    });
    expect(push1.status).toBe(200);
    const push1Body = (await push1.json()) as {
      accepted: Array<{ seq: number; version: number }>;
      conflicts: unknown[];
      latestSeq: number;
    };
    expect(push1Body.accepted).toHaveLength(3);
    expect(push1Body.conflicts).toHaveLength(0);
    expect(push1Body.latestSeq).toBe(3);

    // Cursor pagination with limit=2 and excludeDomains=beta
    const page1Res = await fetch(
      `${server.url}/api/v1/sync/changes?since=0&limit=1&excludeDomains=beta`,
      { headers: { Authorization: `Bearer ${regB.token}` } },
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      changes: Array<{ entityId: string; seq: number }>;
      hasMore: boolean;
      nextSeq: number;
      latestSeq: number;
    };
    expect(page1.changes.map((c) => c.entityId)).toEqual(['alpha']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextSeq).toBe(1);
    expect(page1.latestSeq).toBe(3);

    const page2Res = await fetch(
      `${server.url}/api/v1/sync/changes?since=${page1.nextSeq}&limit=5&excludeDomains=beta`,
      { headers: { Authorization: `Bearer ${regB.token}` } },
    );
    const page2 = (await page2Res.json()) as {
      changes: Array<{ entityId: string }>;
      hasMore: boolean;
      nextSeq: number;
    };
    expect(page2.changes.map((c) => c.entityId)).toEqual(['review_preferences']);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextSeq).toBe(3);

    // Optimistic lock conflict: Device B pushes alpha with stale baseVersion=0 (server is v1)
    const conflictPush = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regB.token}`,
      },
      body: JSON.stringify({
        deviceId: 'dev-b',
        changes: [
          {
            entityType: 'domain',
            entityId: 'alpha',
            baseVersion: 0,
            op: 'upsert',
            payload: { slug: 'alpha', name: 'Alpha Stale', description: '' },
          },
        ],
      }),
    });
    expect(conflictPush.status).toBe(200);
    const conflictBody = (await conflictPush.json()) as {
      accepted: unknown[];
      conflicts: Array<{ entityId: string; baseVersion: number; remoteVersion: number }>;
    };
    expect(conflictBody.accepted).toHaveLength(0);
    expect(conflictBody.conflicts).toHaveLength(1);
    expect(conflictBody.conflicts[0]).toMatchObject({
      entityId: 'alpha',
      baseVersion: 0,
      remoteVersion: 1,
    });
  });
});

describe('S-187 Phase 2 · Two-Device E2E Sync, Isolation, Conflicts & CLI', () => {
  it('syncs Tier 1 config from Device A to Device B without leaking defaultCwd, isActive, or plaintext secrets', async () => {
    const bootstrapToken = 'e2e-bootstrap-token-001';
    const { server, dbPath: serverDbPath } = await startTestServer(bootstrapToken);
    const homeA = await makeTempDir('orc-s187-dev-a-');
    const homeB = await makeTempDir('orc-s187-dev-b-');
    const plaintextApiKey = 'sk-proj-deviceA-top-secret-key-999988887777';

    const appA = createOrcApp({
      orcHome: homeA,
      bridge: new FakeBridge(),
      env: { OPENAI_API_KEY: plaintextApiKey },
    });
    const appB = createOrcApp({
      orcHome: homeB,
      bridge: new FakeBridge(),
      env: {},
    });

    try {
      // Configure Device A with custom domain, DomainPolicy, local cwd, provider secretRef + plaintext secret, and settings
      appA.domains.create({
        slug: 'acme-prod',
        name: 'Acme Production',
        description: 'Regulated production workspace',
        defaultCwd: '/home/device-a/repos/acme',
        envPassthrough: ['NODE_ENV', 'TZ'],
        policy: {
          delivery: {
            mode: 'mr_required',
            mergeStrategy: 'squash_mr',
            protectDefaultBranch: true,
            releaseStages: ['merge_mr', 'build', 'canary', 'full_rollout'],
            approvalRequiredStages: ['canary', 'full_rollout'],
          },
          safety: {
            permissionMode: 'ask',
            dangerGuard: 'strict',
            useWorktree: true,
          },
          guidelines: 'Never push directly to main.',
        },
      });
      appA.domains.use('acme-prod');
      appA.store.upsertProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        secretRef: 'provider:openai',
        defaultModel: 'gpt-4.1',
        models: ['gpt-4.1', 'gpt-4.1-mini'],
        enabled: true,
      });
      appA.secrets.set('provider:openai', plaintextApiKey);
      appA.store.setSetting('review_preferences', {
        defaultEngine: 'builtin',
        saveByDefault: true,
      });
      appA.store.setSetting('ui_preferences', {
        deliveryMode: 'confirm_all',
        language: 'en',
        lastBoardTab: 'archive',
        showSessionSidebar: false,
      });
      // Non-whitelisted local cache setting
      appA.store.setSetting('provider_model_meta', { localOnly: true });

      // Bootstrap Device A and push
      const bootA = await appA.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'workstation-a',
      });
      const pushA = await appA.sync.push();
      expect(pushA.accepted.length).toBeGreaterThanOrEqual(4);
      expect(pushA.conflicts).toHaveLength(0);

      // Device A token must live in SecretStore, never in orc.db
      const tokenA = appA.secrets.get(bootA.tokenSecretRef);
      expect(tokenA?.startsWith('orc_sync_')).toBe(true);
      const rawSyncConfigA = JSON.stringify(appA.store.getSetting('sync_config'));
      expect(rawSyncConfigA).not.toContain(tokenA!);
      expect(rawSyncConfigA).not.toContain(bootstrapToken);

      // Bootstrap fresh Device B -> should pull Device A's Tier 1 config automatically
      const bootB = await appB.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'laptop-b',
      });
      expect(bootB.pull.applied).toBeGreaterThanOrEqual(4);
      expect(bootB.pull.conflicts).toHaveLength(0);

      // Verify synced domain + policy on Device B, with machine-local fields stripped
      const acmeB = appB.domains.get('acme-prod');
      expect(acmeB).toBeDefined();
      expect(acmeB?.name).toBe('Acme Production');
      expect(acmeB?.envPassthrough).toEqual(['NODE_ENV', 'TZ']);
      expect(acmeB?.policy).toEqual({
        delivery: {
          mode: 'mr_required',
          mergeStrategy: 'squash_mr',
          protectDefaultBranch: true,
          releaseStages: ['merge_mr', 'build', 'canary', 'full_rollout'],
          approvalRequiredStages: ['canary', 'full_rollout'],
        },
        safety: {
          permissionMode: 'ask',
          dangerGuard: 'strict',
          useWorktree: true,
        },
        guidelines: 'Never push directly to main.',
      });
      expect(acmeB?.defaultCwd).toBeUndefined();
      expect(acmeB?.isActive).toBe(false);
      expect(appB.domains.getActive().slug).toBe('default');

      // Verify synced provider reference & whitelisted settings on Device B
      const openaiB = appB.store.getProvider('openai');
      expect(openaiB).toMatchObject({
        id: 'openai',
        apiKeyEnv: 'OPENAI_API_KEY',
        secretRef: 'provider:openai',
        defaultModel: 'gpt-4.1',
      });
      expect(appB.store.getSetting('review_preferences')).toEqual({
        defaultEngine: 'builtin',
        saveByDefault: true,
      });
      expect(appB.getUiPreferences().deliveryMode).toBe('confirm_all');
      expect(appB.getUiPreferences().lastBoardTab).toBe('sessions');
      expect(appB.getUiPreferences().showSessionSidebar).toBe(true);
      expect(appB.store.getSetting('provider_model_meta')).toBeUndefined();

      // Verify post-bootstrap readiness reports missing defaultCwd & missing local credentials
      expect(bootB.missingDomainCwds.map((d) => d.slug)).toContain('acme-prod');
      expect(bootB.missingProviderCredentials.map((p) => p.providerId)).toContain('openai');

      // Verify plaintext secret NEVER leaked to server DB, Device B DB, or Device B secrets.json
      const serverDbBytes = await fs.readFile(serverDbPath);
      const devBDbBytes = await fs.readFile(path.join(homeB, 'orc.db'));
      const devBSecretsText = await fs.readFile(path.join(homeB, 'secrets.json'), 'utf8');
      expect(serverDbBytes.toString('utf8')).not.toContain(plaintextApiKey);
      expect(devBDbBytes.toString('utf8')).not.toContain(plaintextApiKey);
      expect(devBSecretsText).not.toContain(plaintextApiKey);
      expect(serverDbBytes.toString('utf8')).not.toContain('/home/device-a/repos/acme');
    } finally {
      appA.close();
      appB.close();
    }
  });

  it('enforces excludeDomains isolation so excluded domains are never pushed or pulled', async () => {
    const bootstrapToken = 'e2e-exclude-token';
    const { server } = await startTestServer(bootstrapToken);
    const homeA = await makeTempDir('orc-s187-excl-a-');
    const homeB = await makeTempDir('orc-s187-excl-b-');

    const appA = createOrcApp({ orcHome: homeA, bridge: new FakeBridge(), env: {} });
    const appB = createOrcApp({ orcHome: homeB, bridge: new FakeBridge(), env: {} });
    try {
      appA.domains.create({ slug: 'shared-oss', name: 'Shared OSS' });
      appA.domains.create({
        slug: 'private-corp',
        name: 'Private Corp',
        description: 'Must never leave workstation A',
      });

      await appA.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'host-a',
        excludeDomains: ['private-corp'],
      });
      const pushA = await appA.sync.push();
      expect(pushA.accepted.map((a) => `${a.entityType}:${a.entityId}`)).toContain(
        'domain:shared-oss',
      );
      expect(pushA.accepted.map((a) => `${a.entityType}:${a.entityId}`)).not.toContain(
        'domain:private-corp',
      );

      // Server store must NOT have private-corp at all
      expect(await server.store.getEntity('domain', 'shared-oss')).toBeDefined();
      expect(await server.store.getEntity('domain', 'private-corp')).toBeUndefined();

      // Device B receives shared-oss and never sees private-corp
      await appB.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'host-b',
      });
      expect(appB.domains.get('shared-oss')).toBeDefined();
      expect(appB.domains.get('private-corp')).toBeUndefined();
    } finally {
      appA.close();
      appB.close();
    }
  });

  it('handles concurrent conflicts in both lww (with backup file) and manual (with resolveConflict local/remote) modes', async () => {
    const bootstrapToken = 'e2e-conflict-token';
    const { server } = await startTestServer(bootstrapToken);
    const homeA = await makeTempDir('orc-s187-conf-a-');
    const homeLww = await makeTempDir('orc-s187-conf-lww-');
    const homeManual = await makeTempDir('orc-s187-conf-manual-');

    const appA = createOrcApp({ orcHome: homeA, bridge: new FakeBridge(), env: {} });
    const appLww = createOrcApp({ orcHome: homeLww, bridge: new FakeBridge(), env: {} });
    const appManual = createOrcApp({ orcHome: homeManual, bridge: new FakeBridge(), env: {} });

    try {
      // Seed shared domains on Device A and push v1
      appA.domains.create({ slug: 'collab-lww', name: 'Initial LWW' });
      appA.domains.create({ slug: 'collab-manual', name: 'Initial Manual' });
      appA.domains.create({ slug: 'collab-remote', name: 'Initial Remote' });

      await appA.sync.bootstrap({ serverUrl: server.url, bootstrapToken, deviceName: 'host-a' });
      await appA.sync.push();

      await appLww.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'host-lww',
        conflictStrategy: 'lww',
      });
      await appManual.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'host-manual',
        conflictStrategy: 'manual',
      });

      // Device A updates all three domains to v2 and pushes
      appA.domains.update('collab-lww', { name: 'Remote A v2' });
      appA.domains.update('collab-manual', { name: 'Remote Manual v2' });
      appA.domains.update('collab-remote', { name: 'Remote Choice v2' });
      await appA.sync.push();

      // 1. LWW mode on appLww: local edit collides with v2 -> remote wins + local backup written
      appLww.domains.update('collab-lww', { name: 'Local LWW Diverged' });
      const lwwPush = await appLww.sync.push();
      expect(lwwPush.conflicts).toHaveLength(0);
      expect(lwwPush.lwwBackups).toHaveLength(1);
      expect(appLww.domains.get('collab-lww')?.name).toBe('Remote A v2');

      const backupPath = lwwPush.lwwBackups[0]!.backupPath;
      expect(backupPath.startsWith(path.join(homeLww, 'sync-conflicts'))).toBe(true);
      const backupJson = JSON.parse(await fs.readFile(backupPath, 'utf8')) as {
        strategy: string;
        localPayload: { name: string };
        remotePayload: { name: string };
      };
      expect(backupJson.strategy).toBe('lww');
      expect(backupJson.localPayload.name).toBe('Local LWW Diverged');
      expect(backupJson.remotePayload.name).toBe('Remote A v2');

      // 2. Manual mode on appManual: local edits collide with v2 -> persisted in sync_conflicts
      appManual.domains.update('collab-manual', { name: 'Local Manual Winner' });
      appManual.domains.update('collab-remote', { name: 'Local Remote Loser' });
      const manualPush = await appManual.sync.push();
      expect(manualPush.conflicts).toHaveLength(2);
      expect(appManual.domains.get('collab-manual')?.name).toBe('Local Manual Winner');
      expect(appManual.domains.get('collab-remote')?.name).toBe('Local Remote Loser');

      const unresolved = appManual.sync.listConflicts();
      expect(unresolved).toHaveLength(2);
      const cLocal = unresolved.find((c) => c.entityId === 'collab-manual')!;
      const cRemote = unresolved.find((c) => c.entityId === 'collab-remote')!;

      // Resolve collab-manual -> 'local' (pushes v3 to server)
      const resLocal = await appManual.sync.resolveConflict(cLocal.id, 'local');
      expect(resLocal.resolution).toBe('local');
      expect(resLocal.newVersion).toBe(3);

      // Device A pulls and receives 'Local Manual Winner' v3
      const pullA = await appA.sync.pull();
      expect(pullA.applied).toBe(1);
      expect(appA.domains.get('collab-manual')?.name).toBe('Local Manual Winner');

      // Resolve collab-remote -> 'remote' (applies 'Remote Choice v2' locally)
      const resRemote = await appManual.sync.resolveConflict(cRemote.id, 'remote');
      expect(resRemote.resolution).toBe('remote');
      expect(resRemote.newVersion).toBe(2);
      expect(appManual.domains.get('collab-remote')?.name).toBe('Remote Choice v2');
      expect(appManual.sync.listConflicts()).toHaveLength(0);
    } finally {
      appA.close();
      appLww.close();
      appManual.close();
    }
  });

  it('wires orc serve and orc sync {bootstrap,status,push,pull,now,conflicts,resolve} CLI commands end-to-end', async () => {
    const bootstrapToken = 'cli-e2e-token-123';
    const { server } = await startTestServer(bootstrapToken);
    const homeCliA = await makeTempDir('orc-s187-cli-a-');
    const homeCliB = await makeTempDir('orc-s187-cli-b-');

    // Verify `orc serve` command & options are wired on CLI definition
    const cli = buildCli();
    const serveCmd = cli.commands.find((c) => c.name() === 'serve');
    expect(serveCmd).toBeDefined();
    const serveFlags = serveCmd!.options.map((o) => o.long);
    expect(serveFlags).toEqual(
      expect.arrayContaining([
        '--host',
        '--port',
        '--db-url',
        '--data-dir',
        '--bootstrap-token',
        '--bootstrap-token-env',
      ]),
    );
    expect(server.driver).toBe('sqlite');
    expect(server.targetDisplay).toBe(server.dbPath);

    // Seed a custom domain on CLI host A via domain CLI
    await runCliJson(homeCliA, ['domain', 'create', 'cli-dom', '--name', 'CLI Domain', '--json']);
    await runCliJson(homeCliA, [
      'domain',
      'config',
      'cli-dom',
      '--delivery-mode',
      'mr_required',
      '--json',
    ]);

    // Bootstrap & push from CLI host A
    const bootA = await runCliJson(homeCliA, [
      'sync',
      'bootstrap',
      '--server',
      server.url,
      '--token',
      bootstrapToken,
      '--device',
      'cli-host-a',
      '--json',
    ]);
    expect(bootA['deviceName']).toBe('cli-host-a');

    const pushA = await runCliJson(homeCliA, ['sync', 'push', '--json']);
    expect((pushA['accepted'] as unknown[]).length).toBeGreaterThanOrEqual(2);

    // Bootstrap CLI host B in manual conflict mode & check status/pull/now
    const bootB = await runCliJson(homeCliB, [
      'sync',
      'bootstrap',
      '--server',
      server.url,
      '--token',
      bootstrapToken,
      '--device',
      'cli-host-b',
      '--conflict-strategy',
      'manual',
      '--json',
    ]);
    expect(bootB['deviceName']).toBe('cli-host-b');

    const statusB = await runCliJson(homeCliB, ['sync', 'status', '--json']);
    expect(statusB['configured']).toBe(true);
    expect(statusB['tokenConfigured']).toBe(true);
    expect(statusB['serverReachable']).toBe(true);

    // Trigger a manual conflict via CLI and resolve via `orc sync conflicts` + `orc sync resolve`
    await runCliJson(homeCliA, ['domain', 'config', 'cli-dom', '--name', 'CLI Remote v2', '--json']);
    await runCliJson(homeCliA, ['sync', 'now', '--json']);

    await runCliJson(homeCliB, ['domain', 'config', 'cli-dom', '--name', 'CLI Local Diverged', '--json']);
    await runCliJson(homeCliB, ['sync', 'push', '--json']);

    const conflictsRes = await runCliJson(homeCliB, ['sync', 'conflicts', '--json']);
    const conflictItems = conflictsRes['conflicts'] as Array<{ id: string; entityId: string }>;
    expect(conflictItems).toHaveLength(1);
    expect(conflictItems[0]!.entityId).toBe('cli-dom');

    const resolvedRes = await runCliJson(homeCliB, [
      'sync',
      'resolve',
      conflictItems[0]!.id,
      '--choose',
      'remote',
      '--json',
    ]);
    expect(resolvedRes['resolution']).toBe('remote');

    const showDomB = await runCliJson(homeCliB, ['domain', 'show', 'cli-dom', '--json']);
    expect((showDomB['domain'] as { name: string }).name).toBe('CLI Remote v2');

    // Clean pull returns 0 applied
    const pullB = await runCliJson(homeCliB, ['sync', 'pull', '--json']);
    expect(pullB['applied']).toBe(0);
  });
});

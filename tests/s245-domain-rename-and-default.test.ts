import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { parseDomainRenameSlashArgs } from '../src/app/domain-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission } from '../src/cli/tui/busy-submission.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openStores: SqliteStore[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = undefined;
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (openStores.length > 0) {
    openStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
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
    const cli = buildCli();
    await cli.parseAsync(['node', 'orc', ...argv]);
    const text = chunks.join('').trim();
    return JSON.parse(text) as Record<string, unknown>;
  } finally {
    process.stdout.write = origWrite;
    if (prevHome === undefined) delete process.env['ORC_HOME'];
    else process.env['ORC_HOME'] = prevHome;
  }
}

describe('S-245: domain rename without special default & empty-db default fallback', () => {
  it('allows renaming active default domain and never recreates default on subsequent queries or reopen', async () => {
    const dir = await makeTempDir('orc-s245-rename-default-');
    const dbPath = path.join(dir, 'orc.db');
    const store = new SqliteStore({ dbPath });
    openStores.push(store);

    const initial = store.getActiveDomain();
    expect(initial.slug).toBe('default');
    expect(initial.name).toBe('Default');
    expect(initial.isActive).toBe(true);

    const renamed = store.renameDomain('default', 'work');
    expect(renamed.oldSlug).toBe('default');
    expect(renamed.newSlug).toBe('work');
    expect(renamed.domain.id).toBe(initial.id);
    expect(renamed.domain.slug).toBe('work');
    // Name matched slug ('Default' vs 'default'), so it auto-syncs to 'work'
    expect(renamed.domain.name).toBe('work');
    expect(renamed.domain.isActive).toBe(true);

    expect(store.getDomainBySlug('default')).toBeUndefined();
    expect(store.getActiveDomain().slug).toBe('work');
    expect(store.listDomains().map((d) => d.slug)).toEqual(['work']);

    // Reopen database on disk: seedDefaults / getActiveDomain / listDomains must NOT recreate 'default'
    store.close();
    openStores.pop();

    const reopened = new SqliteStore({ dbPath });
    openStores.push(reopened);
    expect(reopened.listDomains().map((d) => d.slug)).toEqual(['work']);
    expect(reopened.getActiveDomain().slug).toBe('work');
    expect(reopened.getDomainBySlug('default')).toBeUndefined();
  });

  it('handles name sync vs custom name preservation vs explicit --name override', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    openStores.push(store);

    store.createDomain({ slug: 'ops', name: 'Ops' });
    store.createDomain({ slug: 'personal', name: 'Personal Projects' });

    // 1. Name matches slug case-insensitively -> auto-syncs to newSlug
    const r1 = store.renameDomain('ops', 'infra');
    expect(r1.domain.slug).toBe('infra');
    expect(r1.domain.name).toBe('infra');

    // 2. Custom name preserved when options.name is omitted
    const r2 = store.renameDomain('personal', 'life');
    expect(r2.domain.slug).toBe('life');
    expect(r2.domain.name).toBe('Personal Projects');

    // 3. Explicit options.name overrides existing name
    const r3 = store.renameDomain('life', 'home', { name: 'Home Lab' });
    expect(r3.domain.slug).toBe('home');
    expect(r3.domain.name).toBe('Home Lab');
  });

  it('atomically preserves domain_id relations and updates local_domain_overrides, sync tables, and settings slug references', async () => {
    const dir = await makeTempDir('orc-s245-consistency-');
    const app = createOrcApp({ dbPath: path.join(dir, 'orc.db'), homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);

    const customCwd = path.join(dir, 'repo-work');
    await fs.mkdir(customCwd, { recursive: true });
    const srcDomain = app.domains.create({
      slug: 'alpha',
      name: 'Alpha Team',
      defaultCwd: customCwd,
    });
    app.domains.use('alpha');

    // Linked session & work_session (FK by domain_id)
    const mainSession = app.chat.getOrCreateMainSession(srcDomain, customCwd);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'alpha',
      title: 'Keep across rename',
      goal: 'Verify domain_id link survives rename',
      cwd: customCwd,
    });

    // Seed sync_entity_versions & sync_conflicts
    app.store.upsertSyncEntityVersion({
      entityType: 'domain',
      entityId: 'alpha',
      domainSlug: 'alpha',
      version: 3,
      lastSyncedHash: 'hash_domain_alpha',
    });
    app.store.upsertSyncEntityVersion({
      entityType: 'work_session',
      entityId: ws.id,
      domainSlug: 'alpha',
      version: 2,
      lastSyncedHash: 'hash_ws_alpha',
    });
    app.store.createSyncConflict({
      entityType: 'domain',
      entityId: 'alpha',
      domainSlug: 'alpha',
      baseVersion: 2,
      remoteVersion: 3,
      remoteOp: 'upsert',
      localPayload: { slug: 'alpha' },
      remotePayload: { slug: 'alpha', name: 'Remote Alpha' },
      reason: 'concurrent_edit',
    });
    app.store.createSyncConflict({
      entityType: 'work_session',
      entityId: ws.id,
      domainSlug: 'alpha',
      baseVersion: 1,
      remoteVersion: 2,
      remoteOp: 'upsert',
      localPayload: { title: 'local' },
      remotePayload: { title: 'remote' },
      reason: 'concurrent_edit',
    });

    // Seed settings referencing 'alpha'
    app.store.setSetting('knowledge_registry', {
      defaultSourceId: 'kb1',
      sources: [
        {
          id: 'kb1',
          kind: 'local-markdown',
          name: 'KB 1',
          rootDir: dir,
          domains: ['alpha', 'default'],
          domainSpaces: { alpha: 'space-a', default: 'space-def' },
          visibility: 'private',
          readonly: false,
          enabled: true,
        },
      ],
    });
    app.store.setSetting('agent_presets', {
      presets: [
        {
          id: 'fast',
          binding: { harness: 'native', agentId: 'openai', model: 'gpt-5-mini' },
          reasoningEffort: 'low',
          domains: ['alpha'],
        },
      ],
    });
    app.store.setSetting('sync_config', {
      enabled: true,
      serverUrl: 'http://127.0.0.1:4319',
      deviceId: 'dev_1',
      tokenSecretRef: 'sync_tok',
      syncTasks: true,
      autoSync: false,
      autoSyncIntervalSec: 300,
      conflictStrategy: 'manual',
      includeDomains: ['alpha', 'default'],
      excludeDomains: ['alpha'],
    });
    app.store.setSetting('lifecycle_hooks', {
      hooks: [
        {
          id: 'hk1',
          transport: 'exec',
          events: ['handoff.created'],
          enabled: true,
          domains: ['alpha'],
          timeoutMs: 5000,
          command: 'true',
        },
      ],
    });
    app.store.setSetting('skill_policies', {
      policies: [
        {
          skillName: 'way2fix',
          loadMode: 'eager',
          domains: ['alpha'],
          enabled: true,
        },
      ],
    });
    app.store.setSetting('external_mcp_servers', {
      servers: [
        {
          id: 'mcp1',
          transport: 'stdio',
          enabled: true,
          command: 'node',
          allowTools: ['ping'],
          domains: ['alpha'],
          timeoutMs: 5000,
        },
      ],
      profiles: [
        {
          id: 'prof1',
          serverTools: { mcp1: ['ping'] },
          domains: ['alpha'],
          enabled: true,
        },
      ],
    });

    const renamed = app.domains.rename('alpha', 'beta');
    expect(renamed.oldSlug).toBe('alpha');
    expect(renamed.newSlug).toBe('beta');
    expect(renamed.domain.id).toBe(srcDomain.id);
    expect(renamed.domain.isActive).toBe(true);
    expect(renamed.domain.defaultCwd).toBe(customCwd);

    // Linked sessions & work_sessions intact
    const counts = app.domains.getLinkedCounts('beta');
    expect(counts.workSessions).toBe(1);
    expect(counts.sessions).toBeGreaterThanOrEqual(1);
    expect(app.store.getSession(mainSession.id)?.domainId).toBe(srcDomain.id);
    expect(app.workSessions.getWorkSession(ws.id)?.domainId).toBe(srcDomain.id);

    // local_domain_overrides migrated
    expect(app.store.getLocalDomainOverride('alpha')).toBeUndefined();
    const betaOverride = app.store.getLocalDomainOverride('beta');
    expect(betaOverride).toBeDefined();
    expect(betaOverride?.isActive).toBe(true);
    expect(betaOverride?.defaultCwd).toBe(customCwd);

    // sync_entity_versions migrated
    expect(app.store.getSyncEntityVersion('domain', 'alpha')).toBeUndefined();
    const domSyncVer = app.store.getSyncEntityVersion('domain', 'beta');
    expect(domSyncVer?.domainSlug).toBe('beta');
    expect(domSyncVer?.version).toBe(3);
    const wsSyncVer = app.store.getSyncEntityVersion('work_session', ws.id);
    expect(wsSyncVer?.domainSlug).toBe('beta');

    // sync_conflicts migrated
    const conflicts = app.store.listSyncConflicts({ includeResolved: true });
    const domConflict = conflicts.find((c) => c.entityType === 'domain');
    expect(domConflict?.entityId).toBe('beta');
    expect(domConflict?.domainSlug).toBe('beta');
    const wsConflict = conflicts.find((c) => c.entityType === 'work_session');
    expect(wsConflict?.domainSlug).toBe('beta');

    // settings slug references migrated
    const kb = app.store.getSetting<{ sources: Array<{ domains: string[]; domainSpaces: Record<string, string> }> }>('knowledge_registry');
    expect(kb?.sources[0]?.domains).toEqual(['beta', 'default']);
    expect(kb?.sources[0]?.domainSpaces).toEqual({ beta: 'space-a', default: 'space-def' });

    const presets = app.store.getSetting<{ presets: Array<{ domains: string[] }> }>('agent_presets');
    expect(presets?.presets[0]?.domains).toEqual(['beta']);

    const syncCfg = app.store.getSetting<{ includeDomains: string[]; excludeDomains: string[] }>('sync_config');
    expect(syncCfg?.includeDomains).toEqual(['beta', 'default']);
    expect(syncCfg?.excludeDomains).toEqual(['beta']);

    const hooks = app.store.getSetting<{ hooks: Array<{ domains: string[] }> }>('lifecycle_hooks');
    expect(hooks?.hooks[0]?.domains).toEqual(['beta']);

    const skillPolicies = app.store.getSetting<{ policies: Array<{ domains: string[] }> }>('skill_policies');
    expect(skillPolicies?.policies[0]?.domains).toEqual(['beta']);

    const extMcp = app.store.getSetting<{
      servers: Array<{ domains: string[] }>;
      profiles: Array<{ domains: string[] }>;
    }>('external_mcp_servers');
    expect(extMcp?.servers[0]?.domains).toEqual(['beta']);
    expect(extMcp?.profiles[0]?.domains).toEqual(['beta']);
  });

  it('rejects invalid rename inputs (missing source, same slug, conflict, invalid slug)', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    openStores.push(store);
    store.createDomain({ slug: 'work', name: 'Work' });

    expect(() => store.renameDomain('ghost', 'newslug')).toThrow(/not found/iu);
    expect(() => store.renameDomain('default', 'default')).toThrow(/already has slug/iu);
    expect(() => store.renameDomain('default', 'DEFAULT')).toThrow(/already has slug/iu);
    expect(() => store.renameDomain('default', 'work')).toThrow(/Domain 'work' already exists/u);
    expect(() => store.renameDomain('default', '-bad')).toThrow(/Invalid domain slug/u);
    expect(() => store.renameDomain('default', 'has space')).toThrow(/Invalid domain slug/u);
    expect(() => store.renameDomain('default', '')).toThrow(/Invalid domain slug/u);
  });

  it('auto-creates default domain when domains table is emptied and getActiveDomain or listDomains is called', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    openStores.push(store);

    // Clear domains and overrides directly via SQLite handle
    const rawDb = (store as unknown as { db: { exec: (sql: string) => void } }).db;
    rawDb.exec('DELETE FROM local_domain_overrides; DELETE FROM domains;');

    const active = store.getActiveDomain();
    expect(active.slug).toBe('default');
    expect(active.name).toBe('Default');
    expect(active.isActive).toBe(true);
    expect(store.getLocalDomainOverride('default')?.isActive).toBe(true);

    // Clear again and verify listDomains() also triggers default creation
    rawDb.exec('DELETE FROM local_domain_overrides; DELETE FROM domains;');
    const listed = store.listDomains();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.slug).toBe('default');
    expect(listed[0]?.name).toBe('Default');
    expect(listed[0]?.isActive).toBe(true);
  });

  it('supports CLI `orc domain rename` (with --name and --json), REPL `$domain rename`, and MCP `orc_update_config`', async () => {
    // 1. CLI `orc domain rename`
    const cliHome = await makeTempDir('orc-s245-cli-');
    const cliRes = await runCliJson(cliHome, [
      'domain',
      'rename',
      'default',
      'studio',
      '--name',
      'Studio Workspace',
      '--json',
    ]);
    expect(cliRes['oldSlug']).toBe('default');
    expect(cliRes['newSlug']).toBe('studio');
    expect((cliRes['domain'] as Record<string, unknown>)['slug']).toBe('studio');
    expect((cliRes['domain'] as Record<string, unknown>)['name']).toBe('Studio Workspace');

    const listRes = await runCliJson(cliHome, ['domain', 'list', '--json']);
    const listedDomains = listRes['domains'] as Array<{ slug: string }>;
    expect(Array.isArray(listedDomains)).toBe(true);
    expect(listedDomains.map((d) => d.slug)).toEqual(['studio']);

    // 2. REPL `$domain rename`
    const replDir = await makeTempDir('orc-s245-repl-');
    const replApp = createOrcApp({
      dbPath: path.join(replDir, 'orc.db'),
      homeDir: replDir,
      bridge: new FakeBridge(),
    });
    openApps.push(replApp);
    const outStream = new PassThrough();
    let replOutput = '';
    outStream.on('data', (chunk) => {
      replOutput += chunk.toString('utf8');
    });
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      replOutput += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      await startChatRepl(replApp, {
        cwd: replDir,
        input: Readable.from(['$domain rename default workspace --name My Workspace\n', '$exit\n']),
        output: outStream,
      });
    } finally {
      process.stdout.write = origStdoutWrite;
    }
    expect(replApp.domains.getActive().slug).toBe('workspace');
    expect(replApp.domains.getActive().name).toBe('My Workspace');
    expect(replOutput).toContain('workspace');

    // 3. MCP `orc_update_config` with domain.action = 'rename'
    const mcpDir = await makeTempDir('orc-s245-mcp-');
    const mcpApp = createOrcApp({
      dbPath: path.join(mcpDir, 'orc.db'),
      homeDir: mcpDir,
      bridge: new FakeBridge(),
    });
    openApps.push(mcpApp);
    const activeBefore = mcpApp.domains.getActive();
    const bundle = mcpApp.plugins.resolve({
      mode: 'main',
      domainId: activeBefore.id,
      domainSlug: activeBefore.slug,
      sessionId: 'ses_s245_mcp',
      cwd: mcpDir,
      permissionMode: 'auto',
      outputMode: 'standard',
    });
    const updCfg = bundle.tools.find((t) => t.name === 'orc_update_config')!;
    const mcpRes = await updCfg.execute(
      {
        domain: {
          action: 'rename',
          slug: 'default',
          newSlug: 'core',
          name: 'Core Engineering',
        },
      },
      {
        runId: 'run_s245_mcp',
        sessionId: 'ses_s245_mcp',
        signal: new AbortController().signal,
      },
    );
    expect(mcpRes.isError).toBeFalsy();
    expect(mcpRes.content).toContain('domain.rename(default->core)');
    expect(mcpApp.domains.getActive().slug).toBe('core');
    expect(mcpApp.domains.getActive().name).toBe('Core Engineering');

    // 4. Slash arg parser, TUI autocomplete & busy-submission classification
    expect(parseDomainRenameSlashArgs(['default', 'work', '--name', 'Work', 'Space'])).toEqual({
      oldSlug: 'default',
      newSlug: 'work',
      name: 'Work Space',
    });
    expect(parseDomainRenameSlashArgs(['default', 'work', '-n=Main'])).toEqual({
      oldSlug: 'default',
      newSlug: 'work',
      name: 'Main',
    });

    const ac = new OrcAutocompleteProvider({
      cwd: mcpDir,
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['core'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: [],
    });
    const suggestions = await ac.getSuggestions(['$domain rename'], 0, '$domain rename'.length, {
      signal: new AbortController().signal,
    });
    expect(suggestions?.items.some((i) => i.label === 'rename core')).toBe(true);

    const busy = classifyBusySubmission('$domain rename core next');
    expect(busy.kind).toBe('blocked');
  });
});

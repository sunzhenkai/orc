import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpSyncClient, SyncHttpClientError, type SyncTransport } from '../src/adapters/sync/http-sync-client.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import {
  buildSyncDeviceTag,
  MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES,
  redactSyncSecretsInString,
  resolveLocalWorkSessionCode,
  sanitizeWorkSessionForSync,
  SYNC_REDACTED_PLACEHOLDER,
  validateSyncPushChange,
  type SyncWorkSessionPayload,
} from '../src/domain/sync.js';
import { createOrcSyncServer, type OrcSyncServerHandle } from '../src/server/sync-server.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const liveServers: OrcSyncServerHandle[] = [];
const liveApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(bootstrapToken = 'test-s386-bootstrap-token'): Promise<{
  readonly server: OrcSyncServerHandle;
  readonly dbPath: string;
}> {
  const dir = await makeTempDir('orc-s386-sync-server-');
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

async function createTestApp(
  prefix: string,
  extra?: Parameters<typeof createOrcApp>[0],
): Promise<{ readonly app: OrcApp; readonly orcHome: string }> {
  const orcHome = await makeTempDir(prefix);
  const app = createOrcApp({
    orcHome,
    bridge: new FakeBridge(),
    env: {},
    ...extra,
  });
  liveApps.push(app);
  return { app, orcHome };
}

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

afterEach(async () => {
  while (liveApps.length > 0) {
    const app = liveApps.pop()!;
    await app.close();
  }
  while (liveServers.length > 0) {
    const srv = liveServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('S-386 · WorkSession ID/Code disambiguation, secret redaction & validation', () => {
  it('deterministically disambiguates colliding S-n codes while keeping existing local codes stable', () => {
    expect(buildSyncDeviceTag('mbp-work', 'dev_1234')).toBe('MBPWOR');
    expect(buildSyncDeviceTag('', 'dev_abc9988')).toBe('9988');

    // 1. Existing ID always keeps its local code stable even if remote code differs.
    expect(
      resolveLocalWorkSessionCode({
        workSessionId: 'wses_aaaa111122223333',
        remoteCode: 'S-1',
        originDeviceName: 'mbp',
        existingLocalCode: 'MBP-S-1',
        occupiedCodes: new Set(['S-1']),
      }),
    ).toEqual({ code: 'MBP-S-1', disambiguated: false });

    // 2. Unoccupied remote code is reused directly without prefix.
    expect(
      resolveLocalWorkSessionCode({
        workSessionId: 'wses_bbbb111122223333',
        remoteCode: 'S-7',
        originDeviceName: 'mbp',
        occupiedCodes: new Set(['S-1', 'S-2']),
      }),
    ).toEqual({ code: 'S-7', disambiguated: false });

    // 3. Colliding remote code gets readable device prefix.
    expect(
      resolveLocalWorkSessionCode({
        workSessionId: 'wses_cccc111122229a3f',
        remoteCode: 'S-1',
        originDeviceName: 'mbp',
        occupiedCodes: new Set(['S-1']),
      }),
    ).toEqual({ code: 'MBP-S-1', disambiguated: true });

    // 4. Secondary collision appends workSessionId tail4.
    expect(
      resolveLocalWorkSessionCode({
        workSessionId: 'wses_dddd111122229a3f',
        remoteCode: 'S-1',
        originDeviceName: 'mbp',
        occupiedCodes: new Set(['S-1', 'MBP-S-1']),
      }),
    ).toEqual({ code: 'MBP-S-1-9A3F', disambiguated: true });
  });

  it('redacts inline secrets in work_session text instead of blocking sync and enforces 512 KiB size cap', async () => {
    const { app } = await createTestApp('orc-s386-sanitize-');
    const domain = app.store.getActiveDomain();
    const fakeKey = ['sk', 'test', '0123456789abcdef0123456789'].join('-');
    const fakeSyncTok = ['orc', 'sync', 'abcdef0123456789abcdef'].join('_');

    const redactionCheck = redactSyncSecretsInString(`Authorization: ${fakeKey} and ${fakeSyncTok}`);
    expect(redactionCheck.redactedCount).toBeGreaterThanOrEqual(2);
    expect(redactionCheck.text).toContain(SYNC_REDACTED_PLACEHOLDER);
    expect(redactionCheck.text).not.toContain(fakeKey);
    expect(redactionCheck.text).not.toContain(fakeSyncTok);

    const ws = app.store.createWorkSession({
      domainId: domain.id,
      title: 'Fix auth header handling',
      goal: `Reproduced with sample key ${fakeKey}`,
      cwd: '/tmp/host-only-cwd-should-not-sync',
    });

    // Add oversized handoffs to verify 512 KiB aggregate trimming.
    for (let i = 0; i < 16; i += 1) {
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: `Handoff ${i}`,
        summaryMarkdown: `Item ${i}: ${'x'.repeat(50_000)}`,
        summarySource: 'heuristic',
      });
    }

    const rawSnap = app.store.exportWorkSessionSyncSnapshot(ws.id, {
      originDeviceId: 'dev_host_a',
      originDeviceName: 'iship',
    })!;
    const sanitized = sanitizeWorkSessionForSync(rawSnap);
    expect(sanitized.redactedCount).toBeGreaterThanOrEqual(1);
    expect(sanitized.payload.goal).toContain(SYNC_REDACTED_PLACEHOLDER);
    expect(sanitized.payload.goal).not.toContain(fakeKey);
    expect(sanitized.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(sanitized.payload), 'utf8')).toBeLessThanOrEqual(
      MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES,
    );
    expect('cwd' in (sanitized.payload as unknown as Record<string, unknown>)).toBe(false);
    expect('worktree' in (sanitized.payload as unknown as Record<string, unknown>)).toBe(false);

    // Server validator accepts sanitized payload, but rejects local-only fields.
    const validated = validateSyncPushChange({
      entityType: 'work_session',
      entityId: ws.id,
      domainSlug: domain.slug,
      baseVersion: 0,
      op: 'upsert',
      payload: sanitized.payload,
    });
    expect(validated.domainSlug).toBe(domain.slug);

    expect(() =>
      validateSyncPushChange({
        entityType: 'work_session',
        entityId: ws.id,
        domainSlug: domain.slug,
        baseVersion: 0,
        op: 'upsert',
        payload: { ...sanitized.payload, cwd: '/secret/local/path' },
      }),
    ).toThrow(/machine-local fields/iu);
  });
});

describe('S-386 · Two-device WorkSession sync, ID collision resolution & domain isolation', () => {
  it('syncs full WorkSession aggregate (tasks tree/DAG, plans, checkpoints, handoffs, wrapup) cleanly across devices', async () => {
    const { server } = await startTestServer();
    const { app: devA } = await createTestApp('orc-s386-devA-');
    const { app: devB } = await createTestApp('orc-s386-devB-');

    await devA.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'iship',
      autoSync: false,
    });
    await devB.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'mbp',
      autoSync: false,
    });

    const domainA = devA.store.getActiveDomain();
    const wsA = devA.store.createWorkSession({
      domainId: domainA.id,
      title: 'Implement remote task sync',
      goal: 'Sync structured work sessions safely across workstations',
      cwd: '/home/host-a/project',
    });

    const parentTask = devA.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: wsA.id,
      key: 'T1',
      title: 'Design sync schema',
      objective: 'Define payload & ID strategy',
      status: 'done',
    });
    devA.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: wsA.id,
      key: 'T1.1',
      parentId: parentTask.id,
      dependsOn: ['T1'],
      title: 'Add v25 migration',
      status: 'done',
    });
    devA.store.createSessionPlan({
      workSessionId: wsA.id,
      markdown: '# Plan v1',
      sections: { analysis: 'a', steps: 'b', risks: 'c', acceptance: 'd' },
    });
    devA.store.createSessionCheckpoint({
      workSessionId: wsA.id,
      stage: 'paused',
      confirmedIntent: 'Local-first sync',
      decisions: ['Use aggregate snapshot'],
      nextAction: 'Run tests',
      contextSummary: 'Checkpoint 1',
      activeTaskKeys: ['T1.1'],
    });
    devA.store.createSessionHandoff({
      domainId: domainA.id,
      workSessionId: wsA.id,
      workSessionStatus: 'done',
      outcome: 'done',
      headline: 'Sync completed',
      summaryMarkdown: 'All tasks finished.',
      artifacts: ['src/domain/sync.ts'],
      summarySource: 'heuristic',
    });
    devA.store.upsertSessionWrapup({
      workSessionId: wsA.id,
      domainId: domainA.id,
      deliverySummary: 'Delivered Tier 2 sync',
      lessonsLearned: ['Always decouple code from entity ID'],
    });

    const pushA = await devA.sync.push();
    expect(pushA.accepted.some((a) => a.entityType === 'work_session' && a.entityId === wsA.id)).toBe(
      true,
    );

    const pullB = await devB.sync.pull();
    expect(pullB.applied).toBeGreaterThanOrEqual(1);

    const wsB = devB.store.getWorkSessionById(wsA.id);
    expect(wsB).toBeDefined();
    expect(wsB!.code).toBe(wsA.code);
    expect(wsB!.title).toBe(wsA.title);
    expect(wsB!.domainId).toBe(devB.store.getDomainBySlug(domainA.slug)!.id);
    expect(wsB!.cwd).not.toBe('/home/host-a/project');
    expect(wsB!.syncOriginDeviceName).toBe('iship');
    expect(wsB!.syncRemoteCode).toBe(wsA.code);

    const tasksB = devB.store.listSessionTasks('work_session', wsA.id);
    expect(tasksB).toHaveLength(2);
    expect(tasksB.find((t) => t.key === 'T1.1')?.parentId).toBe(parentTask.id);
    expect(devB.store.listSessionPlans(wsA.id)).toHaveLength(1);
    expect(devB.store.listSessionCheckpoints(wsA.id)).toHaveLength(1);
    expect(devB.store.listSessionHandoffs({ workSessionId: wsA.id })).toHaveLength(1);
    expect(devB.store.getSessionWrapup(wsA.id)?.deliverySummary).toBe('Delivered Tier 2 sync');

    // No spurious pending diff on Device B right after pull.
    const statusB = await devB.sync.status({ checkServer: false });
    expect(statusB.countsByType.work_session.pending).toBe(0);
    expect(statusB.countsByType.work_session.tracked).toBe(1);
  });

  it('resolves offline S-1 code collisions across devices with distinct domain IDs and respects excludeDomains', async () => {
    const { server } = await startTestServer();
    const { app: devA } = await createTestApp('orc-s386-colA-');
    const { app: devB } = await createTestApp('orc-s386-colB-');

    // Both devices independently create a custom domain with same slug 'team' (different random dom_* IDs)
    // and a private domain excluded from sync.
    const teamA = devA.store.createDomain({ slug: 'team', name: 'Team' });
    const secretA = devA.store.createDomain({ slug: 'secret-local', name: 'Secret Local' });
    const teamB = devB.store.createDomain({ slug: 'team', name: 'Team' });
    expect(teamA.id).not.toBe(teamB.id);

    // Offline: both devices independently create S-1!
    const wsA = devA.store.createWorkSession({
      domainId: teamA.id,
      title: 'Device A offline S-1',
      goal: 'Goal A',
      cwd: '/tmp/a',
    });
    const wsSecret = devA.store.createWorkSession({
      domainId: secretA.id,
      title: 'Confidential task',
      goal: 'Must never leave device A',
      cwd: '/tmp/secret',
    });
    const wsB = devB.store.createWorkSession({
      domainId: teamB.id,
      title: 'Device B offline S-1',
      goal: 'Goal B',
      cwd: '/tmp/b',
    });
    expect(wsA.code).toBe('S-1');
    expect(wsB.code).toBe('S-1');
    expect(wsA.id).not.toBe(wsB.id);

    await devA.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'devA',
      excludeDomains: ['secret-local'],
      autoSync: false,
    });
    await devA.sync.push();

    await devB.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'devB',
      excludeDomains: ['secret-local'],
      autoSync: false,
    });
    await devB.sync.push();
    await devA.sync.pull();

    // Device B keeps its own S-1 and disambiguates Device A's S-1 as DEVA-S-1.
    expect(devB.store.getWorkSessionById(wsB.id)?.code).toBe('S-1');
    const wsAOnB = devB.store.getWorkSessionById(wsA.id)!;
    expect(wsAOnB.code).toBe('DEVA-S-1');
    expect(wsAOnB.syncRemoteCode).toBe('S-1');
    expect(wsAOnB.domainId).toBe(teamB.id);

    // Device A keeps its own S-1 and disambiguates Device B's S-1 as DEVB-S-1.
    expect(devA.store.getWorkSessionById(wsA.id)?.code).toBe('S-1');
    const wsBOnA = devA.store.getWorkSessionById(wsB.id)!;
    expect(wsBOnA.code).toBe('DEVB-S-1');
    expect(wsBOnA.syncRemoteCode).toBe('S-1');
    expect(wsBOnA.domainId).toBe(teamA.id);

    // Excluded domain task must never reach Device B or the server.
    expect(devB.store.getWorkSessionById(wsSecret.id)).toBeUndefined();
    expect(await server.store.getEntity('work_session', wsSecret.id)).toBeUndefined();

    // Subsequent update on Device A must keep DEVA-S-1 stable on Device B (no code churn).
    devA.store.updateWorkSession(wsA.id, { title: 'Device A offline S-1 (updated)' });
    await devA.sync.push();
    await devB.sync.pull();
    const wsAOnBAfter = devB.store.getWorkSessionById(wsA.id)!;
    expect(wsAOnBAfter.code).toBe('DEVA-S-1');
    expect(wsAOnBAfter.title).toBe('Device A offline S-1 (updated)');
  });

  it('defensively remaps cross-session child PK collisions while preserving parent/child task FKs', async () => {
    const { app } = await createTestApp('orc-s386-child-pk-');
    const domain = app.store.getActiveDomain();

    // Local session owns task ID `tsk_shared_collision`
    const localWs = app.store.createWorkSession({
      domainId: domain.id,
      title: 'Local session',
      goal: 'Owns tsk_shared_collision',
      cwd: '/tmp/local',
    });
    app.store.createSessionTask({
      id: 'tsk_shared_collision',
      scopeType: 'work_session',
      scopeId: localWs.id,
      key: 'T1',
      title: 'Local task',
    });

    // Incoming remote session happens to carry the exact same child task ID!
    const remotePayload: SyncWorkSessionPayload = {
      schemaVersion: 1,
      id: 'wses_remote_collision_case',
      code: 'S-1',
      domainSlug: domain.slug,
      originDeviceId: 'dev_remote',
      originDeviceName: 'remote-box',
      title: 'Remote session with colliding child PK',
      goal: 'Should remap safely',
      status: 'paused',
      policy: { style: 'sage', phaseGate: 'none', verificationMode: 'quick' },
      autoCreated: false,
      activePlanVersion: null,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:01:00.000Z',
      tasks: [
        {
          id: 'tsk_shared_collision',
          key: 'R1',
          position: 0,
          title: 'Remote parent task',
          objective: '',
          acceptance: '',
          dependsOn: [],
          status: 'done',
          artifacts: [],
          attempts: 1,
          createdAt: '2026-12-31T00:00:00.000Z',
          updatedAt: '2026-12-31T00:01:00.000Z',
        },
        {
          id: 'tsk_remote_child',
          key: 'R2',
          parentId: 'tsk_shared_collision',
          position: 1,
          title: 'Remote child task',
          objective: '',
          acceptance: '',
          dependsOn: ['R1'],
          status: 'pending',
          artifacts: [],
          attempts: 0,
          createdAt: '2026-12-31T00:00:00.000Z',
          updatedAt: '2026-12-31T00:01:00.000Z',
        },
      ],
      plans: [],
      checkpoints: [],
      handoffs: [],
      wrapup: null,
    };

    const applied = app.store.applySyncedWorkSessionSnapshot(remotePayload);
    expect(applied.codeDisambiguated).toBe(true);
    expect(applied.workSession.code).toBe('REMOTE-S-1');

    // Local session's task is completely untouched.
    expect(app.store.getSessionTaskById('tsk_shared_collision')?.scopeId).toBe(localWs.id);

    // Remote session's tasks are inserted with remapped parent ID and intact parentId FK.
    const remoteTasks = app.store.listSessionTasks('work_session', remotePayload.id);
    expect(remoteTasks).toHaveLength(2);
    const r1 = remoteTasks.find((t) => t.key === 'R1')!;
    const r2 = remoteTasks.find((t) => t.key === 'R2')!;
    expect(r1.id).not.toBe('tsk_shared_collision');
    expect(r2.parentId).toBe(r1.id);
  });

  it('keeps local operations 100% non-blocking when remote server is offline and auto-syncs once recovered', async () => {
    const { server } = await startTestServer();
    const realClient = new HttpSyncClient();
    let remoteOnline = true;

    const flakyTransport: SyncTransport = {
      healthz: (u, opts) => {
        if (!remoteOnline) {
          return Promise.reject(new SyncHttpClientError(0, 'network_error', 'ECONNREFUSED'));
        }
        return realClient.healthz(u, opts);
      },
      registerDevice: (u, inp, opts) => realClient.registerDevice(u, inp, opts),
      getChanges: (u, tok, opts) => {
        if (!remoteOnline) {
          return Promise.reject(new SyncHttpClientError(503, 'service_unavailable', 'Server down'));
        }
        return realClient.getChanges(u, tok, opts);
      },
      pushChanges: (u, tok, req, opts) => {
        if (!remoteOnline) {
          return Promise.reject(new SyncHttpClientError(503, 'service_unavailable', 'Server down'));
        }
        return realClient.pushChanges(u, tok, req, opts);
      },
    };

    const { app: devA } = await createTestApp('orc-s386-offlineA-', {
      syncTransport: flakyTransport,
      syncOptions: {
        autoSyncDebounceMs: 30,
        autoSyncStartupDelayMs: 20,
        autoSyncInitialBackoffMs: 80,
        autoSyncMaxBackoffMs: 200,
        autoSyncTimeoutMs: 2_000,
      },
    });
    const { app: devB } = await createTestApp('orc-s386-offlineB-');

    await devA.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'laptop-a',
      autoSync: true,
    });
    await devB.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'desktop-b',
      autoSync: false,
    });

    // Take remote server offline.
    remoteOnline = false;

    // Local work session operations must succeed immediately with zero errors.
    const domainA = devA.store.getActiveDomain();
    const offlineWs = devA.store.createWorkSession({
      domainId: domainA.id,
      title: 'Created while offline',
      goal: 'Must persist locally and sync later',
      cwd: '/tmp/offline',
    });
    devA.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: offlineWs.id,
      key: 'OFF-1',
      title: 'Offline task step',
      status: 'done',
    });

    // Background sync catches the error gracefully without throwing.
    const offlineState = await devA.sync.runAutoSyncNow('offline_test');
    expect(offlineState.state).toBe('offline');
    expect(offlineState.consecutiveFailures).toBe(1);
    expect(offlineState.nextRetryAt).toBeDefined();

    // Local SQLite still holds the task and tracks it as pending.
    expect(devA.store.getWorkSessionById(offlineWs.id)?.title).toBe('Created while offline');
    const statusOffline = await devA.sync.status({ checkServer: true });
    expect(statusOffline.serverReachable).toBe(false);
    expect(statusOffline.countsByType.work_session.pending).toBe(1);

    // Bring remote server back online — automatic backoff retry should flush pending changes!
    remoteOnline = true;
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      if (devA.sync.getRuntimeState().state === 'idle' && devA.sync.getRuntimeState().lastSuccessAt) {
        const pending = (await devA.sync.status({ checkServer: false })).countsByType.work_session.pending;
        if (pending === 0) break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(devA.sync.getRuntimeState().state).toBe('idle');
    expect(devA.sync.getRuntimeState().consecutiveFailures).toBe(0);

    await devB.sync.pull();
    const syncedOnB = devB.store.getWorkSessionById(offlineWs.id);
    expect(syncedOnB).toBeDefined();
    expect(syncedOnB!.title).toBe('Created while offline');
    expect(devB.store.listSessionTasks('work_session', offlineWs.id)).toHaveLength(1);
  });

  it('does not misclassify synced remote active WorkSessions as locally crashed during startup recovery', async () => {
    const { server } = await startTestServer();
    const { app: devA } = await createTestApp('orc-s386-activeA-');
    const { app: devB } = await createTestApp('orc-s386-activeB-');

    await devA.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'worker-a',
      autoSync: false,
    });
    await devB.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'viewer-b',
      autoSync: false,
    });

    const domainA = devA.store.getActiveDomain();
    const activeWs = devA.store.createWorkSession({
      domainId: domainA.id,
      title: 'Running on worker-a',
      goal: 'Active remotely',
      status: 'active',
      cwd: '/tmp/worker-a',
    });
    devA.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: activeWs.id,
      key: 'RUN-1',
      title: 'Currently running on A',
      status: 'in_progress',
    });

    await devA.sync.push();
    await devB.sync.pull();

    const recovery = devB.recoverStaleRuns();
    expect(recovery.recoveredWorkSessionIds).not.toContain(activeWs.id);
    expect(devB.store.getWorkSessionById(activeWs.id)?.status).toBe('active');
    expect(
      devB.store.listSessionTasks('work_session', activeWs.id).find((t) => t.key === 'RUN-1')?.status,
    ).toBe('in_progress');
  });

  it('handles lww/manual conflicts, archive/delete sync, and orc sync config/status CLI', async () => {
    const { server } = await startTestServer();
    const { app: devA, orcHome: homeA } = await createTestApp('orc-s386-cliA-');
    const { app: devB } = await createTestApp('orc-s386-cliB-');

    await devA.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'devA',
      conflictStrategy: 'manual',
      autoSync: false,
    });
    await devB.sync.bootstrap({
      serverUrl: server.url,
      bootstrapToken: 'test-s386-bootstrap-token',
      deviceName: 'devB',
      conflictStrategy: 'lww',
      autoSync: false,
    });

    const domainA = devA.store.getActiveDomain();
    const ws = devA.store.createWorkSession({
      domainId: domainA.id,
      title: 'Shared task v1',
      goal: 'Initial goal',
      cwd: '/tmp/a',
    });
    await devA.sync.push();
    await devB.sync.pull();

    // Concurrent edit on both devices -> B pushes first, A detects manual conflict and resolves with 'local'.
    devB.store.updateWorkSession(ws.id, { title: 'Edited by B' });
    await devB.sync.push();

    devA.store.updateWorkSession(ws.id, { title: 'Edited by A' });
    const pushConflict = await devA.sync.push();
    expect(pushConflict.conflicts).toHaveLength(1);
    const conflictId = pushConflict.conflicts[0]!.id;

    await devA.sync.resolveConflict(conflictId, 'local');
    await devB.sync.pull();
    expect(devB.store.getWorkSessionById(ws.id)?.title).toBe('Edited by A');

    // Archive propagates as archivedAt; delete propagates as op: 'delete'.
    devA.store.updateWorkSession(ws.id, { archivedAt: new Date().toISOString() });
    await devA.sync.push();
    await devB.sync.pull();
    expect(devB.store.getWorkSessionById(ws.id)?.archivedAt).toBeDefined();

    // LWW conflict on Device B creates backup in sync-conflicts/ and converges to remote.
    devA.store.updateWorkSession(ws.id, { title: 'Remote winner v3' });
    await devA.sync.push();
    devB.store.updateWorkSession(ws.id, { title: 'Local B conflict v3' });
    const lwwPush = await devB.sync.push();
    expect(lwwPush.lwwBackups).toHaveLength(1);
    expect(devB.store.getWorkSessionById(ws.id)?.title).toBe('Remote winner v3');

    devA.store.deleteWorkSession(ws.id);
    await devA.sync.push();
    await devB.sync.pull();
    expect(devB.store.getWorkSessionById(ws.id)).toBeUndefined();

    // CLI `orc sync config` and `orc sync status --json`
    const cfgJson = await runCliJson(homeA, ['sync', 'config', '--tasks', 'off', '--auto', 'off', '--json']);
    expect(cfgJson['syncTasks']).toBe(false);
    expect(cfgJson['autoSync']).toBe(false);

    // With syncTasks disabled, new local tasks are NOT queued for push.
    const localOnlyWs = devA.store.createWorkSession({
      domainId: domainA.id,
      title: 'Local only while tasks sync off',
      goal: 'Should stay local',
      cwd: '/tmp/a',
    });
    const statusJson = await runCliJson(homeA, ['sync', 'status', '--offline', '--json']);
    expect(statusJson['configured']).toBe(true);
    const wsCounts = (statusJson['countsByType'] as Record<string, { pending: number }>)['work_session'];
    expect(wsCounts?.pending).toBe(0);
    expect((statusJson['runtime'] as Record<string, unknown>)['autoSyncEnabled']).toBe(false);
    expect(devA.store.getWorkSessionById(localOnlyWs.id)).toBeDefined();
  });
});

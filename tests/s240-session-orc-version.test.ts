import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  formatOrcVersionLabel,
  formatSessionOrcVersionSummary,
  getOrcRuntimeVersion,
  resetOrcRuntimeVersionCacheForTests,
  resolveOrcRuntimeVersion,
  setOrcRuntimeVersionOverrideForTests,
} from '../src/app/orc-version.js';
import { sanitizeWorkSessionForSync } from '../src/domain/sync.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openStores: SqliteStore[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetOrcRuntimeVersionCacheForTests();
  while (openApps.length > 0) {
    openApps.pop()?.close();
  }
  while (openStores.length > 0) {
    openStores.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('S-240: session orc version tagging & diagnostics', () => {
  it('resolves version from package.json and gracefully handles non-git directories', async () => {
    const fakeAppDir = await makeTempDir('orc-ver-app-');
    await fsp.writeFile(
      path.join(fakeAppDir, 'package.json'),
      JSON.stringify({ name: 'orc', version: '0.2.3' }),
      'utf8',
    );

    const nonGit = resolveOrcRuntimeVersion({ appDir: fakeAppDir });
    expect(nonGit.version).toBe('0.2.3');
    expect(nonGit.commit).toBeUndefined();

    const withGit = resolveOrcRuntimeVersion({
      appDir: fakeAppDir,
      gitCommitResolver: () => '184e943',
    });
    expect(withGit).toEqual({ version: '0.2.3', commit: '184e943' });
  });

  it('caches runtime version per process and supports test overrides', () => {
    resetOrcRuntimeVersionCacheForTests();
    const initial = getOrcRuntimeVersion();
    expect(initial.version).toBeTruthy();

    setOrcRuntimeVersionOverrideForTests({ version: '0.9.0', commit: 'abc1234' });
    expect(getOrcRuntimeVersion()).toEqual({ version: '0.9.0', commit: 'abc1234' });

    setOrcRuntimeVersionOverrideForTests(null);
    expect(getOrcRuntimeVersion()).toEqual(initial);
  });

  it('formats single and cross-version session labels accurately', () => {
    expect(formatOrcVersionLabel('0.1.0', '184e943')).toBe('v0.1.0 (184e943)');
    expect(formatOrcVersionLabel('v0.1.0', '184e943')).toBe('v0.1.0 (184e943)');
    expect(formatOrcVersionLabel('0.1.0')).toBe('v0.1.0');
    expect(formatOrcVersionLabel(undefined, '184e943')).toBe('184e943');
    expect(formatOrcVersionLabel()).toBeUndefined();

    expect(
      formatSessionOrcVersionSummary({
        orcVersion: '0.1.0',
        orcCommit: '184e943',
        lastOrcVersion: '0.1.0',
        lastOrcCommit: '184e943',
      }),
    ).toBe('v0.1.0 (184e943)');

    expect(
      formatSessionOrcVersionSummary({
        orcVersion: '0.1.0',
        orcCommit: '184e943',
        lastOrcVersion: '0.1.0',
        lastOrcCommit: 'abcdef0',
      }),
    ).toBe('v0.1.0 (184e943) -> v0.1.0 (abcdef0)');

    expect(
      formatSessionOrcVersionSummary({
        orcVersion: '0.1.0',
        orcCommit: '184e943',
        lastOrcVersion: '0.2.0',
        lastOrcCommit: '9999999',
      }),
    ).toBe('v0.1.0 (184e943) -> v0.2.0 (9999999)');

    expect(formatSessionOrcVersionSummary({})).toBeUndefined();
  });

  it('applies migration v27 columns and auto-tags main, work, and task_worker sessions', async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(27);

    setOrcRuntimeVersionOverrideForTests({ version: '0.1.0', commit: '184e943' });
    const home = await makeTempDir('orc-s240-home-');
    const cwd = await makeTempDir('orc-s240-cwd-');
    const app = createOrcApp({ homeDir: home, defaultCwd: cwd, bridge: new FakeBridge() });
    openApps.push(app);

    const domain = app.domains.resolve();

    // 1. main session
    const mainSession = app.chat.getOrCreateMainSession(domain, cwd);
    expect(mainSession.kind).toBe('main');
    expect(mainSession.orcVersion).toBe('0.1.0');
    expect(mainSession.orcCommit).toBe('184e943');
    expect(mainSession.lastOrcVersion).toBe('0.1.0');
    expect(mainSession.lastOrcCommit).toBe('184e943');

    // 2. work session + transcript session
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Version tagged work session',
      goal: 'Verify version metadata',
      cwd,
    });
    expect(ws.orcVersion).toBe('0.1.0');
    expect(ws.orcCommit).toBe('184e943');
    expect(ws.lastOrcVersion).toBe('0.1.0');
    expect(ws.lastOrcCommit).toBe('184e943');

    const transcript = app.store.getSession(ws.transcriptSessionId)!;
    expect(transcript.kind).toBe('work');
    expect(transcript.orcVersion).toBe('0.1.0');
    expect(transcript.orcCommit).toBe('184e943');

    // 3. task_worker session
    const task = app.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: ws.id,
      title: 'Worker task',
      objective: 'Test worker version',
    });
    const workerSession = app.store.createSession({
      domainId: domain.id,
      kind: 'task_worker',
      workSessionId: ws.id,
      sessionTaskId: task.id,
      title: 'Worker',
      cwd,
    });
    expect(workerSession.kind).toBe('task_worker');
    expect(workerSession.orcVersion).toBe('0.1.0');
    expect(workerSession.orcCommit).toBe('184e943');
    expect(workerSession.lastOrcVersion).toBe('0.1.0');
    expect(workerSession.lastOrcCommit).toBe('184e943');

    // Cross-version refresh on WorkSession transition & Main session reuse
    setOrcRuntimeVersionOverrideForTests({ version: '0.1.1', commit: 'abcdef0' });

    const paused = app.workSessions.transitionWorkSession(ws.id, 'paused', { reason: 'upgrade test' });
    expect(paused.session.orcVersion).toBe('0.1.0');
    expect(paused.session.orcCommit).toBe('184e943');
    expect(paused.session.lastOrcVersion).toBe('0.1.1');
    expect(paused.session.lastOrcCommit).toBe('abcdef0');
    expect(formatSessionOrcVersionSummary(paused.session)).toBe(
      'v0.1.0 (184e943) -> v0.1.1 (abcdef0)',
    );

    const resumedMain = app.chat.getOrCreateMainSession(domain, cwd);
    expect(resumedMain.id).toBe(mainSession.id);
    expect(resumedMain.orcVersion).toBe('0.1.0');
    expect(resumedMain.orcCommit).toBe('184e943');
    expect(resumedMain.lastOrcVersion).toBe('0.1.1');
    expect(resumedMain.lastOrcCommit).toBe('abcdef0');
  });

  it('exposes orc version fields in MCP session_list/session_get, issue-log, and sync roundtrip without local overwrite', async () => {
    setOrcRuntimeVersionOverrideForTests({ version: '0.1.0', commit: '184e943' });
    const homeA = await makeTempDir('orc-s240-a-');
    const cwdA = await makeTempDir('orc-s240-cwda-');
    const appA = createOrcApp({ homeDir: homeA, defaultCwd: cwdA, bridge: new FakeBridge() });
    openApps.push(appA);

    const domain = appA.domains.resolve();
    const ws = appA.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Diagnostics target',
      goal: 'Check MCP, issue log, and sync',
      cwd: cwdA,
    });

    // Simulate upgrade before transition
    setOrcRuntimeVersionOverrideForTests({ version: '0.1.0', commit: 'abcdef0' });
    const transitioned = appA.workSessions.transitionWorkSession(ws.id, 'paused');

    // Create a legacy session without version fields to verify no undefined/null pollution
    const legacyWs = appA.store.createWorkSession({
      domainId: domain.id,
      title: 'Legacy without version',
      goal: 'No version fields',
      cwd: cwdA,
    });
    appA.store.updateWorkSession(legacyWs.id, {
      orcVersion: null,
      orcCommit: null,
      lastOrcVersion: null,
      lastOrcCommit: null,
    });

    // 1. MCP work-sessions-plugin (session_list + session_get, compact & full)
    const wsBundle = appA.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: cwdA,
      permissionMode: 'ask',
      outputMode: 'standard',
    });
    const sessionListTool = wsBundle.tools.find((t) => t.name === 'session_list')!;
    const sessionGetTool = wsBundle.tools.find((t) => t.name === 'session_get')!;

    const listCompact = JSON.parse(
      (await sessionListTool.execute({ compact: true })).content,
    ) as Array<Record<string, unknown>>;
    const compactTagged = listCompact.find((item) => item['id'] === ws.id)!;
    const compactLegacy = listCompact.find((item) => item['id'] === legacyWs.id)!;
    expect(compactTagged['orcVersion']).toBe('0.1.0');
    expect(compactTagged['orcCommit']).toBe('184e943');
    expect(compactTagged['lastOrcVersion']).toBe('0.1.0');
    expect(compactTagged['lastOrcCommit']).toBe('abcdef0');
    expect('orcVersion' in compactLegacy).toBe(false);
    expect('lastOrcCommit' in compactLegacy).toBe(false);

    const listFull = JSON.parse(
      (await sessionListTool.execute({ compact: false })).content,
    ) as Array<Record<string, unknown>>;
    const fullTagged = listFull.find((item) => item['id'] === ws.id)!;
    expect(fullTagged['orcVersion']).toBe('0.1.0');
    expect(fullTagged['lastOrcCommit']).toBe('abcdef0');

    const getCompact = JSON.parse(
      (await sessionGetTool.execute({ sessionRef: ws.code, compact: true })).content,
    ) as Record<string, unknown>;
    expect(getCompact['orcVersion']).toBe('0.1.0');
    expect(getCompact['orcCommit']).toBe('184e943');
    expect(getCompact['lastOrcVersion']).toBe('0.1.0');
    expect(getCompact['lastOrcCommit']).toBe('abcdef0');

    const getLegacyCompact = JSON.parse(
      (await sessionGetTool.execute({ sessionRef: legacyWs.code, compact: true })).content,
    ) as Record<string, unknown>;
    expect('orcVersion' in getLegacyCompact).toBe(false);

    const getFull = JSON.parse(
      (await sessionGetTool.execute({ sessionRef: ws.code, compact: false })).content,
    ) as { session: Record<string, unknown> };
    expect(getFull.session['orcVersion']).toBe('0.1.0');
    expect(getFull.session['lastOrcCommit']).toBe('abcdef0');

    // 2. IssueLogService snapshot
    const recorded = appA.issueLog.recordIssue({
      title: 'Test issue with version',
      description: 'Checking workSessionSnap version fields',
      workSession: transitioned.session,
    });
    expect(recorded.snapshot.workSession?.orcVersion).toBe('0.1.0');
    expect(recorded.snapshot.workSession?.orcCommit).toBe('184e943');
    expect(recorded.snapshot.workSession?.lastOrcVersion).toBe('0.1.0');
    expect(recorded.snapshot.workSession?.lastOrcCommit).toBe('abcdef0');

    // 3. Sync snapshot export -> sanitize -> import on a different machine running a newer orc version
    const exported = appA.store.exportWorkSessionSyncSnapshot(ws.id, {
      originDeviceId: 'dev_a',
      originDeviceName: 'Machine A',
    })!;
    const sanitized = sanitizeWorkSessionForSync(exported);
    expect(sanitized.payload.orcVersion).toBe('0.1.0');
    expect(sanitized.payload.orcCommit).toBe('184e943');
    expect(sanitized.payload.lastOrcVersion).toBe('0.1.0');
    expect(sanitized.payload.lastOrcCommit).toBe('abcdef0');

    // Machine B is running v9.9.9 (deadbeef); importing remote record must NOT overwrite remote version
    setOrcRuntimeVersionOverrideForTests({ version: '9.9.9', commit: 'deadbeef' });
    const homeB = await makeTempDir('orc-s240-b-');
    const storeB = new SqliteStore({ dbPath: path.join(homeB, 'orc.db') });
    openStores.push(storeB);

    const applied = storeB.applySyncedWorkSessionSnapshot(sanitized.payload, { fallbackCwd: homeB });
    expect(applied.workSession.orcVersion).toBe('0.1.0');
    expect(applied.workSession.orcCommit).toBe('184e943');
    expect(applied.workSession.lastOrcVersion).toBe('0.1.0');
    expect(applied.workSession.lastOrcCommit).toBe('abcdef0');

    const importedTranscript = storeB.getSession(applied.workSession.transcriptSessionId)!;
    expect(importedTranscript.orcVersion).toBe('0.1.0');
    expect(importedTranscript.lastOrcCommit).toBe('abcdef0');
  });
});

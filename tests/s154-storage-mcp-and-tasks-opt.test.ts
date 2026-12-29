import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_VACUUM_MIN_FREELIST_BYTES,
  DEFAULT_VACUUM_MIN_FREELIST_RATIO,
  STARTUP_VACUUM_BUSY_TIMEOUT_MS,
  SqliteStore,
} from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type { TaskWaitResult } from '../src/app/task-dispatch-manager.js';
import { DEFAULT_TASK_RUN_MAX_WAIT_MS } from '../src/plugins/session-tasks-plugin.js';
import { DEFAULT_ORCH_SYNC_MAX_WAIT_MS } from '../src/plugins/work-sessions-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openStores: SqliteStore[] = [];

function makeTempDir(prefix = 'orc-s154-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s154',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

function populateAndDeleteFreelist(store: SqliteStore, rows = 80, payloadSize = 8192): void {
  const domain = store.getActiveDomain()!;
  const session = store.createSession({
    domainId: domain.id,
    kind: 'main',
    title: 'Freelist Seed',
    cwd: os.tmpdir(),
  });
  const run = store.createRun({
    sessionId: session.id,
    harnessKind: 'native',
    agentRef: 'native:openai',
  });
  store.finishRun(run.id, { status: 'completed' });
  const now = new Date().toISOString();
  const payload = JSON.stringify({ data: 'x'.repeat(payloadSize) });
  const ins = store.db.prepare(
    'INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)',
  );
  store.db.exec('BEGIN IMMEDIATE;');
  for (let i = 0; i < rows; i += 1) {
    ins.run(run.id, 'tool.completed', payload, now);
  }
  store.db.exec('COMMIT;');
  store.db.prepare('DELETE FROM run_events WHERE run_id = ?').run(run.id);
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      // Ignore already-closed store
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-154 T6: SQLite maintenance, 120s MCP soft-detach, empty-KB hiding & tool/prompt slimming', () => {
  it('runs migration backup rotation and freelist VACUUM on startup maintenance and exposes compactDatabase()', () => {
    expect(DEFAULT_VACUUM_MIN_FREELIST_BYTES).toBe(20 * 1024 * 1024);
    expect(DEFAULT_VACUUM_MIN_FREELIST_RATIO).toBe(0.3);

    const dir = makeTempDir('orc-s154-sqlite-');
    const dbPath = path.join(dir, 'orc.db');

    // 1. Seed DB with skipAutoMaintenance=true and create significant freelist pages
    const store1 = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    populateAndDeleteFreelist(store1, 80, 8192);

    // Default 20MB threshold should NOT vacuum a ~650KB freelist
    const belowBytes = store1.reclaimFreelistIfNeeded();
    expect(belowBytes.vacuumed).toBe(false);
    expect(belowBytes.freelistPages).toBeGreaterThan(0);

    // Ratio gate: meeting byte threshold but failing ratio threshold (> 0.999) skips VACUUM
    const belowRatio = store1.reclaimFreelistIfNeeded({
      minFreelistBytes: 1024,
      minFreelistRatio: 0.999,
    });
    expect(belowRatio.vacuumed).toBe(false);

    // Manual compactDatabase() always compacts and shrinks byte size
    const manual = store1.compactDatabase();
    expect(manual.vacuumed).toBe(true);
    expect(manual.freelistPages).toBeGreaterThan(0);
    expect(manual.afterBytes).toBeLessThan(manual.beforeBytes);

    // Re-create freelist pages and stale migration backup files before reopening
    populateAndDeleteFreelist(store1, 80, 8192);
    const beforeReopenStats = store1.reclaimFreelistIfNeeded({
      minFreelistBytes: 1024 * 1024 * 1024,
      minFreelistRatio: 0.3,
    });
    expect(beforeReopenStats.freelistPages).toBeGreaterThan(0);
    store1.close();

    const bakNames = [
      'orc.db.bak-v10-to-v11',
      'orc.db.bak-v11-to-v12',
      'orc.db.bak-v12-to-v13',
      'orc.db.bak-v13-to-v14',
    ];
    bakNames.forEach((name, idx) => {
      const full = path.join(dir, name);
      fs.writeFileSync(full, `bak-${idx}`);
      const mtime = new Date(Date.now() - (bakNames.length - idx) * 60_000);
      fs.utimesSync(full, mtime, mtime);
    });

    // 2. Reopen WITH startup maintenance enabled (low byte threshold for fast unit test)
    const store2 = new SqliteStore({
      dbPath,
      maxMigrationBackups: 2,
      vacuumMinFreelistBytes: 100 * 1024,
      vacuumMinFreelistRatio: 0.3,
    });
    openStores.push(store2);

    // Startup rotated stale migration backups down to 2
    const remainingBaks = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('orc.db.bak-v'))
      .sort();
    expect(remainingBaks).toEqual(['orc.db.bak-v12-to-v13', 'orc.db.bak-v13-to-v14']);

    // Startup auto-VACUUM reclaimed the freelist pages
    const afterReopen = store2.reclaimFreelistIfNeeded({
      minFreelistBytes: 1,
      minFreelistRatio: 0.01,
    });
    expect(afterReopen.freelistPages).toBe(0);
    expect(afterReopen.vacuumed).toBe(false);

    // :memory: compactDatabase is a safe no-op
    const memStore = new SqliteStore({ dbPath: ':memory:' });
    openStores.push(memStore);
    expect(memStore.compactDatabase().vacuumed).toBe(false);
  });

  it('defaults task_run to 120s async soft-detach, returns running snapshot + runId on timeout, and updates system prompt', async () => {
    expect(DEFAULT_TASK_RUN_MAX_WAIT_MS).toBe(120_000);

    const dir = makeTempDir('orc-s154-taskrun-');
    const workerStarted = createDeferred();
    const releaseWorker = createDeferred();
    let workerSignal: AbortSignal | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      workerSignal = req.signal;
      workerStarted.resolve();
      await releaseWorker.promise;
      return {
        text: '## Summary\nSoft-detached worker completed.\n## Artifacts\n- src/opt.ts',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Task run 120s soft-detach',
      goal: 'Verify default 120s detach and prompt convergence',
      preset: 'ship',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Inspect module',
      objective: 'Run slow scout',
      roleId: 'explorer',
    });

    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'personal',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });

    // Prompt no longer recommends "(or `task_run({ mode: \"next_wave\" })`)" and uses runId (not dispatchId)
    expect(bundle.systemPrompt).not.toContain('(or `task_run({ mode: "next_wave" })`)');
    expect(bundle.systemPrompt).not.toContain('dispatchId');
    expect(bundle.systemPrompt).toContain('task_wait({ runId, maxWaitMs: 120000 })');
    expect(bundle.systemPrompt).toContain('High-Frequency Task Tool Signatures');
    expect(bundle.systemPrompt).toContain('task_set_tree({');
    expect(bundle.systemPrompt).toContain('task_dispatch({');
    expect(bundle.systemPrompt).toContain('task_wait({');
    expect(bundle.systemPrompt).toContain('task_insert({');

    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const execCtx = {
      runId: 'call_s154_1',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // Spy waitForDispatch to verify omitting maxWaitMs passes DEFAULT_TASK_RUN_MAX_WAIT_MS (120_000)
    const waitSpy = vi.spyOn(app.sessionTasks, 'waitForDispatch');
    const origWait = app.sessionTasks.waitForDispatch.bind(app.sessionTasks);
    let observedMaxWaitMs: number | undefined;
    waitSpy.mockImplementationOnce((sessionRef, opts) => {
      observedMaxWaitMs = opts?.maxWaitMs;
      // Use a short real wait so the test proves soft-detach behavior immediately
      return origWait(sessionRef, { ...opts, maxWaitMs: 60 });
    });

    const detachedRaw = await byName.get('task_run')!.execute({ mode: 'next_wave' }, execCtx);
    expect(observedMaxWaitMs).toBe(DEFAULT_TASK_RUN_MAX_WAIT_MS);
    expect(detachedRaw.isError).toBe(false);

    const detached = JSON.parse(detachedRaw.content) as TaskWaitResult & { mode: string };
    expect(detached.mode).toBe('next_wave');
    expect(detached.status).toBe('running');
    expect(detached.timedOut).toBe(true);
    expect(detached.runId).toMatch(/^run_/);
    expect(detached.runningKeys).toEqual(['T1']);
    expect(detached.hint).toContain('task_wait');
    expect(workerSignal?.aborted).toBe(false);

    // Release worker and collect final completion via task_wait
    releaseWorker.resolve();
    const waitedRaw = await byName
      .get('task_wait')!
      .execute({ runId: detached.runId, maxWaitMs: 2000 }, execCtx);
    expect(waitedRaw.isError).toBe(false);
    const waited = JSON.parse(waitedRaw.content) as TaskWaitResult;
    expect(waited.status).toBe('completed');
    expect(waited.completedKeys).toEqual(['T1']);
    expect(waited.waveResult?.executed[0]?.summary).toBe('Soft-detached worker completed.');
  });

  it('protects orch_consult_role, orch_run_council, and orch_run_review with default 120s soft timeout', async () => {
    expect(DEFAULT_ORCH_SYNC_MAX_WAIT_MS).toBe(120_000);

    const repoDir = makeTempDir('orc-s154-orch-timeout-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', 'app.ts'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const a = 2;\n', 'utf8');

    const consultGate = createDeferred<string>();
    const councilGate = createDeferred<string>();
    const reviewUnsavedGate = createDeferred<string>();
    const reviewSavedGate = createDeferred<string>();
    let unsavedReviewSignal: AbortSignal | undefined;
    let savedReviewSignal: AbortSignal | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('SLOW_CONSULT')) {
        return { text: await consultGate.promise };
      }
      if (req.input.includes('SLOW_COUNCIL')) {
        return { text: await councilGate.promise };
      }
      if (req.input.includes('REVIEW_SAVED_TEST')) {
        savedReviewSignal = req.signal;
        return { text: await reviewSavedGate.promise };
      }
      if (req.input.includes('app.ts') || req.input.includes('Code Review')) {
        unsavedReviewSignal = req.signal;
        return { text: await reviewUnsavedGate.promise };
      }
      return { text: 'fast ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: repoDir, bridge });
    openApps.push(app);
    seedProvider(app);
    app.roles.setCouncilMaster({ harnessKind: 'native', providerId: 'openai', model: 'gpt-5' });
    app.roles.setCouncilSeat('alpha', {
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-5-mini',
    });
    app.roles.setCouncilSeat('beta', {
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-5',
    });

    const ws = app.workSessions.createWorkSession({
      title: 'Orch sync timeout test',
      goal: 'Guard orch_* against 180s MCP kill',
      cwd: repoDir,
      useWorktree: false,
    });
    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'personal',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: repoDir,
      permissionMode: 'auto',
    });
    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const execCtx = {
      runId: 'call_orch_to',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // 1. orch_consult_role soft-detaches cleanly at maxWaitMs with delegationId & orch_list_delegations guidance
    const consultRes = await byName
      .get('orch_consult_role')!
      .execute({ roleId: 'oracle', prompt: 'SLOW_CONSULT', maxWaitMs: 60 }, execCtx);
    expect(consultRes.isError).toBe(false);
    const consultJson = JSON.parse(consultRes.content) as {
      ok: boolean;
      timedOut: boolean;
      status: string;
      tool: string;
      maxWaitMs: number;
      delegationId?: string;
      guidance: string;
    };
    expect(consultJson).toMatchObject({
      ok: false,
      timedOut: true,
      status: 'running',
      tool: 'orch_consult_role',
      maxWaitMs: 60,
    });
    expect(consultJson.delegationId).toMatch(/^dlg_/);
    expect(consultJson.guidance).toContain('orch_list_delegations');

    // 2. orch_run_council soft-detaches cleanly at maxWaitMs with delegationId & orch_list_delegations guidance
    const councilRes = await byName
      .get('orch_run_council')!
      .execute({ prompt: 'SLOW_COUNCIL', maxWaitMs: 60 }, execCtx);
    expect(councilRes.isError).toBe(false);
    const councilJson = JSON.parse(councilRes.content) as {
      ok: boolean;
      timedOut: boolean;
      status: string;
      tool: string;
      delegationId?: string;
      guidance: string;
    };
    expect(councilJson).toMatchObject({
      ok: false,
      timedOut: true,
      status: 'running',
      tool: 'orch_run_council',
    });
    expect(councilJson.delegationId).toMatch(/^dlg_/);
    expect(councilJson.guidance).toContain('orch_list_delegations');

    // 3a. orch_run_review with save=false (default) aborts cleanly on timeout to prevent silent discard
    const reviewRes = await byName
      .get('orch_run_review')!
      .execute({ mode: 'uncommitted', maxWaitMs: 60 }, execCtx);
    expect(reviewRes.isError).toBe(false);
    const reviewJson = JSON.parse(reviewRes.content) as {
      ok: boolean;
      timedOut: boolean;
      cancelled: boolean;
      savedOnComplete: boolean;
      status: string;
      tool: string;
    };
    expect(reviewJson).toMatchObject({
      ok: false,
      timedOut: true,
      cancelled: true,
      savedOnComplete: false,
      status: 'cancelled_on_timeout',
      tool: 'orch_run_review',
    });
    expect(unsavedReviewSignal?.aborted).toBe(true);

    // 3b. orch_run_review with save=true detaches without aborting so the completed report is persisted to disk
    const savedReviewRes = await byName
      .get('orch_run_review')!
      .execute(
        { mode: 'uncommitted', save: true, contextNote: 'REVIEW_SAVED_TEST', maxWaitMs: 60 },
        execCtx,
      );
    expect(savedReviewRes.isError).toBe(false);
    const savedReviewJson = JSON.parse(savedReviewRes.content) as {
      ok: boolean;
      timedOut: boolean;
      cancelled: boolean;
      savedOnComplete: boolean;
      status: string;
      tool: string;
    };
    expect(savedReviewJson).toMatchObject({
      ok: false,
      timedOut: true,
      cancelled: false,
      savedOnComplete: true,
      status: 'running',
      tool: 'orch_run_review',
    });
    expect(savedReviewSignal?.aborted).toBe(false);

    // Release gates and let detached background promises settle before app.close()
    consultGate.resolve('consult finished late');
    councilGate.resolve('council finished late');
    reviewUnsavedGate.resolve(JSON.stringify({ findings: [] }));
    reviewSavedGate.resolve(JSON.stringify({ findings: [] }));
    await new Promise((r) => setTimeout(r, 40));

    // Fast path still preserves exact original return formats
    const fastConsult = await byName
      .get('orch_consult_role')!
      .execute({ roleId: 'explorer', prompt: 'FAST_CONSULT' }, execCtx);
    expect(fastConsult.isError).toBe(false);
    expect(fastConsult.content).toBe('fast ok');
  });

  it('hides all kb_* tools when the current domain has zero enabled knowledge sources and exposes them once enabled', () => {
    const dir = makeTempDir('orc-s154-kb-');
    const kbRoot = path.join(dir, 'kb');
    fs.mkdirSync(kbRoot, { recursive: true });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    const domain = app.domains.getActive();

    // 1. Zero sources -> createTools returns [] for knowledge plugin
    const emptyBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: 'personal',
      sessionId: 'ses_kb_1',
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(emptyBundle.tools.filter((t) => t.name.startsWith('kb_'))).toEqual([]);

    // 2. Disabled source or source scoped only to another domain -> still hides kb_*
    app.knowledge.addSource({
      id: 'work-only',
      kind: 'local-markdown',
      rootDir: kbRoot,
      domains: ['work'],
      enabled: true,
    });
    app.knowledge.addSource({
      id: 'personal-disabled',
      kind: 'local-markdown',
      rootDir: kbRoot,
      domains: ['personal'],
      enabled: false,
    });
    const stillEmpty = app.plugins.resolve({
      mode: 'main',
      domainId: domain.id,
      domainSlug: 'personal',
      sessionId: 'ses_kb_2',
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(stillEmpty.tools.filter((t) => t.name.startsWith('kb_'))).toEqual([]);

    // 3. Enabling a source for 'personal' exposes all 4 kb_* tools
    app.knowledge.updateSource('personal-disabled', { enabled: true });
    const activeBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: 'personal',
      sessionId: 'ses_kb_3',
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(activeBundle.tools.filter((t) => t.name.startsWith('kb_')).map((t) => t.name)).toEqual([
      'kb_list_sources',
      'kb_search',
      'kb_read',
      'kb_write',
    ]);
  });

  it('prunes main-only tools from work_session while keeping main 100% intact and injects Layer 2 inline signatures & light reconnaissance budget', () => {
    const dir = makeTempDir('orc-s154-prune-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    const domain = app.domains.getActive();
    const ws = app.workSessions.createWorkSession({
      title: 'Tool surface slimming',
      goal: 'Verify work_session pruning & prompt rules',
      preset: 'epic',
      cwd: dir,
      useWorktree: false,
    });

    const mainBundle = app.plugins.resolve({
      mode: 'main',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: 'ses_main',
      cwd: dir,
      permissionMode: 'auto',
    });
    const wsBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });

    const mainOnlyTools = [
      'orc_doctor_evolve',
      'session_dispatch',
      'session_rename',
      'session_archive',
      'session_unarchive',
      'session_list_inbox',
      'session_ack_handoff',
    ];
    const mainNames = new Set(mainBundle.tools.map((t) => t.name));
    const wsNames = new Set(wsBundle.tools.map((t) => t.name));

    for (const toolName of mainOnlyTools) {
      expect(mainNames.has(toolName)).toBe(true);
      expect(wsNames.has(toolName)).toBe(false);
    }

    // Main-only prompt line omitted in work_session, and work_session orc_update_config prompt does not guide mutating global bindings
    expect(mainBundle.systemPrompt).toContain('orc_doctor_evolve');
    expect(wsBundle.systemPrompt).not.toContain('orc_doctor_evolve');
    expect(mainBundle.systemPrompt).toContain('default harness, providers, presets, roles');
    expect(wsBundle.systemPrompt).not.toContain('default harness, providers, presets, roles');
    expect(wsBundle.systemPrompt).toContain('global harness/provider/preset/role bindings are blocked');

    // Layer 2 prompt inlines 4 high-frequency session tool signatures + light reconnaissance budget
    expect(wsBundle.systemPrompt).toContain('High-Frequency Session Tool Signatures');
    expect(wsBundle.systemPrompt).toContain('session_advance_step({');
    expect(wsBundle.systemPrompt).toContain('session_complete({');
    expect(wsBundle.systemPrompt).toContain('session_transition({');
    expect(wsBundle.systemPrompt).toContain('session_record_wrapup({');
    expect(wsBundle.systemPrompt).toContain('Light Reconnaissance Budget');
    expect(wsBundle.systemPrompt).toContain('@explorer');
    expect(wsBundle.systemPrompt).toContain('reuseWorkerFromTaskKey');
  });

  it('routes task_run(mode="all") through dispatchWave+waitForDispatch with valid runId, no lease/signal leak, and rich idle diagnostics', async () => {
    const dir = makeTempDir('orc-s154-mode-all-');
    const workerStarted = createDeferred();
    const releaseWorker = createDeferred();
    let workerSignal: AbortSignal | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('SLOW_ALL_T1')) {
        workerSignal = req.signal;
        workerStarted.resolve();
        await releaseWorker.promise;
        return { text: '## Summary\nT1 finished via mode=all.\n## Artifacts\n- src/a.ts' };
      }
      return { text: '## Summary\nT2 finished via mode=all.\n## Artifacts\n- src/b.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Mode all async contract',
      goal: 'Verify mode=all returns real runId and rich idle diagnostics',
      preset: 'ship',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Slow wave 1',
      objective: 'SLOW_ALL_T1',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Dependent wave 2',
      objective: 'Run after T1',
      dependsOn: ['T1'],
      roleId: 'explorer',
    });

    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'personal',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      leaseToken: 'lease_should_not_leak',
      cwd: dir,
      permissionMode: 'auto',
    });
    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const callerAc = new AbortController();
    const execCtx = {
      runId: 'call_mode_all',
      sessionId: ws.transcriptSessionId,
      signal: callerAc.signal,
    };

    const runSessionTasksSpy = vi.spyOn(app.sessionTasks, 'runSessionTasks');

    // 1. mode="all" with keyed tasks goes through dispatchWave + waitForDispatch and returns a REAL runId on timeout
    const detachedRaw = await byName
      .get('task_run')!
      .execute({ mode: 'all', maxWaitMs: 60 }, execCtx);
    expect(runSessionTasksSpy).not.toHaveBeenCalled();
    expect(detachedRaw.isError).toBe(false);
    const detached = JSON.parse(detachedRaw.content) as TaskWaitResult & { mode: string };
    expect(detached.mode).toBe('all');
    expect(detached.status).toBe('running');
    expect(detached.timedOut).toBe(true);
    expect(detached.runId).toMatch(/^run_/);
    expect(detached.runningKeys).toEqual(['T1']);

    // Aborting caller signal after detach MUST NOT abort background worker
    callerAc.abort(new Error('caller closed'));
    expect(workerSignal?.aborted).toBe(false);

    // 2. Subsequent task_wait({ runId }) waits for the REAL running T1 instead of falsely returning completed
    releaseWorker.resolve();
    const waitedRaw = await byName.get('task_wait')!.execute(
      { runId: detached.runId, maxWaitMs: 2000 },
      { runId: 'call_wait_all', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(waitedRaw.isError).toBe(false);
    const waited = JSON.parse(waitedRaw.content) as TaskWaitResult;
    expect(waited.status).toBe('completed');
    expect(waited.completedKeys).toEqual(['T1']);
    expect(waited.nextRunnableKeys).toEqual(['T2']);

    // 3. When dispatched.status !== 'running' (e.g. failed upstream blocks downstream + pending proposal),
    //    task_run returns full diagnostic fields (failedKeys, blockedKeys, remainingTasks, pendingProposals, adaptationGuidance)
    const t2 = app.store.getSessionTaskByKey('work_session', ws.id, 'T2')!;
    app.store.updateSessionTask(t2.id, { status: 'failed', error: 'simulated failure', attempts: 1 });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T3',
      title: 'Blocked downstream',
      objective: 'Depends on failed T2',
      dependsOn: ['T2'],
      roleId: 'fixer',
    });
    app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Follow-up proposal',
      objective: 'Investigate T2 root cause',
      proposedByTaskRef: 'T1',
    });

    const idleRaw = await byName.get('task_run')!.execute(
      { mode: 'next_wave' },
      { runId: 'call_idle', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(idleRaw.isError).toBe(false);
    const idle = JSON.parse(idleRaw.content) as {
      status: string;
      failedKeys: string[];
      blockedKeys: string[];
      remainingTasks: Array<{ key: string; blockedByFailure: boolean }>;
      pendingProposals: Array<{ title: string }>;
      adaptationGuidance: string;
    };
    expect(idle.status).toBe('idle');
    expect(idle.failedKeys).toEqual(['T2']);
    expect(idle.blockedKeys).toEqual(['T3']);
    expect(idle.remainingTasks.find((t) => t.key === 'T3')?.blockedByFailure).toBe(true);
    expect(idle.pendingProposals).toHaveLength(1);
    expect(idle.pendingProposals[0]?.title).toBe('Follow-up proposal');
    expect(idle.adaptationGuidance).toContain('T2');
    expect(idle.adaptationGuidance).toContain('T3');
    expect(idle.adaptationGuidance).toContain('task_adopt_proposal');
  });

  it('guards SqliteStore page-stats PRAGMAs inside try/catch, avoids duplicate pre-VACUUM PRAGMAs, and restores busy_timeout after startup VACUUM', () => {
    expect(STARTUP_VACUUM_BUSY_TIMEOUT_MS).toBe(250);
    expect(DEFAULT_BUSY_TIMEOUT_MS).toBe(5000);

    const dir = makeTempDir('orc-s154-sqlite-guard-');
    const dbPath = path.join(dir, 'orc.db');
    const store = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    openStores.push(store);
    populateAndDeleteFreelist(store, 80, 8192);

    // 1. Track PRAGMA prepare/exec calls during reclaimFreelistIfNeeded with temporary busyTimeoutMs
    let pageCountQueries = 0;
    const origPrepare = store.db.prepare.bind(store.db);
    vi.spyOn(store.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('PRAGMA page_count')) pageCountQueries += 1;
      return origPrepare(sql);
    }) as typeof store.db.prepare);

    const execLog: string[] = [];
    const origExec = store.db.exec.bind(store.db);
    vi.spyOn(store.db, 'exec').mockImplementation(((sql: string) => {
      execLog.push(sql.trim());
      return origExec(sql);
    }) as typeof store.db.exec);

    const res = store.reclaimFreelistIfNeeded({
      minFreelistBytes: 100 * 1024,
      minFreelistRatio: 0.3,
      busyTimeoutMs: STARTUP_VACUUM_BUSY_TIMEOUT_MS,
    });
    expect(res.vacuumed).toBe(true);
    // Exactly 1 pre-VACUUM + 1 post-VACUUM page_count query (no duplicate pre-VACUUM PRAGMA!)
    expect(pageCountQueries).toBe(2);
    expect(execLog).toEqual([
      `PRAGMA busy_timeout = ${STARTUP_VACUUM_BUSY_TIMEOUT_MS};`,
      'VACUUM;',
      `PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`,
    ]);

    // Verify busy_timeout was actually restored to 5000 on SQLite connection
    const busyRow = origPrepare('PRAGMA busy_timeout;').get() as { timeout?: number } | undefined;
    expect(busyRow?.timeout).toBe(DEFAULT_BUSY_TIMEOUT_MS);

    // 2. Non-fatal guard when getDatabasePageStats() throws (e.g. transient PRAGMA failure / closed DB)
    vi.spyOn(store.db, 'prepare').mockImplementation((() => {
      throw new Error('simulated sqlite busy');
    }) as typeof store.db.prepare);
    expect(store.compactDatabase()).toEqual({
      beforeBytes: 0,
      afterBytes: 0,
      freelistPages: 0,
      vacuumed: false,
    });
    expect(store.reclaimFreelistIfNeeded()).toEqual({
      beforeBytes: 0,
      afterBytes: 0,
      freelistPages: 0,
      vacuumed: false,
    });
  });
});

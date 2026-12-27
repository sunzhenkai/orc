import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LATEST_MIGRATION_VERSION,
  SqliteStore,
  WorkSessionLeaseConflictError,
} from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

/**
 * Seeds a genuine v8 SQLite database (pre-v9 lease columns, pre-v10 sage/wrapups, pre-v12 3-layer)
 * to exercise full v8 -> latest migration backup, concurrent opening, and schema upgrade.
 */
function seedLegacyV8Database(dbPath: string, cwd: string): void {
  const db = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  try {
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE domains (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', default_cwd TEXT, system_prompt TEXT,
        default_binding_json TEXT, allowed_providers_json TEXT, env_passthrough_json TEXT,
        is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
        api_key_env TEXT, secret_ref TEXT, default_model TEXT NOT NULL,
        models_json TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('chat','orchestrator','task_orchestrator','subtask')),
        task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT,
        acp_session_id TEXT, cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
        thinking TEXT, tool_calls_json TEXT, usage_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL, problem TEXT NOT NULL, status TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'medium', policy_json TEXT NOT NULL DEFAULT '{}',
        auto_created INTEGER NOT NULL DEFAULT 0, route_reason TEXT, verification_summary TEXT,
        cwd TEXT NOT NULL, origin_session_id TEXT, orchestrator_session_id TEXT NOT NULL,
        active_plan_version INTEGER, permission_mode TEXT, archived_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE task_plans (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, version INTEGER NOT NULL,
        markdown TEXT NOT NULL, sections_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE subtasks (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL,
        objective TEXT NOT NULL, acceptance TEXT NOT NULL DEFAULT '', depends_on_json TEXT NOT NULL DEFAULT '[]',
        role_id TEXT, binding_json TEXT, status TEXT NOT NULL, session_id TEXT NOT NULL,
        summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]', error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE task_todos (
        id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, parent_id TEXT,
        position INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, status TEXT NOT NULL,
        note TEXT, owner_subtask_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE task_checkpoints (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, version INTEGER NOT NULL, stage TEXT NOT NULL,
        confirmed_intent TEXT, criterion TEXT, decisions_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]', next_action TEXT NOT NULL DEFAULT '',
        context_summary TEXT NOT NULL DEFAULT '', active_subtask_keys_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE TABLE task_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, from_status TEXT NOT NULL,
        to_status TEXT NOT NULL, from_tier TEXT NOT NULL, to_tier TEXT NOT NULL,
        reason TEXT, actor TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL
      );
      CREATE TABLE task_handoffs (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, task_id TEXT NOT NULL, origin_session_id TEXT,
        task_status TEXT NOT NULL, outcome TEXT NOT NULL, headline TEXT NOT NULL,
        summary_markdown TEXT NOT NULL, artifacts_json TEXT NOT NULL DEFAULT '[]',
        follow_up_hint TEXT, quick_actions_json TEXT NOT NULL DEFAULT '[]',
        summary_source TEXT NOT NULL, delivery_state TEXT NOT NULL DEFAULT 'pending',
        digested_session_id TEXT, digested_message_id TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT, subtask_id TEXT,
        harness_kind TEXT NOT NULL, agent_ref TEXT NOT NULL, model TEXT, status TEXT NOT NULL,
        usage_json TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT NOT NULL,
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE role_delegations (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, parent_session_id TEXT, task_id TEXT,
        role_id TEXT NOT NULL, mode TEXT NOT NULL, prompt TEXT NOT NULL, binding_label TEXT NOT NULL,
        status TEXT NOT NULL, result_summary TEXT, result_content TEXT, council_payload_json TEXT,
        error TEXT, duration_ms INTEGER, started_at TEXT NOT NULL, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `);

    const insMig = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)');
    for (let v = 1; v <= 8; v += 1) {
      insMig.run(v, now);
    }

    db.prepare(
      `INSERT INTO domains (id, slug, name, description, default_cwd, is_active, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, 1, ?, ?)`,
    ).run('dom_v8', 'personal', 'Personal', cwd, now, now);
    db.prepare(
      `INSERT INTO sessions (id, domain_id, kind, task_id, title, cwd, created_at, updated_at)
       VALUES (?, ?, 'task_orchestrator', 'tsk_v8', 'Legacy V8 Task', ?, ?, ?)`,
    ).run('ses_v8_ws', 'dom_v8', cwd, now, now);
    db.prepare(
      `INSERT INTO tasks (id, domain_id, code, title, problem, status, tier, policy_json, cwd, orchestrator_session_id, created_at, updated_at)
       VALUES (?, ?, 'P-1', 'Legacy V8 Task', 'Migrate me', 'running', 'simple', '{}', ?, 'ses_v8_ws', ?, ?)`,
    ).run('tsk_v8', 'dom_v8', cwd, now, now);
  } finally {
    db.close();
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 47 (#295-s3): SQLite leases, migration hardening, crash recovery & cross-process mutex', () => {
  it('B12: backs up file DB before migrating v8 -> latest, tolerates concurrent stores, and rejects newer schema versions', async () => {
    const dir = await makeTempDir('orc-s47-mig-');
    const dbPath = path.join(dir, 'orc.db');

    seedLegacyV8Database(dbPath, dir);

    // Open two SqliteStore instances back-to-back against the v8 DB -> v9..v12 run cleanly and create backup once
    const s1 = new SqliteStore({ dbPath });
    const s2 = new SqliteStore({ dbPath });
    try {
      const backupPath = `${dbPath}.bak-v8-to-v${LATEST_MIGRATION_VERSION}`;
      const stat = await fs.stat(backupPath);
      expect(stat.size).toBeGreaterThan(0);

      // Both stores see lease columns on work_sessions & role_delegations and migrated legacy task
      const wsCols = s1.db
        .prepare('PRAGMA table_info(work_sessions)')
        .all() as Array<{ name: string }>;
      expect(wsCols.map((c) => c.name)).toEqual(
        expect.arrayContaining(['owner_pid', 'owner_token', 'heartbeat_at']),
      );
      const dlgCols = s2.db
        .prepare('PRAGMA table_info(role_delegations)')
        .all() as Array<{ name: string }>;
      expect(dlgCols.map((c) => c.name)).toEqual(
        expect.arrayContaining(['owner_pid', 'owner_token', 'heartbeat_at']),
      );
      expect(s1.getWorkSessionByRef('P-1')?.title).toBe('Legacy V8 Task');

      // Downgrade protection: future schema version v99 must fail fast on open
      s1.db
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(99, new Date().toISOString());
    } finally {
      s1.close();
      s2.close();
    }

    expect(() => new SqliteStore({ dbPath })).toThrow(/newer than supported/i);
  });

  it('A5: opening a second OrcApp (simulating a CLI subcommand) never cancels active delegations in another OrcApp', async () => {
    const dir = await makeTempDir('orc-s47-a5-');
    const dbPath = path.join(dir, 'orc.db');
    const dlgStarted = createDeferred<void>();
    const releaseDlg = createDeferred<void>();

    const bridgeA = new FakeBridge(async () => {
      dlgStarted.resolve();
      await releaseDlg.promise;
      return { text: 'Explorer finished cleanly.' };
    });
    const appA = createOrcApp({ dbPath, homeDir: dir, bridge: bridgeA });
    try {
      seedProvider(appA);
      const record = appA.delegations.dispatchBackground('explorer', 'Scan codebase modules', {
        cwd: dir,
      });
      await dlgStarted.promise;

      // Second OrcApp (CLI subcommand OR interactive startup with recoverOnStart: true) opens same DB
      const appB = createOrcApp({
        dbPath,
        homeDir: dir,
        bridge: new FakeBridge(),
        recoverOnStart: true,
      });
      try {
        const seenByB = appB.store.getRoleDelegation(record.id)!;
        expect(seenByB.status).toBe('running');
      } finally {
        await appB.close();
      }

      releaseDlg.resolve();
      const settled = await appA.delegations.waitDelegations([record.id]);
      expect(settled[0]!.status).toBe('completed');
    } finally {
      await appA.close();
    }
  });

  it('A6: enforces exclusive WorkSession lease across foreground/background and across separate OrcApp instances', async () => {
    const dir = await makeTempDir('orc-s47-a6-');
    const dbPath = path.join(dir, 'orc.db');
    const runStarted = createDeferred<void>();
    const releaseRun = createDeferred<void>();

    const bridgeA = new FakeBridge(async () => {
      runStarted.resolve();
      await releaseRun.promise;
      return { text: '## Summary\nDone cleanly.\nARTIFACTS: src/done.ts' };
    });

    const appA = createOrcApp({ dbPath, homeDir: dir, bridge: bridgeA });
    const appB = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(appA);
      const ws = appA.workSessions.createWorkSession({
        title: 'Mutex session',
        goal: 'Prevent double run',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });

      const handle = appA.workSessionRunner.dispatchRunTasks({ sessionRef: ws.id });
      await runStarted.promise;

      // Same OrcApp foreground runSessionTasks must reject with WorkSessionLeaseConflictError
      await expect(appA.sessionTasks.runSessionTasks(ws.id)).rejects.toThrow(
        WorkSessionLeaseConflictError,
      );

      // Second OrcApp attempting runSessionTasks or dispatchResume must also reject with holder PID
      await expect(appB.sessionTasks.runSessionTasks(ws.id)).rejects.toThrow(
        new RegExp(`PID ${process.pid}`),
      );
      expect(() => appB.workSessionRunner.dispatchResume({ sessionRef: ws.id })).toThrow(
        WorkSessionLeaseConflictError,
      );

      // Once first run completes, lease is released cleanly
      releaseRun.resolve();
      const finished = await handle.promise;
      expect(finished.session.status).toBe('done');
      expect(appB.store.getWorkSessionLease(ws.id).active).toBe(false);
    } finally {
      await appB.close();
      await appA.close();
    }
  });

  it('B2: recoverStaleRuns reclaims dead-PID/expired WorkSessions, waiting_approval tasks, and dead delegations on startup', async () => {
    const dir = await makeTempDir('orc-s47-b2-');
    const dbPath = path.join(dir, 'orc.db');

    const setupApp = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    let directSessionId: string;
    let dagSessionId: string;
    let deadDlgId: string;
    try {
      seedProvider(setupApp);

      // Simulate crashed direct session left active with dead PID (99999999)
      const directSession = setupApp.workSessions.createWorkSession({
        title: 'Crashed direct session',
        goal: 'Was killed mid-run',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      directSessionId = directSession.id;
      setupApp.store.db
        .prepare(
          'UPDATE work_sessions SET owner_pid = ?, owner_token = ?, heartbeat_at = ? WHERE id = ?',
        )
        .run(
          99_999_999,
          'dead_inst:run:1',
          new Date(Date.now() - 120_000).toISOString(),
          directSession.id,
        );

      // Simulate crashed DAG session with a task stuck in waiting_approval
      const dagSession = setupApp.workSessions.createWorkSession({
        title: 'Crashed DAG session',
        goal: 'Waiting approval when killed',
        cwd: dir,
        policy: { verificationMode: 'quick' },
      });
      dagSessionId = dagSession.id;
      const tasks = setupApp.sessionTasks.replaceExecutableTasks(dagSession.id, [
        { key: 'S1', title: 'Blocked step', objective: 'Do work' },
      ]);
      setupApp.store.updateSessionTask(tasks[0]!.id, { status: 'waiting_approval' });
      setupApp.store.db
        .prepare(
          'UPDATE work_sessions SET owner_pid = ?, owner_token = ?, heartbeat_at = ? WHERE id = ?',
        )
        .run(
          99_999_999,
          'dead_inst:run:2',
          new Date(Date.now() - 120_000).toISOString(),
          dagSession.id,
        );

      // Simulate crashed delegation left in running with expired heartbeat
      const deadDlg = setupApp.store.createRoleDelegation({
        domainId: setupApp.domains.resolve().id,
        roleId: 'explorer',
        mode: 'background',
        prompt: 'Dead explorer',
        bindingLabel: 'native:openai@gpt-4o',
        status: 'running',
        ownerPid: 99_999_999,
        ownerToken: 'dead_inst',
        heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      });
      deadDlgId = deadDlg.id;
    } finally {
      await setupApp.close();
    }

    // Reopen with recoverOnStart: true -> all dead rows cleanly recovered
    const restarted = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(),
      recoverOnStart: true,
    });
    try {
      expect(restarted.workSessions.getWorkSession(directSessionId).status).toBe('paused');
      expect(restarted.workSessions.getWorkSession(dagSessionId).status).toBe('paused');
      expect(restarted.store.getSessionTaskByKey('work_session', dagSessionId, 'S1')!.status).toBe(
        'pending',
      );
      expect(restarted.store.getLatestSessionCheckpoint(directSessionId)?.stage).toBe('paused');
      expect(restarted.store.getWorkSessionLease(directSessionId).active).toBe(false);
      expect(restarted.store.getRoleDelegation(deadDlgId)!.status).toBe('cancelled');
    } finally {
      await restarted.close();
    }
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LATEST_MIGRATION_VERSION,
  SqliteStore,
  TaskLeaseConflictError,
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 47 (#295-s3): SQLite v9 leases, migration hardening, crash recovery & cross-process mutex', () => {
  it('B12: backs up file DB before migrating v8 -> v9, tolerates concurrent stores, and rejects newer schema versions', async () => {
    const dir = await makeTempDir('orc-s47-mig-');
    const dbPath = path.join(dir, 'orc.db');

    // Create a DB and simulate a v8 DB (remove v9 migration record + v9 columns via table recreation isn't needed;
    // simply delete v9 row and drop v9 columns using SQLite 3.35+ ALTER TABLE DROP COLUMN)
    const storeV8 = new SqliteStore({ dbPath });
    storeV8.db.exec(`
      DROP INDEX IF EXISTS idx_tasks_owner_token;
      DROP INDEX IF EXISTS idx_role_delegations_owner_token;
      ALTER TABLE tasks DROP COLUMN owner_pid;
      ALTER TABLE tasks DROP COLUMN owner_token;
      ALTER TABLE tasks DROP COLUMN heartbeat_at;
      ALTER TABLE role_delegations DROP COLUMN owner_pid;
      ALTER TABLE role_delegations DROP COLUMN owner_token;
      ALTER TABLE role_delegations DROP COLUMN heartbeat_at;
      DROP TABLE IF EXISTS task_wrapups;
      DELETE FROM schema_migrations WHERE version >= 9;
    `);
    storeV8.close();

    // Open two SqliteStore instances back-to-back against the v8 DB -> v9 runs cleanly and creates backup once
    const s1 = new SqliteStore({ dbPath });
    const s2 = new SqliteStore({ dbPath });
    try {
      const backupPath = `${dbPath}.bak-v8-to-v${LATEST_MIGRATION_VERSION}`;
      const stat = await fs.stat(backupPath);
      expect(stat.size).toBeGreaterThan(0);

      // Both stores see v9 columns
      const taskCols = s1.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
      expect(taskCols.map((c) => c.name)).toEqual(
        expect.arrayContaining(['owner_pid', 'owner_token', 'heartbeat_at']),
      );
      const dlgCols = s2.db
        .prepare('PRAGMA table_info(role_delegations)')
        .all() as Array<{ name: string }>;
      expect(dlgCols.map((c) => c.name)).toEqual(
        expect.arrayContaining(['owner_pid', 'owner_token', 'heartbeat_at']),
      );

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

  it('A6: enforces exclusive task lease across foreground/background and across separate OrcApp instances', async () => {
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
      const task = appA.planner.createTask({
        title: 'Mutex task',
        problem: 'Prevent double run',
        cwd: dir,
        tier: 'simple',
      });

      const handle = appA.backgroundTasks.dispatchRunTask({ taskRef: task.id });
      await runStarted.promise;

      // Same OrcApp foreground runTask must reject with TaskLeaseConflictError
      await expect(appA.orchestrator.runTask(task.id)).rejects.toThrow(TaskLeaseConflictError);

      // Second OrcApp attempting runTask or resumeTask must also reject with holder PID
      await expect(appB.orchestrator.runTask(task.id)).rejects.toThrow(
        new RegExp(`PID ${process.pid}`),
      );
      expect(() => appB.orchestrator.resumeTask(task.id)).toThrow(TaskLeaseConflictError);

      // Once first run completes, lease is released and task can be transitioned/re-run cleanly
      releaseRun.resolve();
      const finished = await handle.promise;
      expect(finished.status).toBe('completed');
      expect(appB.store.getTaskLease(task.id).active).toBe(false);
    } finally {
      await appB.close();
      await appA.close();
    }
  });

  it('B2: recoverStaleRuns reclaims dead-PID/expired tasks, waiting_approval subtasks, and dead delegations on startup', async () => {
    const dir = await makeTempDir('orc-s47-b2-');
    const dbPath = path.join(dir, 'orc.db');

    const setupApp = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    let directTaskId: string;
    let dagTaskId: string;
    let deadDlgId: string;
    try {
      seedProvider(setupApp);

      // Simulate crashed direct task left in running with dead PID (99999999)
      const directTask = setupApp.planner.createTask({
        title: 'Crashed direct task',
        problem: 'Was killed mid-run',
        cwd: dir,
        tier: 'simple',
      });
      directTaskId = directTask.id;
      setupApp.planner.transitionTask(directTask.id, 'running');
      setupApp.store.db
        .prepare('UPDATE tasks SET owner_pid = ?, owner_token = ?, heartbeat_at = ? WHERE id = ?')
        .run(99_999_999, 'dead_inst:run:1', new Date(Date.now() - 120_000).toISOString(), directTask.id);

      // Simulate crashed DAG task with a subtask stuck in waiting_approval
      const dagTask = setupApp.planner.createTask({
        title: 'Crashed DAG task',
        problem: 'Waiting approval when killed',
        cwd: dir,
        tier: 'simple',
        policy: { executionMode: 'dag', planMode: 'none', verificationMode: 'quick' },
      });
      dagTaskId = dagTask.id;
      const subs = setupApp.orchestrator.replaceSubtasks(dagTask.id, [
        { key: 'S1', title: 'Blocked step', objective: 'Do work' },
      ]);
      setupApp.planner.transitionTask(dagTask.id, 'running');
      setupApp.store.updateSubtask(subs[0]!.id, { status: 'waiting_approval' });
      setupApp.store.db
        .prepare('UPDATE tasks SET owner_pid = ?, owner_token = ?, heartbeat_at = ? WHERE id = ?')
        .run(99_999_999, 'dead_inst:run:2', new Date(Date.now() - 120_000).toISOString(), dagTask.id);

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
      expect(restarted.planner.getTask(directTaskId).status).toBe('paused');
      expect(restarted.planner.getTask(dagTaskId).status).toBe('paused');
      expect(restarted.store.getSubtaskByKey(dagTaskId, 'S1')!.status).toBe('ready');
      expect(restarted.store.getLatestTaskCheckpoint(directTaskId)?.stage).toBe('paused');
      expect(restarted.store.getTaskLease(directTaskId).active).toBe(false);
      expect(restarted.store.getRoleDelegation(deadDlgId)!.status).toBe('cancelled');
    } finally {
      await restarted.close();
    }
  });
});

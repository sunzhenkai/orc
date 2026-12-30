import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { formatSessionTaskTreeLines } from '../src/app/session-task-service.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 1: SQLite v1→v12 migration, multi-level SessionTasks, Checkpoints & Workers view', () => {
  it('migrates an existing v1 SQLite database to v12 without losing sessions/messages/tasks/runs', async () => {
    const dir = await makeTempDir('orc-v1-mig-');
    const dbPath = path.join(dir, 'orc.db');

    // Create a realistic v1 database manually
    const v1 = new DatabaseSync(dbPath);
    v1.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-12-01T00:00:00.000Z');
      CREATE TABLE domains (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', default_cwd TEXT, system_prompt TEXT,
        default_binding_json TEXT, allowed_providers_json TEXT, env_passthrough_json TEXT,
        is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
        api_key_env TEXT, secret_ref TEXT, default_model TEXT NOT NULL, models_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'task_orchestrator', 'subtask')),
        task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT, acp_session_id TEXT,
        cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL, thinking TEXT, tool_calls_json TEXT, usage_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, problem TEXT NOT NULL, status TEXT NOT NULL,
        cwd TEXT NOT NULL, origin_session_id TEXT, orchestrator_session_id TEXT NOT NULL,
        active_plan_version INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE task_plans (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, markdown TEXT NOT NULL, sections_json TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id, version)
      );
      CREATE TABLE subtasks (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        key TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, acceptance TEXT NOT NULL DEFAULT '',
        depends_on_json TEXT NOT NULL DEFAULT '[]', binding_json TEXT, status TEXT NOT NULL,
        session_id TEXT NOT NULL, summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]',
        error TEXT, attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_id, key)
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        task_id TEXT, subtask_id TEXT, harness_kind TEXT NOT NULL, agent_ref TEXT NOT NULL,
        model TEXT, status TEXT NOT NULL, usage_json TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );

      INSERT INTO domains VALUES ('dom_1', 'personal', 'Personal', '', NULL, NULL, NULL, NULL, NULL, 1, '2026-12-01', '2026-12-01');
      INSERT INTO sessions VALUES ('ses_old', 'dom_1', 'chat', NULL, NULL, 'Old Chat', NULL, NULL, '/tmp', '2026-12-01', '2026-12-01');
      INSERT INTO messages VALUES ('msg_old', 'ses_old', 'user', 'hello v1', NULL, NULL, NULL, '2026-12-01');
      INSERT INTO runs VALUES ('run_old', 'ses_old', NULL, NULL, 'native', 'native:openai', 'gpt-4o', 'completed', NULL, NULL, '2026-12-01', '2026-12-01');
    `);
    v1.close();

    // Open with OrcApp -> triggers v2..v12 migrations
    const app = createOrcApp({ dbPath, bridge: new FakeBridge() });
    try {
      const oldSes = app.chat.getSession('ses_old');
      expect(oldSes.title).toBe('Old Chat');
      expect(oldSes.kind).toBe('main');
      expect(app.chat.listMessages('ses_old')[0]?.content).toBe('hello v1');
      expect(app.store.listRuns({})[0]?.id).toBe('run_old');

      // Now creating a 'work' kind transcript session succeeds under v12 schema
      const workSes = app.store.createSession({
        domainId: 'dom_1',
        kind: 'work',
        title: 'Work Session Transcript',
        cwd: '/tmp',
      });
      expect(workSes.kind).toBe('work');
    } finally {
      await app.close();
    }
  });

  it('supports multi-level SessionTask trees, cross-scope id isolation, cycle rejection, cascading delete & formatted rendering', async () => {
    const app = createOrcApp({ dbPath: ':memory:', bridge: new FakeBridge() });
    try {
      const ws1 = app.workSessions.createWorkSession({ title: 'Session A', goal: 'Build A' });
      const ws2 = app.workSessions.createWorkSession({ title: 'Session B', goal: 'Build B' });

      const snap1 = app.sessionTasks.setTree('work_session', ws1.id, [
        {
          id: '1',
          title: 'Design API',
          status: 'done',
          children: [
            {
              id: '1.1',
              title: 'Define schema',
              status: 'done',
              children: [
                { id: '1.1.1', title: 'Write Zod validators', status: 'done' },
              ],
            },
            { id: '1.2', key: 'T1', title: 'Review endpoints', status: 'in_progress' },
          ],
        },
        {
          id: '2',
          title: 'Implement & test',
          status: 'pending',
          note: 'Wait for API review',
        },
      ]);

      expect(snap1.summary).toEqual({
        total: 5,
        pending: 1,
        inProgress: 1,
        waitingApproval: 0,
        done: 3,
        blocked: 0,
        failed: 0,
        cancelled: 0,
        skipped: 0,
      });
      expect(snap1.roots).toHaveLength(2);
      expect(snap1.roots[0]!.children[0]!.children[0]!.depth).toBe(2);

      // Same short IDs ('1', '1.1') in another work_session scope must NOT collide
      const snap2 = app.sessionTasks.setTree('work_session', ws2.id, [
        {
          id: '1',
          title: 'Other session step',
          children: [{ id: '1.1', title: 'Sub-step' }],
        },
      ]);
      expect(snap2.summary.total).toBe(2);

      // Upsert child under ws2's '1' using short id
      const added = app.sessionTasks.upsertTask('work_session', ws2.id, {
        parentId: '1',
        title: 'Second child',
        status: 'in_progress',
      });
      expect(added.parentId).toBe(snap2.roots[0]!.id);

      // Cycle detection: cannot reparent '1' under its own descendant '1.1.1'
      expect(() =>
        app.sessionTasks.upsertTask('work_session', ws1.id, { id: '1', parentId: '1.1.1' }),
      ).toThrow(/cycle/i);

      // Render expanded vs collapsed ASCII tree
      const expandedLines = formatSessionTaskTreeLines(snap1.roots);
      expect(expandedLines).toHaveLength(5);
      expect(expandedLines.join('\n')).toContain('└─ ✓ Write Zod validators');
      expect(expandedLines.join('\n')).toContain('▶ [T1] Review endpoints');

      const collapsedLines = formatSessionTaskTreeLines(snap1.roots, {
        collapsedIds: new Set([snap1.roots[0]!.id]),
      });
      expect(collapsedLines).toHaveLength(2);
      expect(collapsedLines[0]).toContain('[+2]');

      // Protected done/in_progress subtree cannot be removed silently
      expect(() => app.sessionTasks.removeTask('work_session', ws1.id, '1')).toThrow(
        /PROTECTED_TASK/i,
      );

      // Cascading delete removes unprotected pending subtree
      const pendingChild = app.sessionTasks.upsertTask('work_session', ws1.id, {
        id: '2.1',
        parentId: '2',
        title: 'Prepare test fixtures',
        status: 'pending',
      });
      app.sessionTasks.upsertTask('work_session', ws1.id, {
        id: '2.1.1',
        parentId: pendingChild.id,
        title: 'Seed mock rows',
        status: 'pending',
      });
      expect(app.sessionTasks.getTree('work_session', ws1.id).summary.total).toBe(7);
      expect(app.sessionTasks.removeTask('work_session', ws1.id, '2')).toBe(true);
      expect(app.sessionTasks.getTree('work_session', ws1.id).summary.total).toBe(4);
    } finally {
      await app.close();
    }
  });

  it('persists versioned checkpoints, builds breakpoint resume packets & aggregates Worker bindings', async () => {
    const app = createOrcApp({ dbPath: ':memory:', bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const ws = app.workSessions.createWorkSession({
        title: 'Refactor Auth',
        goal: 'Add JWT refresh',
      });

      // Before adding executable tasks, Workers list has no task worker entries
      const preWorkers = app.sessionTasks.listWorkers({ domainSlug: 'default' });
      expect(preWorkers).toEqual([]);

      // Add executable session tasks & assign distinct binding to T1
      const t1 = app.sessionTasks.addExecutableTask(ws.code, {
        key: 'T1',
        title: 'Build token issuer',
        objective: 'Implement RS256 signing',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
      });
      app.sessionTasks.addExecutableTask(ws.code, {
        key: 'T2',
        title: 'Add middleware tests',
        objective: 'Cover expiry and revocation',
        dependsOn: ['T1'],
      });
      app.sessionTasks.completeTask(ws.code, 'T1', 'Token issuer implemented');
      app.store.updateSessionTask(t1.id, { artifacts: ['src/auth.ts'] });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        status: 'in_progress',
      });

      const chk1 = app.checkpoints.saveCheckpoint(ws.code, {
        stage: 'active',
        confirmedIntent: 'Support JWT refresh rotation',
        criterion: 'All auth unit tests green',
        decisions: ['Use RS256 keys', 'Rotate refresh tokens on every use'],
        blockers: [],
        nextAction: 'Run T2 middleware tests',
        contextSummary: 'T1 completed cleanly with src/auth.ts.',
      });
      expect(chk1.version).toBe(1);

      const resume = app.checkpoints.buildResumeSnapshot(ws.code);
      expect(resume.completedTasks.map((t) => t.key)).toEqual(['T1']);
      expect(resume.remainingTasks.map((t) => t.key)).toEqual(['T2']);
      expect(resume.resumePrompt).toContain('DO NOT re-run completed tasks');
      expect(resume.resumePrompt).toContain('Token issuer implemented');
      expect(resume.resumePrompt).toContain('src/auth.ts');
      expect(resume.resumePrompt).toContain('[T2] Add middleware tests');
      expect(resume.resumePrompt).toContain('Run T2 middleware tests');

      // Workers view lists T1 (explicit binding) and T2 (inherited)
      const workers = app.sessionTasks.listWorkers({ sessionRef: ws.code });
      expect(workers).toHaveLength(2);
      expect(workers[0]!.sessionCode).toBe(ws.code);
      expect(workers[0]!.taskKey).toBe('T1');
      expect(workers[0]!.effectiveAgentLabel).toContain('native:openai@gpt-4o');
      expect(workers[1]!.taskKey).toBe('T2');
      expect(workers[1]!.effectiveAgentLabel).toContain('(inherited)');
    } finally {
      await app.close();
    }
  });
});

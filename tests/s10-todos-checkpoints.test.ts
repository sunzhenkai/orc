import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { formatTodoTreeLines } from '../src/app/todo-service.js';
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

describe('Slice 1: SQLite v2 migration, multi-level Todos, Checkpoints & Workers view', () => {
  it('migrates an existing v1 SQLite database to v2 without losing sessions/messages/tasks/runs', async () => {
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

    // Open with OrcApp -> triggers v2 migration
    const app = createOrcApp({ dbPath, bridge: new FakeBridge() });
    try {
      const oldSes = app.chat.getSession('ses_old');
      expect(oldSes.title).toBe('Old Chat');
      expect(app.chat.listMessages('ses_old')[0]?.content).toBe('hello v1');
      expect(app.store.listRuns({})[0]?.id).toBe('run_old');

      // Now creating an 'orchestrator' kind session succeeds
      const orchSes = app.store.createSession({
        domainId: 'dom_1',
        kind: 'orchestrator',
        title: 'Orchestrator',
        cwd: '/tmp',
      });
      expect(orchSes.kind).toBe('orchestrator');
    } finally {
      await app.close();
    }
  });

  it('supports multi-level Todo trees, cross-scope id isolation, cycle rejection, cascading delete & formatted rendering', async () => {
    const app = createOrcApp({ dbPath: ':memory:', bridge: new FakeBridge() });
    try {
      const t1 = app.planner.createTask({ title: 'Task A', problem: 'Build A' });
      const t2 = app.planner.createTask({ title: 'Task B', problem: 'Build B' });

      const snap1 = app.todos.setTree('task', t1.id, [
        {
          id: '1',
          title: 'Design API',
          status: 'completed',
          children: [
            {
              id: '1.1',
              title: 'Define schema',
              status: 'completed',
              children: [
                { id: '1.1.1', title: 'Write Zod validators', status: 'completed' },
              ],
            },
            { id: '1.2', title: 'Review endpoints', status: 'in_progress', ownerSubtaskKey: 'S1' },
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
        completed: 3,
        blocked: 0,
        cancelled: 0,
      });
      expect(snap1.roots).toHaveLength(2);
      expect(snap1.roots[0]!.children[0]!.children[0]!.depth).toBe(2);

      // Same short IDs ('1', '1.1') in another task scope must NOT collide
      const snap2 = app.todos.setTree('task', t2.id, [
        {
          id: '1',
          title: 'Other task step',
          children: [{ id: '1.1', title: 'Sub-step' }],
        },
      ]);
      expect(snap2.summary.total).toBe(2);

      // Upsert child under t2's '1' using short id
      const added = app.todos.upsertNode('task', t2.id, {
        parentId: '1',
        title: 'Second child',
        status: 'in_progress',
      });
      expect(added.parentId).toBe(snap2.roots[0]!.id);

      // Cycle detection: cannot reparent '1' under its own descendant '1.1.1'
      expect(() =>
        app.todos.upsertNode('task', t1.id, { id: '1', parentId: '1.1.1' }),
      ).toThrow(/cycle/i);

      // Render expanded vs collapsed ASCII tree
      const expandedLines = formatTodoTreeLines(snap1.roots);
      expect(expandedLines).toHaveLength(5);
      expect(expandedLines.join('\n')).toContain('└─ ✓ Write Zod validators');
      expect(expandedLines.join('\n')).toContain('▶ Review endpoints [S1]');

      const collapsedLines = formatTodoTreeLines(snap1.roots, {
        collapsedIds: new Set([snap1.roots[0]!.id]),
      });
      expect(collapsedLines).toHaveLength(2);
      expect(collapsedLines[0]).toContain('[+2]');

      // Cascading delete removes subtree
      expect(app.todos.removeNode('task', t1.id, '1')).toBe(true);
      expect(app.todos.getTree('task', t1.id).summary.total).toBe(1);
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

      const task = app.planner.createTask({ title: 'Refactor Auth', problem: 'Add JWT refresh' });

      // Before split, Workers board shows task-level orchestrator worker
      const preWorkers = app.orchestrator.listWorkers({ domainSlug: 'personal' });
      expect(preWorkers).toHaveLength(1);
      expect(preWorkers[0]!.role).toBe('orchestrator');
      expect(preWorkers[0]!.taskCode).toBe(task.code);

      // Add subtasks & assign distinct binding to S1
      app.orchestrator.addSubtask(task.code, {
        key: 'S1',
        title: 'Build token issuer',
        objective: 'Implement RS256 signing',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
      });
      app.orchestrator.addSubtask(task.code, {
        key: 'S2',
        title: 'Add middleware tests',
        objective: 'Cover expiry and revocation',
        dependsOn: ['S1'],
      });
      app.orchestrator.markSubtaskCompleted(task.code, 'S1', 'Token issuer implemented', ['src/auth.ts']);

      app.todos.setTree('task', task.id, [
        { title: 'Issue tokens', status: 'completed', ownerSubtaskKey: 'S1' },
        { title: 'Middleware tests', status: 'in_progress', ownerSubtaskKey: 'S2' },
      ]);

      const chk1 = app.checkpoints.saveCheckpoint(task.code, {
        stage: 'executing',
        confirmedIntent: 'Support JWT refresh rotation',
        criterion: 'All auth unit tests green',
        decisions: ['Use RS256 keys', 'Rotate refresh tokens on every use'],
        blockers: [],
        nextAction: 'Run S2 middleware tests',
        contextSummary: 'S1 completed cleanly with src/auth.ts.',
      });
      expect(chk1.version).toBe(1);

      const resume = app.checkpoints.buildResumeSnapshot(task.code);
      expect(resume.completedSubtasks.map((s) => s.key)).toEqual(['S1']);
      expect(resume.remainingSubtasks.map((s) => s.key)).toEqual(['S2']);
      expect(resume.resumePrompt).toContain('DO NOT re-run completed subtasks');
      expect(resume.resumePrompt).toContain('Token issuer implemented');
      expect(resume.resumePrompt).toContain('src/auth.ts');
      expect(resume.resumePrompt).toContain('Middleware tests [S2]');
      expect(resume.resumePrompt).toContain('Run S2 middleware tests');

      // Workers view lists S1 (explicit binding) and S2 (inherited)
      const workers = app.orchestrator.listWorkers({ taskRef: task.code });
      expect(workers).toHaveLength(2);
      expect(workers[0]!.id).toBe(`${task.code}/S1`);
      expect(workers[0]!.effectiveAgentLabel).toContain('native:openai@gpt-4o');
      expect(workers[1]!.id).toBe(`${task.code}/S2`);
      expect(workers[1]!.effectiveAgentLabel).toContain('(inherited)');
    } finally {
      await app.close();
    }
  });
});

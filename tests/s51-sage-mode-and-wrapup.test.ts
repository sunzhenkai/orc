import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_MIGRATION_VERSION } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { formatOutcomeLabel } from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function addTestProvider(app: ReturnType<typeof createOrcApp>): void {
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
 * Seeds a genuine SQLite v9 database (with v9 lease columns, pre-v10 sage/wrapups, pre-v12 3-layer)
 * to verify backup + lossless upgrade through v10..v12.
 */
function seedLegacyV9Database(
  dbPath: string,
  cwd: string,
): { readonly domainId: string; readonly chatSesId: string; readonly orchSesId: string; readonly taskId: string } {
  const db = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  const domainId = 'dom_v9';
  const chatSesId = 'ses_v9_chat';
  const orchSesId = 'ses_v9_orch';
  const wsSesId = 'ses_v9_task';
  const taskId = 'tsk_v9';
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
        owner_pid INTEGER, owner_token TEXT, heartbeat_at TEXT,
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
        error TEXT, duration_ms INTEGER, owner_pid INTEGER, owner_token TEXT, heartbeat_at TEXT,
        started_at TEXT NOT NULL, finished_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `);

    const insMig = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)');
    for (let v = 1; v <= 9; v += 1) {
      insMig.run(v, now);
    }

    db.prepare(
      `INSERT INTO domains (id, slug, name, description, default_cwd, is_active, created_at, updated_at)
       VALUES (?, 'personal', 'Personal', '', ?, 1, ?, ?)`,
    ).run(domainId, cwd, now, now);
    db.prepare(
      `INSERT INTO sessions (id, domain_id, kind, title, cwd, created_at, updated_at)
       VALUES (?, ?, 'chat', 'Legacy Chat', ?, ?, ?)`,
    ).run(chatSesId, domainId, cwd, now, now);
    db.prepare(
      `INSERT INTO sessions (id, domain_id, kind, title, cwd, created_at, updated_at)
       VALUES (?, ?, 'orchestrator', 'Legacy Orch', ?, ?, ?)`,
    ).run(orchSesId, domainId, cwd, now, now);
    db.prepare(
      `INSERT INTO sessions (id, domain_id, kind, task_id, title, cwd, created_at, updated_at)
       VALUES (?, ?, 'task_orchestrator', ?, 'Legacy Task', ?, ?, ?)`,
    ).run(wsSesId, domainId, taskId, cwd, now, now);
    db.prepare(
      `INSERT INTO tasks (id, domain_id, code, title, problem, status, tier, policy_json, cwd, orchestrator_session_id, created_at, updated_at)
       VALUES (?, ?, 'P-1', 'Legacy Task', 'Existing v9 task without workflow field', 'draft', 'medium', '{}', ?, ?, ?, ?)`,
    ).run(taskId, domainId, cwd, wsSesId, now, now);
  } finally {
    db.close();
  }
  return { domainId, chatSesId, orchSesId, taskId };
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 124, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  sendInput(data: string): void {
    this.onInput?.(data);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition in s51 test');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 51: Sage style, SQLite v9->v12 migration, context aggregation, review & wrap-up tools', () => {
  it('migrates legacy SQLite v9 database safely to v12 with backup, main/work sessions & session_wrapups cascade', async () => {
    const dir = await makeTempDir('orc-s51-v9-');
    const dbPath = path.join(dir, 'orc.db');
    const { domainId, chatSesId, orchSesId, taskId } = seedLegacyV9Database(dbPath, dir);

    // Open with v12 -> creates backup, preserves existing rows, migrates to 3-layer sessions & session_wrapups
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const backupStat = await fs.stat(`${dbPath}.bak-v9-to-v${LATEST_MIGRATION_VERSION}`);
      expect(backupStat.size).toBeGreaterThan(0);

      expect(app.store.getSession(chatSesId)?.kind).toBe('main');
      expect(app.store.getSession(orchSesId)?.kind).toBe('main');

      const reloadedLegacy = app.store.getWorkSessionById(taskId)!;
      expect(reloadedLegacy.code).toBe('P-1');
      expect(reloadedLegacy.title).toBe('Legacy Task');
      expect(reloadedLegacy.policy.style).toBe('orchestrator');

      const mainSes = app.chat.createMainSession({ domainSlug: 'personal', cwd: dir });
      expect(mainSes.kind).toBe('main');
      expect(app.chat.listMainSessions('personal').some((s) => s.id === mainSes.id)).toBe(true);

      const wrapup = app.store.upsertSessionWrapup({
        workSessionId: taskId,
        domainId,
        deliverySummary: 'Merged to main and verified.',
        knowledgeAdded: ['SQLite v12 migrates task_wrapups to session_wrapups'],
        followUps: [{ title: 'Add CLI wrapup listing', category: 'followup', priority: 'low' }],
      });
      expect(wrapup.sessionCode).toBe(reloadedLegacy.code);
      expect(wrapup.followUps).toHaveLength(1);

      // Deleting the work session leaves Main sessions intact and cascades session_wrapups
      app.store.deleteWorkSession(taskId);
      expect(app.store.getSession(mainSes.id)).toBeDefined();
      expect(app.store.getSessionWrapup(taskId)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('builds comprehensive Sage context brief (workspace anchors, Council readiness, review prefs & prior wrap-up memory) and separates Orchestrator prompt', async () => {
    const dir = await makeTempDir('orc-s51-ctx-');
    await fs.writeFile(path.join(dir, 'README.md'), '# Demo Repo\n', 'utf8');
    await fs.writeFile(path.join(dir, 'AGENTS.md'), '# Agent Rules\n', 'utf8');
    await fs.mkdir(path.join(dir, 'docs', 'adr'), { recursive: true });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      addTestProvider(app);
      app.review.updatePreferences({ defaultEngine: 'acp', saveByDefault: true });
      app.roles.setCouncilSeat(
        'architect',
        { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
        { focus: 'architecture' },
      );

      const domain = app.domains.resolve('personal');
      const priorWs = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Prior auth migration',
        goal: 'Migrate session tokens',
        cwd: dir,
        style: 'sage',
      });
      const orchWs = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Orchestrator task session',
        goal: 'Coordinate subtasks',
        cwd: dir,
        style: 'orchestrator',
      });
      app.store.upsertSessionWrapup({
        workSessionId: priorWs.id,
        domainId: domain.id,
        deliverySummary: 'Shipped token migration.',
        knowledgeAdded: ['Session TTL defaults to 7d in auth config'],
        knowledgeCorrected: ['Old doc claimed tokens lived in Redis; actual store is SQLite'],
        lessonsLearned: ['Always test upgrade from previous schema version'],
        followUps: [
          {
            id: 'F-1',
            title: 'Backfill audit log retention test',
            category: 'gap',
            priority: 'high',
            status: 'open',
          },
        ],
      });

      const sageBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: priorWs.transcriptSessionId,
        workSessionId: priorWs.id,
        sessionCode: priorWs.code,
        cwd: dir,
        permissionMode: 'ask',
      });
      const orchBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: orchWs.transcriptSessionId,
        workSessionId: orchWs.id,
        sessionCode: orchWs.code,
        cwd: dir,
        permissionMode: 'ask',
      });

      // Sage-style WorkSession prompt aggregates all context & guidelines
      expect(sageBundle.systemPrompt).toContain('Sage Style Guidelines');
      expect(sageBundle.systemPrompt).toContain('`README.md`');
      expect(sageBundle.systemPrompt).toContain('`AGENTS.md`');
      expect(sageBundle.systemPrompt).toContain('`docs/adr/`');
      expect(sageBundle.systemPrompt).toContain('architect');
      expect(sageBundle.systemPrompt).toContain('engine=`acp`, save=on');
      expect(sageBundle.systemPrompt).toContain('Old doc claimed tokens lived in Redis');
      expect(sageBundle.systemPrompt).toContain('Session TTL defaults to 7d');
      expect(sageBundle.systemPrompt).toContain('Backfill audit log retention test');

      // Orchestrator-style WorkSession prompt does not inject Sage Context Snapshot
      expect(orchBundle.systemPrompt).toContain('WorkSession');
      expect(orchBundle.systemPrompt).not.toContain('Sage Context Snapshot');

      // Shared tools exposed in both sage and orchestrator WorkSessions
      for (const toolName of [
        'orch_get_review_prefs',
        'orch_run_review',
        'session_record_wrapup',
        'session_list_wrapups',
        'orc_update_config',
        'task_set_tree',
      ]) {
        expect(sageBundle.tools.some((t) => t.name === toolName)).toBe(true);
        expect(orchBundle.tools.some((t) => t.name === toolName)).toBe(true);
      }

      // orc_update_config schema description matches supported preference keys (no deprecated workMode)
      const updateCfgTool = sageBundle.tools.find((t) => t.name === 'orc_update_config')!;
      const prefProps = (
        updateCfgTool.parameters['properties'] as Record<string, { description?: string }>
      )['preferences'];
      const prefDesc = prefProps?.description ?? '';
      expect(prefDesc).toContain('defaultSessionStyle');
      expect(prefDesc).toContain('mainReasoningEffort');
      expect(prefDesc).toContain('showSessionSidebar');
      expect(prefDesc).not.toContain('workMode');
      expect(prefDesc).not.toContain('autoTrackOrchestratorTasks');
      expect(prefDesc).not.toContain('showTaskSidebar');

      // orc_update_config accepts defaultSessionStyle='sage'
      const cfgRes = await updateCfgTool.execute(
        { preferences: { defaultSessionStyle: 'sage' } },
        { runId: 'r_cfg', sessionId: priorWs.transcriptSessionId, signal: new AbortController().signal },
      );
      expect(cfgRes.isError).toBe(false);
      expect(app.getUiPreferences().defaultSessionStyle).toBe('sage');
    } finally {
      await app.close();
    }
  });

  it('exposes orch_get_review_prefs and orch_run_review honoring user preferences and handling clean/ambiguous scopes safely', async () => {
    const repoDir = await makeTempDir('orc-s51-rev-');
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
    git(repoDir, ['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const answer = 41;\n', 'utf8');
    git(repoDir, ['add', 'app.ts']);
    git(repoDir, ['commit', '-m', 'init']);

    const bridge = new FakeBridge(async () => ({
      text: JSON.stringify({
        findings: [
          {
            path: 'app.ts',
            start_line: 1,
            end_line: 1,
            priority: 'P1',
            category: 'correctness',
            title: 'Check edge value',
            content: 'Answer changed from 41 to 42; verify callers.',
            evidence: { level: 'traced', detail: 'Observed in diff line 1.' },
          },
        ],
        summary: '1 P1 finding spotted.',
      }),
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: repoDir, bridge });
    try {
      addTestProvider(app);
      app.review.updatePreferences({ defaultEngine: 'builtin', saveByDefault: false });
      const domain = app.domains.resolve('personal');
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Review session',
        goal: 'Run code review',
        cwd: repoDir,
        style: 'sage',
      });
      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: repoDir,
        permissionMode: 'readonly',
      });

      const prefsTool = bundle.tools.find((t) => t.name === 'orch_get_review_prefs')!;
      const runTool = bundle.tools.find((t) => t.name === 'orch_run_review')!;
      const execCtx = {
        runId: 'r_rev',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // Clean repo -> nothing_to_review (structured, non-throwing)
      const emptyRes = await runTool.execute({}, execCtx);
      expect(emptyRes.isError).toBe(false);
      const emptyParsed = JSON.parse(emptyRes.content);
      expect(emptyParsed.ok).toBe(false);
      expect(emptyParsed.reason).toBe('nothing_to_review');

      // Dirty change -> inspect + run builtin review cleanly
      await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const answer = 42;\n', 'utf8');
      const prefsRes = await prefsTool.execute({}, execCtx);
      const prefsParsed = JSON.parse(prefsRes.content);
      expect(prefsParsed.ok).toBe(true);
      expect(prefsParsed.preferences.defaultEngine).toBe('builtin');
      expect(prefsParsed.git.dirtyCount).toBe(1);
      expect(prefsParsed.git.recommendation).toBe('uncommitted');

      const reviewRes = await runTool.execute({ contextNote: 'Verify answer bump' }, execCtx);
      expect(reviewRes.isError).toBe(false);
      const reviewParsed = JSON.parse(reviewRes.content);
      expect(reviewParsed.ok).toBe(true);
      expect(reviewParsed.engine).toBe('builtin');
      expect(reviewParsed.counts.P1).toBe(1);
      expect(reviewParsed.findings).toHaveLength(1);
      expect(reviewParsed.findings[0].path).toBe('app.ts');

      // Ambiguous scope (feature branch ahead of main + dirty working tree) -> structured scope_ambiguous
      git(repoDir, ['checkout', '-b', 'feat/ambiguous']);
      git(repoDir, ['add', 'app.ts']);
      git(repoDir, ['commit', '-m', 'bump answer']);
      await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const answer = 43;\n', 'utf8');

      const ambigRes = await runTool.execute({}, execCtx);
      expect(ambigRes.isError).toBe(false);
      const ambigParsed = JSON.parse(ambigRes.content);
      expect(ambigParsed.ok).toBe(false);
      expect(ambigParsed.reason).toBe('scope_ambiguous');
      expect(ambigParsed.dirtyCount).toBe(1);
      expect(ambigParsed.aheadOfDefault).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('persists idempotent wrap-ups, clamps malformed entries, resolves prior domain follow-ups, and lists open follow-ups accurately', async () => {
    const dir = await makeTempDir('orc-s51-wrapup-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const domain = app.domains.resolve('personal');
      const ws1 = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Session 1',
        goal: 'First session',
        cwd: dir,
        style: 'sage',
      });
      const ws2 = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Session 2',
        goal: 'Second session closing prior gap',
        cwd: dir,
        style: 'sage',
      });

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws1.transcriptSessionId,
        workSessionId: ws1.id,
        sessionCode: ws1.code,
        cwd: dir,
        permissionMode: 'ask',
      });
      const recordTool = bundle.tools.find((t) => t.name === 'session_record_wrapup')!;
      const listTool = bundle.tools.find((t) => t.name === 'session_list_wrapups')!;
      const execCtx = {
        runId: 'r_w',
        sessionId: ws1.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // Upsert twice on ws1 -> idempotent single row, invalid category/status normalized safely
      await recordTool.execute(
        {
          deliverySummary: 'Initial summary',
          knowledgeAdded: ['Fact A', 'Fact A', '  '],
          followUps: [
            { id: 'F-1', title: 'Missing edge test', category: 'bogus_cat', status: 'bogus_status' },
          ],
        },
        execCtx,
      );
      const secondRes = await recordTool.execute(
        {
          deliverySummary: 'Final merged & pushed',
          knowledgeCorrected: ['Old cache assumption was false'],
          lessonsLearned: ['Verify migration backup filename'],
          followUps: [
            { id: 'F-1', title: 'Missing edge test', category: 'gap', priority: 'high', status: 'open' },
          ],
          externalSyncNotes: ['Updated README.md'],
        },
        execCtx,
      );
      expect(secondRes.isError).toBe(false);
      const secondParsed = JSON.parse(secondRes.content);
      expect(secondParsed.deliverySummary).toBe('Final merged & pushed');
      expect(secondParsed.knowledgeAdded).toEqual(['Fact A']); // preserved from prior upsert
      expect(secondParsed.followUps[0].id).toBe('F-1');

      // List open follow-ups sees ws1
      const openBefore = JSON.parse(
        (await listTool.execute({ onlyOpenFollowUps: true }, execCtx)).content,
      ) as Array<{ workSessionId: string; followUps: Array<{ id: string; status: string }> }>;
      expect(openBefore).toHaveLength(1);
      expect(openBefore[0]!.workSessionId).toBe(ws1.id);

      // Session 2 resolves Session 1's F-1 via session_record_wrapup
      await recordTool.execute(
        {
          sessionRef: ws2.code,
          deliverySummary: 'Closed missing edge test',
          resolveFromSessionRef: ws1.code,
          resolveFollowUpIds: ['F-1'],
        },
        execCtx,
      );
      const ws1Wrapup = app.store.getSessionWrapup(ws1.id)!;
      expect(ws1Wrapup.followUps[0]?.status).toBe('resolved');
      expect(ws1Wrapup.followUps[0]?.linkedSessionCode).toBe(ws2.code);

      const openAfter = JSON.parse(
        (await listTool.execute({ onlyOpenFollowUps: true }, execCtx)).content,
      ) as Array<unknown>;
      expect(openAfter).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('drives TUI Sage style end-to-end: $main style 智者, Sage WorkSession dispatch, $session show wrapup, Ctrl+X return to Main & restart persistence', async () => {
    const dir = await makeTempDir('orc-s51-tui-');
    const dbPath = path.join(dir, 'orc.db');
    let capturedSystemPrompt = '';

    const bridge = new FakeBridge(async (req) => {
      capturedSystemPrompt = req.systemPrompt ?? '';
      return {
        text: [
          '已只读摸底代码与文档。',
          '- [1] (推荐) 按最小方案实施',
          '- [2] 先补充更多边界条件',
        ].join('\n'),
      };
    });

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      addTestProvider(app1);
      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app1, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // Switch default session style via Chinese alias `$main style 智者`
      await ctrl.handleSubmit('$main style 智者');
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      expect(app1.getUiPreferences().defaultSessionStyle).toBe('sage');
      const deckRender = stripAnsi(ctrl.tui.render(140).join('\n'));
      expect(deckRender).toContain('MAIN');
      expect(deckRender).toContain('SAGE');

      // Dispatch an explicit Sage WorkSession -> style='sage', awaits disposition after turn
      await ctrl.handleSubmit('$ship 重构支付重试模块 :: 重构支付重试模块并补齐单测');
      const sessions = app1.workSessions.listWorkSessions('personal');
      expect(sessions).toHaveLength(1);
      const sageWs = sessions[0]!;
      expect(sageWs.policy.style).toBe('sage');

      await app1.workSessionRunner.waitForSessions([sageWs.id]);
      const afterTurn = app1.store.getWorkSessionById(sageWs.id)!;
      expect(afterTurn.status).toBe('waiting');
      expect(capturedSystemPrompt).toContain('Sage Style Guidelines');
      expect(capturedSystemPrompt).toContain('Sage Context Snapshot');
      expect(formatOutcomeLabel('awaiting_action', afterTurn.status, afterTurn.policy)).toMatch(
        /Awaiting|本轮结束·待处置/u,
      );

      // Persist wrap-up and verify `$session show` renders it
      app1.store.upsertSessionWrapup({
        workSessionId: sageWs.id,
        domainId: sageWs.domainId,
        deliverySummary: 'Pending final push',
        knowledgeAdded: ['Retry uses exponential backoff'],
        followUps: [{ title: 'Add jitter metric', category: 'gap', status: 'open' }],
      });
      await ctrl.handleSubmit(`$session show ${sageWs.code}`);
      const showRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(showRender).toContain('Style: sage');
      expect(showRender).toContain('Wrap-up: +1 knowledge');
      expect(showRender).toContain('Add jitter metric');

      // Enter the Sage WorkSession and return via Ctrl+X -> returns to Main while keeping defaultSessionStyle='sage'
      await ctrl.handleSubmit(`$session use ${sageWs.code}`);
      expect(ctrl.getActiveWorkSession()?.id).toBe(sageWs.id);
      term.sendInput('\x18'); // Ctrl+X
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      ctrl.stop();
    } finally {
      await app1.close();
    }

    // Restarting orc remembers defaultSessionStyle='sage'
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const term2 = new MemoryTerminal(124, 36);
      const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
      expect(ctrl2.getDefaultSessionStyle()).toBe('sage');
      ctrl2.stop();
    } finally {
      await app2.close();
    }
  });

  it('supports MessageFeedComponent compact tool hiding, council seat preservation, and TUI $expand toggle across Main and WorkSessions', async () => {
    // 1. Direct MessageFeedComponent behavior
    const feed = new MessageFeedComponent();
    const ast = feed.startAssistantMessage('acp:antigravity@gemini-4-neon');
    ast.thinking = 'Layout constraints force horizontal scrolling when expanding the sidebar';
    ast.tools.push(
      {
        id: 'tc_1',
        name: 'run_command',
        title: 'ls -la ~/projects/private/',
        status: 'ok',
        durationMs: 12,
        startedAt: Date.now() - 20,
      },
      {
        id: 'tc_2',
        name: 'read_file',
        title: 'File repos/private/demo-app/AGENTS.md',
        status: 'error',
        output: 'ENOENT: file not found',
        durationMs: 5,
        startedAt: Date.now() - 10,
      },
      {
        id: 'seat:architect',
        name: 'seat[architect]',
        title: 'native:openai@gpt-4o (architecture)',
        status: 'ok',
        durationMs: 420,
        startedAt: Date.now() - 420,
      },
    );
    ast.transitionNotes = [
      { afterToolCount: 1, message: '工具被门禁拦截（write_file），已自动只读续跑' },
    ];
    ast.text = '已完成分析，请确认方案。';
    ast.status = 'done';

    // Default feed: shows tool logs
    const defaultOut = stripAnsi(feed.render(120).join('\n'));
    expect(defaultOut).toContain('run_command');
    expect(defaultOut).toContain('read_file');
    expect(defaultOut).toContain('ENOENT: file not found');

    // Compact mode (hideToolLogs=true, expandDetails=false): hides normal tool logs, keeps thinking/notes/seats/text
    feed.setHideToolLogs(true);
    const mainCompactOut = stripAnsi(feed.render(120).join('\n'));
    expect(mainCompactOut).not.toContain('run_command');
    expect(mainCompactOut).not.toContain('read_file');
    expect(mainCompactOut).not.toContain('ENOENT: file not found');
    expect(mainCompactOut).toContain('Thinking');
    expect(mainCompactOut).toContain('↻ 工具被门禁拦截（write_file），已自动只读续跑');
    expect(mainCompactOut).toContain('seat[architect]');
    expect(mainCompactOut).toContain('已完成分析，请确认方案。');

    // Ctrl+O expanded mode (expandDetails=true): reveals hidden tool logs & outputs
    feed.setExpandDetails(true);
    const mainExpandedOut = stripAnsi(feed.render(120).join('\n'));
    expect(mainExpandedOut).toContain('run_command');
    expect(mainExpandedOut).toContain('read_file');
    expect(mainExpandedOut).toContain('ENOENT: file not found');

    // 2. OrcTuiController integration across Main, $expand toggle, and Sage/Orchestrator WorkSessions
    const dir = await makeTempDir('orc-s51-hide-tools-');
    const bridge = new FakeBridge(async (req) => {
      req.onEvent?.({ type: 'thought.delta', text: 'Inspecting layout constraints' });
      req.onEvent?.({
        type: 'tool.started',
        toolCallId: 'call_ls',
        toolName: 'run_command',
        title: 'ls -la src/',
        input: { command: 'ls -la src/' },
      });
      req.onEvent?.({
        type: 'tool.completed',
        toolCallId: 'call_ls',
        toolName: 'run_command',
        content: 'index.ts',
        isError: false,
      });
      return { text: '已定位布局问题。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      addTestProvider(app);
      const term = new MemoryTerminal(124, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // Main session ($orc) hides raw tool logs by default (human-readable summary only)
      await ctrl.handleSubmit('$main style sage');
      expect(ctrl.feed.getHideToolLogs()).toBe(true);
      await ctrl.handleSubmit('$orc 解释一下当前目录里有什么文件？');
      await waitFor(() => !ctrl!.isMainRunning());
      const mainFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(mainFeed).toContain('已定位布局问题。');
      expect(mainFeed).toContain('Thinking');
      expect(mainFeed).toContain('已完成 1 步操作');
      expect(mainFeed).not.toContain('run_command');
      expect(mainFeed).not.toContain('ls -la src/');

      // $expand toggles expandDetails cleanly on and off
      expect(app.getUiPreferences().expandDetails).toBe(false);
      await ctrl.handleSubmit('$expand');
      expect(app.getUiPreferences().expandDetails).toBe(true);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('run_command');
      await ctrl.handleSubmit('$expand');
      expect(app.getUiPreferences().expandDetails).toBe(false);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).not.toContain('run_command');

      // Dispatch an explicit Sage WorkSession (default style is sage), enter it -> hides raw tool logs by default (expandable via $expand / Ctrl+O)
      await ctrl.handleSubmit('$ship 排查笔记宽度问题 :: 排查笔记宽度问题');
      const sageWs = app.workSessions.listWorkSessions('personal')[0]!;
      await app.workSessionRunner.waitForSessions([sageWs.id]);

      await ctrl.handleSubmit(`$session use ${sageWs.code}`);
      expect(ctrl.feed.getHideToolLogs()).toBe(true);
      await ctrl.handleSubmit('继续分析宽度溢出原因');
      await app.workSessionRunner.waitForSessions([sageWs.id]);
      const sageWsFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(sageWsFeed).toContain('已定位布局问题。');
      expect(sageWsFeed).toContain('已完成 1 步操作 · Ctrl+O 展开明细');
      expect(sageWsFeed).not.toContain('run_command');
      expect(sageWsFeed).not.toContain('ls -la src/');

      await ctrl.handleSubmit('$expand');
      const sageWsExpanded = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(sageWsExpanded).toContain('run_command');
      expect(sageWsExpanded).toContain('ls -la src/');
      await ctrl.handleSubmit('$expand');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).not.toContain('run_command');

      // Returning to Main via Ctrl+X keeps Main-session tool hiding without printing a nav notice
      term.sendInput('\x18');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.feed.getHideToolLogs()).toBe(true);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).not.toContain('Returned to Main session');

      // Under orchestrator default style, WorkSession still hides raw tool logs by default while $attach keeps raw tool cards visible
      await ctrl.handleSubmit('$main style orchestrator');
      expect(ctrl.feed.getHideToolLogs()).toBe(true);
      const orchWs = app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Orchestrator WorkSession',
        goal: 'Inspect session tool rendering',
        cwd: dir,
        style: 'orchestrator',
      });
      await ctrl.handleSubmit(`$session use ${orchWs.code}`);
      expect(ctrl.feed.getHideToolLogs()).toBe(true);
      const orchWsAst = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
      orchWsAst.tools.push({
        id: 'tc_orch_ws',
        name: 'run_command',
        title: 'git diff',
        status: 'ok',
        startedAt: Date.now(),
      });
      orchWsAst.status = 'done';
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('已完成 1 步操作');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).not.toContain('run_command');

      // Direct $attach onto a task worker shows raw tool cards by default
      app.sessionTasks.upsertTask('work_session', orchWs.id, {
        key: 'T1',
        title: 'Inspect diff',
        objective: 'Run git diff',
      });
      await ctrl.handleSubmit('$attach T1');
      expect(ctrl.feed.getHideToolLogs()).toBe(false);
      const attachedAst = ctrl.feed.startAssistantMessage('native:openai@gpt-4o');
      attachedAst.tools.push({
        id: 'tc_attach_ws',
        name: 'run_command',
        title: 'git diff',
        status: 'ok',
        startedAt: Date.now(),
      });
      attachedAst.status = 'done';
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('run_command');
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  BoardOverlayComponent,
  buildFlattenedArchiveRows,
} from '../src/cli/tui/components/board-overlay.js';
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
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitTick(ms = 25): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 132, rows = 36) {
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

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

function seedSyntheticV7Database(dbPath: string, cwd: string): { code: string; taskId: string } {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES
      (1,'2026-01-01'),(2,'2026-01-01'),(3,'2026-01-01'),(4,'2026-01-01'),
      (5,'2026-01-01'),(6,'2026-01-01'),(7,'2026-01-01');

    CREATE TABLE domains (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', default_cwd TEXT, system_prompt TEXT,
      default_binding_json TEXT, allowed_providers_json TEXT, env_passthrough_json TEXT,
      is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO domains VALUES ('dom_p','personal','Personal','',NULL,NULL,NULL,NULL,NULL,1,'2026-01-01','2026-01-01');

    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
      api_key_env TEXT, secret_ref TEXT, default_model TEXT NOT NULL, models_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'orchestrator', 'task_orchestrator', 'subtask')),
      task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT, acp_session_id TEXT,
      cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO sessions VALUES ('ses_v7_1','dom_p','task_orchestrator','tsk_v7_1',NULL,'[P-1] Legacy Pre-v8 Task',NULL,NULL,'${cwd}','2026-01-01','2026-01-01');

    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, thinking TEXT, tool_calls_json TEXT, usage_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, problem TEXT NOT NULL, status TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'simple', policy_json TEXT NOT NULL, auto_created INTEGER NOT NULL DEFAULT 0,
      route_reason TEXT, verification_summary TEXT, cwd TEXT NOT NULL, origin_session_id TEXT,
      orchestrator_session_id TEXT NOT NULL, active_plan_version INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, permission_mode TEXT
    );
    INSERT INTO tasks VALUES (
      'tsk_v7_1','dom_p','P-1','Legacy Pre-v8 Task','Must survive migration cleanly','draft','simple',
      '{"planMode":"none","executionMode":"direct","verificationMode":"quick"}',0,
      NULL,NULL,'${cwd}',NULL,'ses_v7_1',NULL,'2026-01-01','2026-01-01',NULL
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
      session_id TEXT NOT NULL, summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]', error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, role_id TEXT, UNIQUE(task_id, key)
    );
    CREATE TABLE task_todos (
      id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
      parent_id TEXT REFERENCES task_todos(id) ON DELETE CASCADE, position INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL, status TEXT NOT NULL, note TEXT, owner_subtask_key TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE task_checkpoints (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, stage TEXT NOT NULL, confirmed_intent TEXT, criterion TEXT,
      decisions_json TEXT NOT NULL DEFAULT '[]', blockers_json TEXT NOT NULL DEFAULT '[]',
      next_action TEXT NOT NULL DEFAULT '', context_summary TEXT NOT NULL DEFAULT '',
      active_subtask_keys_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, UNIQUE(task_id, version)
    );
    CREATE TABLE task_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_status TEXT NOT NULL, to_status TEXT NOT NULL, from_tier TEXT NOT NULL, to_tier TEXT NOT NULL,
      reason TEXT, actor TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL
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
    CREATE TABLE role_delegations (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      parent_session_id TEXT, task_id TEXT, role_id TEXT NOT NULL, mode TEXT NOT NULL,
      prompt TEXT NOT NULL, binding_label TEXT NOT NULL, status TEXT NOT NULL,
      result_summary TEXT, result_content TEXT, council_payload_json TEXT, error TEXT,
      duration_ms INTEGER, started_at TEXT NOT NULL, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE task_handoffs (
      id TEXT PRIMARY KEY,
      domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      origin_session_id TEXT,
      task_status TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('awaiting_action', 'completed', 'failed', 'blocked')),
      headline TEXT NOT NULL,
      summary_markdown TEXT NOT NULL,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      follow_up_hint TEXT,
      quick_actions_json TEXT NOT NULL DEFAULT '[]',
      summary_source TEXT NOT NULL CHECK (summary_source IN ('llm', 'heuristic')),
      delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'digested', 'dismissed', 'superseded')),
      digested_session_id TEXT,
      digested_message_id TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.close();
  return { code: 'P-1', taskId: 'tsk_v7_1' };
}

describe('Slice 32: WorkSession Archiving, Anti-Misdelete Gate, Archive Page (Sort/Fold/Title/Resume) & Inbox $session Commands', () => {
  it('migrates SQLite v7 -> v12 cleanly, enforces archived-only deletion at service seam, and archives live running background sessions without ghost failures', async () => {
    const dir = await makeTempDir('orc-s32-v8-guard-');
    const dbPath = path.join(dir, 'orc.db');

    // Seed a legacy v7 database (tasks without archived_at)
    const legacy = seedSyntheticV7Database(dbPath, dir);

    // Re-open -> auto-migrates through v8..v12 cleanly and idempotently
    const gate = new Deferred<string>();
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('LONG_RUNNING_ARCHIVE')) {
        const out = await gate.promise;
        return { text: out };
      }
      return { text: 'done' };
    });
    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvider(app);
      const maxVer = new DatabaseSync(dbPath)
        .prepare('SELECT MAX(version) AS v FROM schema_migrations')
        .get() as { v: number };
      expect(maxVer.v).toBeGreaterThanOrEqual(12);

      const reloaded = app.workSessions.getWorkSession(legacy.code);
      expect(reloaded.archivedAt).toBeUndefined();
      expect(app.workSessions.listWorkSessions('personal').map((s) => s.code)).toContain(legacy.code);

      // Service seam hard gate: deleting unarchived session throws and preserves the row
      expect(() => app.workSessions.deleteWorkSession(reloaded.id)).toThrow(/Archive it first/u);
      expect(() => app.workSessionRunner.abortSession(reloaded.id)).toThrow(/Archive it first/u);
      expect(app.store.getWorkSessionById(reloaded.id)).toBeDefined();

      // Archive is idempotent, hides session from default listWorkSessions, keeps exact ref lookup
      const archived1 = app.workSessionRunner.archiveSession(reloaded.id, { reason: 'wrap up' });
      expect(archived1.archivedAt).toBeDefined();
      const archived2 = app.workSessionRunner.archiveSession(reloaded.id);
      expect(archived2.archivedAt).toBe(archived1.archivedAt);
      expect(app.workSessions.listWorkSessions('personal').map((s) => s.code)).not.toContain(reloaded.code);
      expect(app.workSessions.listArchivedWorkSessions('personal').map((s) => s.code)).toContain(reloaded.code);
      expect(app.workSessions.getWorkSession(reloaded.code).archivedAt).toBeDefined();

      // Review Focus #1: archiving a live running background session pauses cleanly, saves checkpoint,
      // produces zero ghost failure handoffs, and keeps unarchived abortSession from stopping active runs!
      const bgHandle = app.workSessionRunner.dispatchTurn({
        title: 'Live Running Archive Target',
        goal: 'LONG_RUNNING_ARCHIVE',
        input: 'LONG_RUNNING_ARCHIVE',
        style: 'sage',
      });
      await waitFor(() => app.workSessionRunner.isRunning(bgHandle.session.id));

      // Calling abortSession on a running unarchived session MUST reject WITHOUT aborting the run!
      expect(() => app.workSessionRunner.abortSession(bgHandle.session.id)).toThrow(/Archive it first/u);
      expect(app.workSessionRunner.isRunning(bgHandle.session.id)).toBe(true);

      const events: string[] = [];
      const unsub = app.workSessionRunner.subscribe((ev) => {
        events.push(ev.kind === 'finished' ? `finished:${ev.event.outcome}` : ev.kind);
      });
      const liveArch = app.workSessionRunner.archiveSession(bgHandle.session.id, { reason: 'pause for later' });
      gate.resolve('late output after archive');
      await bgHandle.promise.catch(() => {});
      await waitTick(30);
      unsub();

      expect(liveArch.archivedAt).toBeDefined();
      expect(app.workSessionRunner.isRunning(bgHandle.session.id)).toBe(false);
      const afterLive = app.workSessions.getWorkSession(bgHandle.session.id);
      expect(afterLive.archivedAt).toBeDefined();
      expect(afterLive.status).toBe('paused');
      expect(app.checkpoints.getLatest(bgHandle.session.id)?.stage).toBe('paused');
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      expect(events).not.toContain('finished:failed');
      expect(events).not.toContain('finished:completed');
      expect(bridge.closedSessions).toContain(bgHandle.session.transcriptSessionId);
    } finally {
      await app.close();
    }
  });

  it('resumes archived work sessions across done/cancelled/failed/paused states via TUI, Archive page, CLI & MCP', async () => {
    const dir = await makeTempDir('orc-s32-archived-resume-');
    const dbPath = path.join(dir, 'orc.db');
    const calls: string[] = [];

    const makeBridge = () =>
      new FakeBridge(async (req) => {
        calls.push(req.input);
        if (req.input.includes('CALL_MCP_RESUME')) {
          const resumeTool = (req.extraTools ?? []).find((tool) => tool.name === 'session_resume');
          expect(resumeTool).toBeDefined();
          const res = await resumeTool!.execute(
            { sessionRef: '已取消的归档任务' },
            { runId: 'r_mcp_resume', sessionId: req.sessionId, signal: new AbortController().signal },
          );
          expect(res.isError).toBe(false);
          const payload = JSON.parse(res.content) as { resumed: boolean; code: string };
          expect(payload.resumed).toBe(true);
          return { text: `Resumed ${payload.code}` };
        }
        return { text: 'Resumed archived session cleanly' };
      });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
    try {
      seedProvider(app);

      // Prepare 4 archived sessions covering done / cancelled / failed / paused states
      const sDone = app.workSessions.createWorkSession({
        title: '已完成的归档任务',
        goal: 'Done work',
        style: 'sage',
      });
      app.workSessions.completeWorkSession(sDone.id, { verificationSummary: 'ok' });
      app.workSessionRunner.archiveSession(sDone.id);

      const sCancelled = app.workSessions.createWorkSession({
        title: '已取消的归档任务',
        goal: 'Cancelled work',
        style: 'sage',
      });
      app.workSessionRunner.cancelSession(sCancelled.id, 'deferred');
      app.workSessionRunner.archiveSession(sCancelled.id);

      const sFailed = app.workSessions.createWorkSession({
        title: '失败的归档任务',
        goal: 'Failed work',
        style: 'sage',
      });
      app.workSessions.transitionWorkSession(sFailed.id, 'failed', { reason: 'timeout' });
      app.workSessionRunner.archiveSession(sFailed.id);

      const sPaused = app.workSessions.createWorkSession({
        title: '暂停的归档任务',
        goal: 'Paused work',
        style: 'sage',
      });
      app.sessionTasks.pauseSession(sPaused.id, 'wait review');
      app.workSessionRunner.archiveSession(sPaused.id);

      expect(app.workSessions.listWorkSessions('default')).toHaveLength(0);
      expect(app.workSessions.listArchivedWorkSessions('default')).toHaveLength(4);

      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // 1. TUI `$session resume <fuzzy archived title>` on done archived session -> unarchives & runs!
      await ctrl.handleSubmit('$session resume 已完成的归档');
      await app.workSessionRunner.waitForSessions([sDone.id]);
      const resumedDone = app.workSessions.getWorkSession(sDone.id);
      expect(resumedDone.archivedAt).toBeUndefined();
      expect(resumedDone.status).toBe('waiting');
      expect(app.workSessions.listWorkSessions('default').map((s) => s.code)).toContain(sDone.code);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain(`Resumed ${sDone.code}`);

      // 2. Archive Page (`$board archive`) pressing `r` on an archived session -> unarchives & resumes!
      await ctrl.handleSubmit('$board archive');
      expect(capturedBoard?.getActiveTab()).toBe('archive');
      capturedBoard!.handleInput('j'); // move from group header onto first archived session (sPaused)
      const pickedRow = capturedBoard!.getArchivedRows()[1]!;
      expect(pickedRow.kind).toBe('session');
      const boardResumedCode = pickedRow.kind === 'session' ? pickedRow.row.session.code : '';
      capturedBoard!.handleInput('r');
      await app.workSessionRunner.waitForSessions([boardResumedCode]);
      expect(app.workSessions.getWorkSession(boardResumedCode).archivedAt).toBeUndefined();
      expect(app.workSessions.getWorkSession(boardResumedCode).status).toBe('waiting');

      // 3. MCP `session_resume` on cancelled archived session -> unarchives cleanly
      const mainSes = app.chat.getOrCreateMainSession(app.domains.resolve('default'), dir);
      await app.chat.sendMessage({
        sessionId: mainSes.id,
        agentMode: 'main',
        input: 'CALL_MCP_RESUME',
      });
      await app.workSessionRunner.waitForSessions([sCancelled.id]);
      expect(app.workSessions.getWorkSession(sCancelled.id).archivedAt).toBeUndefined();

      ctrl.stop();
    } finally {
      await app.close();
    }

    // 4. CLI `orc session resume <fuzzy archived>` on failed archived session -> unarchives & executes
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() }));
      cli.exitOverride();
      await cli.parseAsync(['node', 'orc', 'session', 'resume', '失败的归档', '--json']);
      const parsed = JSON.parse(stdoutChunks.join('')) as {
        session: { code: string; status: string; archivedAt?: string };
      };
      expect(parsed.session.archivedAt).toBeUndefined();
      expect(parsed.session.status).toBe('waiting');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('renders 3.Archive page with time sorting (desc/asc), date-group folding, session ID + title across narrow/wide screens, unarchive & empty-group-safe deletion', async () => {
    const dir = await makeTempDir('orc-s32-archive-page-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const sOld = app.workSessions.createWorkSession({
        title: '旧任务：梳理监控告警阈值',
        goal: 'old',
        style: 'sage',
      });
      const sMid = app.workSessions.createWorkSession({
        title: '中任务：迁移 Redis 连接池',
        goal: 'mid',
        style: 'orchestrator',
      });
      const sNew1 = app.workSessions.createWorkSession({
        title: '新任务一：优化归档页折叠',
        goal: 'new1',
        style: 'orchestrator',
      });
      const sNew2 = app.workSessions.createWorkSession({
        title: '新任务二：处置页接入命令',
        goal: 'new2',
        style: 'sage',
      });

      // Set explicit archivedAt timestamps across 3 calendar days
      app.store.updateWorkSession(sOld.id, { archivedAt: '2026-12-23T09:15:00.000Z' });
      app.store.updateWorkSession(sMid.id, { archivedAt: '2026-12-24T11:30:00.000Z' });
      app.store.updateWorkSession(sNew1.id, { archivedAt: '2026-12-25T00:20:00.000Z' });
      app.store.updateWorkSession(sNew2.id, { archivedAt: '2026-12-25T01:10:00.000Z' });

      // Pure helper check: desc vs asc order
      const rowsDesc = buildFlattenedArchiveRows(
        app.workSessions.listArchivedWorkSessions('default').map((session) => ({
          session,
          completedTasks: 0,
          totalTasks: 0,
          isActive: false,
        })),
        'desc',
        new Set(),
      );
      const sessionCodesDesc = rowsDesc
        .filter((r) => r.kind === 'session')
        .map((r) => r.row.session.code);
      expect(sessionCodesDesc).toEqual([sNew2.code, sNew1.code, sMid.code, sOld.code]);

      const rowsAsc = buildFlattenedArchiveRows(
        app.workSessions.listArchivedWorkSessions('default').map((session) => ({
          session,
          completedTasks: 0,
          totalTasks: 0,
          isActive: false,
        })),
        'asc',
        new Set(),
      );
      const sessionCodesAsc = rowsAsc
        .filter((r) => r.kind === 'session')
        .map((r) => r.row.session.code);
      expect(sessionCodesAsc).toEqual([sOld.code, sMid.code, sNew1.code, sNew2.code]);

      // Live TUI Mission Board `3.Archive` interaction
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let board: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) board = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      await ctrl.handleSubmit('$session archives');
      expect(board?.getActiveTab()).toBe('archive');

      // Review Focus #4: Both session ID and title visible & width-safe across 72 & 130 cols
      for (const width of [72, 110, 130]) {
        board!.setMaxHeightProvider(() => 22);
        const lines = board!.render(width);
        expect(lines.length).toBeLessThanOrEqual(22);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
        const plain = stripAnsi(lines.join('\n'));
        expect(plain).toContain(sNew2.code);
        expect(plain).toContain('新任务二');
        expect(plain).toContain('sort(desc)');
      }

      // Toggle sort order via 's' -> oldest first (sOld rises to top!)
      board!.handleInput('s');
      expect(board!.getArchiveSortOrder()).toBe('asc');
      const ascPlain = stripAnsi(board!.render(118).join('\n'));
      expect(ascPlain).toContain('sort(asc)');
      expect(ascPlain.indexOf(sOld.code)).toBeLessThan(ascPlain.indexOf(sNew2.code));

      // Collapse first date group (2026-12-23, containing sOld) via Enter -> hides sOld and shows collapsed indicator
      board!.handleInput('\r');
      const foldedOne = stripAnsi(board!.render(118).join('\n'));
      expect(foldedOne).toContain('(1)');
      expect(foldedOne).not.toContain(sOld.code);

      // Expand back via Space
      board!.handleInput(' ');
      const unfoldedOne = stripAnsi(board!.render(118).join('\n'));
      expect(unfoldedOne).toContain(sOld.code);

      // Press 'z' -> collapse ALL date groups; press 'z' again -> expand ALL
      board!.handleInput('z');
      const allFolded = stripAnsi(board!.render(118).join('\n'));
      expect(allFolded).not.toContain(sOld.code);
      expect(allFolded).not.toContain(sMid.code);
      expect(allFolded).not.toContain(sNew2.code);
      board!.handleInput('z');
      const allExpanded = stripAnsi(board!.render(118).join('\n'));
      expect(allExpanded).toContain(sOld.code);
      expect(allExpanded).toContain(sNew2.code);

      // Review Focus #3: Delete the sole session (sOld) in date group 2026-12-23 -> empty group disappears & cursor clamps cleanly
      board!.handleInput('j'); // move from 2026-12-23 header onto sOld
      board!.handleInput('x');
      expect(stripAnsi(board!.render(118).join('\n'))).toContain(sOld.code);
      board!.handleInput('y');
      expect(app.store.getWorkSessionById(sOld.id)).toBeUndefined();
      const afterDeletePlain = stripAnsi(board!.render(118).join('\n'));
      expect(afterDeletePlain).not.toContain(sOld.code);
      expect(afterDeletePlain).not.toContain('2026-12-23');
      expect(afterDeletePlain).toContain(sMid.code);

      // After deleting sOld (and removing empty 2026-12-23 group), cursor index 1 now points directly at sMid!
      // Press 'u' -> unarchives sMid cleanly back to active list without running
      board!.handleInput('u');
      expect(app.workSessions.getWorkSession(sMid.id).archivedAt).toBeUndefined();
      expect(app.workSessions.listWorkSessions('default').map((s) => s.code)).toContain(sMid.code);
      expect(app.workSessions.listArchivedWorkSessions('default').map((s) => s.code)).not.toContain(sMid.code);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports $session commands (including $session archive for selected session), autocomplete, anti-misdelete guard & non-blocking $board inside Ctrl+N Session Inbox', async () => {
    const dir = await makeTempDir('orc-s32-inbox-session-cmd-');
    const busyGate = new Deferred<string>();
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        const text = await busyGate.promise;
        return { text };
      }
      return { text: 'ok' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('default');
      const s1 = app.workSessions.createWorkSession({
        title: '排查网关超时',
        goal: 'Check gateway timeout',
        style: 'sage',
      });
      const s2 = app.workSessions.createWorkSession({
        title: '整理发布清单',
        goal: 'Prepare release checklist',
        style: 'sage',
      });
      const s3 = app.workSessions.createWorkSession({
        title: '检查磁盘配额',
        goal: 'Check disk quota',
        style: 'sage',
      });
      for (const [idx, s] of [s1, s2, s3].entries()) {
        app.store.createSessionHandoff({
          domainId: domain.id,
          workSessionId: s.id,
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
          headline: `汇报 ${idx + 1}`,
          summaryMarkdown: `**结论**：会话 ${s.code} 汇报完成`,
          summarySource: 'heuristic',
        });
      }

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // Open Ctrl+N Session Inbox
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inbox = ctrl.getInboxOverlay()!;
      const firstCode = inbox.getSelectedHandoff()!.sessionCode;

      // 1. Typing `$se` shows `session` in autocomplete; typing `$session ` prioritizes `archive` for current session!
      for (const ch of '$se') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      expect(stripAnsi(inbox.render(120).join('\n'))).toContain('session');
      term.sendInput('\x1b');
      term.sendInput('\x03');

      for (const ch of '$session ') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      const sessionAcPlain = stripAnsi(inbox.render(120).join('\n'));
      expect(sessionAcPlain).toContain('archive');
      expect(sessionAcPlain).toContain(firstCode);
      term.sendInput('\x1b');
      term.sendInput('\x03');

      // 2. `$session rename 新标题` renames currently selected session inside Inbox after confirm
      for (const ch of '$session rename 网关超时已复核') term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => inbox.getFeedback()?.level === 'ok');
      expect(app.workSessions.getWorkSession(firstCode).title).toBe('网关超时已复核');
      expect(stripAnsi(inbox.render(120).join('\n'))).toContain('网关超时已复核');

      // 3. `$session rm` in Inbox is blocked (anti-misdelete) and keeps Inbox open
      for (const ch of '$session rm') term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => inbox.getFeedback()?.level === 'warn');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      expect(inbox.getFeedback()?.message).toContain(t('tui.app.deleteArchiveOnly').slice(0, 12));
      expect(app.store.getWorkSessionByRef(firstCode)).toBeDefined();

      // 4. Review Focus #5: `$session archive` (even with autocomplete open!) submits on single Enter (skips pendingSubmitConfirm),
      //    arms inline archive confirmation for ONLY the currently selected session, and confirming archives it!
      for (const ch of '$session archive') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()).toBeUndefined();
      await waitFor(() => inbox.getPendingArchiveConfirm()?.sessionCode === firstCode);
      expect(app.store.getWorkSessionByRef(firstCode)?.archivedAt).toBeUndefined();
      term.sendInput('y');
      await waitFor(() => Boolean(app.store.getWorkSessionByRef(firstCode)?.archivedAt));
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      expect(app.handoffs.listPending('default')).toHaveLength(2);
      expect(inbox.getSelectedHandoff()?.sessionCode).not.toBe(firstCode);
      expect(inbox.getFeedback()?.level).toBe('ok');
      expect(inbox.getFeedback()?.message).toContain(
        t('tui.app.archivedTask', { code: firstCode, title: '' }).trim(),
      );

      // 5. Explicit `$session archive <otherCode>` confirms and archives the other session without touching currently selected session
      const currentCode = inbox.getSelectedHandoff()!.sessionCode;
      const otherCode = app.handoffs
        .listPending('default')
        .find((h) => h.sessionCode !== currentCode)!.sessionCode;
      for (const ch of `$session archive ${otherCode}`) term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()).toBeUndefined();
      await waitFor(() => inbox.getPendingArchiveConfirm()?.sessionCode === otherCode);
      term.sendInput('y');
      await waitFor(() => Boolean(app.store.getWorkSessionByRef(otherCode)?.archivedAt));
      expect(app.store.getWorkSessionByRef(currentCode)?.archivedAt).toBeUndefined();
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      expect(inbox.getSelectedHandoff()?.sessionCode).toBe(currentCode);

      // 6. While Main Session is running concurrently, `$board archive` inside Inbox switches straight to 3.Archive non-blockingly!
      term.sendInput('\x1b');
      const busyPromise = ctrl.handleSubmit('$orc HOLD_MAIN_BUSY');
      await waitFor(() => ctrl.isBusy());
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      for (const ch of '$board archive') term.sendInput(ch);
      term.sendInput('\r');
      expect(ctrl.getInboxOverlay()?.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => capturedBoard?.getActiveTab() === 'archive');
      expect(ctrl.isInboxOverlayOpen()).toBe(false);
      expect(capturedBoard?.getActiveTab()).toBe('archive');
      const archivePlain = stripAnsi(capturedBoard!.render(120).join('\n'));
      expect(archivePlain).toContain(firstCode);
      expect(archivePlain).toContain(otherCode);

      // 7. Re-open Inbox (1 remaining session) and run `$archive` shorthand -> confirms, archives last session and closes Inbox cleanly
      capturedBoard!.handleInput('\x1b');
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      for (const ch of '$archive') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => ctrl.getInboxOverlay()?.getPendingArchiveConfirm()?.sessionCode === currentCode);
      term.sendInput('y');
      await waitFor(() => !ctrl.isInboxOverlayOpen());
      expect(app.store.getWorkSessionByRef(currentCode)?.archivedAt).toBeDefined();
      expect(app.handoffs.listPending('default')).toHaveLength(0);

      busyGate.resolve('main done');
      await busyPromise;

      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});

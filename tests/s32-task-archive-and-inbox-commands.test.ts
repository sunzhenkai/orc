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

describe('Slice 32: Task Archiving, Anti-Misdelete Gate, Archive Page (Sort/Fold/Title/Resume) & Inbox $task Commands', () => {
  it('migrates SQLite v7 -> v8 cleanly, enforces archived-only deletion at service seam, and archives live running background tasks without ghost failures', async () => {
    const dir = await makeTempDir('orc-s32-v8-guard-');
    const dbPath = path.join(dir, 'orc.db');

    // Seed a legacy v7 database (simulate pre-v8 schema by dropping archived_at and migration v8 row)
    const initApp = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    const legacyTask = initApp.planner.createTask({
      title: 'Legacy Pre-v8 Task',
      problem: 'Must survive migration cleanly',
      tier: 'simple',
    });
    initApp.store.db.exec('DROP INDEX IF EXISTS idx_tasks_domain_archived;');
    initApp.store.db.exec('ALTER TABLE tasks DROP COLUMN archived_at;');
    initApp.store.db.exec('DELETE FROM schema_migrations WHERE version >= 8;');
    await initApp.close();

    // Re-open -> auto-migrates to v8 cleanly and idempotently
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
      expect(maxVer.v).toBeGreaterThanOrEqual(8);

      const reloaded = app.planner.getTask(legacyTask.code);
      expect(reloaded.archivedAt).toBeUndefined();
      expect(app.planner.listTasks('personal').map((t) => t.code)).toContain(legacyTask.code);

      // Service seam hard gate: deleting unarchived task throws and preserves the row
      expect(() => app.planner.deleteTask(reloaded.id)).toThrow(/Archive it first/u);
      expect(() => app.backgroundTasks.abortTask(reloaded.id)).toThrow(/Archive it first/u);
      expect(app.store.getTaskById(reloaded.id)).toBeDefined();

      // Archive is idempotent, hides task from default listTasks, keeps exact ref lookup
      const archived1 = app.backgroundTasks.archiveTask(reloaded.id, 'wrap up');
      expect(archived1.alreadyArchived).toBe(false);
      expect(archived1.task.archivedAt).toBeDefined();
      const archived2 = app.backgroundTasks.archiveTask(reloaded.id);
      expect(archived2.alreadyArchived).toBe(true);
      expect(archived2.task.archivedAt).toBe(archived1.task.archivedAt);
      expect(app.planner.listTasks('personal').map((t) => t.code)).not.toContain(reloaded.code);
      expect(app.planner.listArchivedTasks('personal').map((t) => t.code)).toContain(reloaded.code);
      expect(app.planner.getTask(reloaded.code).archivedAt).toBeDefined();

      // Review Focus #1: archiving a live running background task pauses cleanly, saves checkpoint,
      // produces zero ghost failure handoffs, and keeps unarchived abortTask from stopping active runs!
      const bgHandle = app.backgroundTasks.dispatchTaskTurn({
        title: 'Live Running Archive Target',
        input: 'LONG_RUNNING_ARCHIVE',
        tier: 'simple',
      });
      await waitFor(() => app.backgroundTasks.isTaskRunning(bgHandle.task.id));

      // Calling abortTask on a running unarchived task MUST reject WITHOUT aborting the run!
      expect(() => app.backgroundTasks.abortTask(bgHandle.task.id)).toThrow(/Archive it first/u);
      expect(app.backgroundTasks.isTaskRunning(bgHandle.task.id)).toBe(true);

      const events: string[] = [];
      const unsub = app.backgroundTasks.subscribe((ev) => {
        events.push(ev.kind === 'finished' ? `finished:${ev.event.outcome}` : ev.kind);
      });
      const liveArch = app.backgroundTasks.archiveTask(bgHandle.task.id, 'pause for later');
      gate.resolve('late output after archive');
      await bgHandle.promise.catch(() => {});
      await waitTick(30);
      unsub();

      expect(liveArch.wasRunning).toBe(true);
      expect(app.backgroundTasks.isTaskRunning(bgHandle.task.id)).toBe(false);
      const afterLive = app.planner.getTask(bgHandle.task.id);
      expect(afterLive.archivedAt).toBeDefined();
      expect(afterLive.status).toBe('paused');
      expect(app.checkpoints.getLatest(bgHandle.task.id)?.stage).toBe('paused');
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      expect(events).not.toContain('finished:failed');
      expect(events).not.toContain('finished:completed');
      expect(bridge.closedSessions).toContain(bgHandle.task.orchestratorSessionId);
    } finally {
      await app.close();
    }
  });

  it('resumes archived tasks across completed/cancelled/failed/paused states via TUI, Archive page, CLI & MCP', async () => {
    const dir = await makeTempDir('orc-s32-archived-resume-');
    const dbPath = path.join(dir, 'orc.db');
    const calls: string[] = [];

    const makeBridge = () =>
      new FakeBridge(async (req) => {
        calls.push(req.input);
        if (req.input.includes('CALL_MCP_RESUME')) {
          const resumeTool = (req.extraTools ?? []).find((t) => t.name === 'orch_resume_task');
          expect(resumeTool).toBeDefined();
          const res = await resumeTool!.execute(
            { taskRef: '已取消的归档任务' },
            { runId: 'r_mcp_resume', sessionId: req.sessionId, signal: new AbortController().signal },
          );
          expect(res.isError).toBe(false);
          const payload = JSON.parse(res.content) as { wasArchived: boolean; taskCode: string };
          expect(payload.wasArchived).toBe(true);
          return { text: `Resumed ${payload.taskCode}` };
        }
        return { text: 'Resumed archived task cleanly' };
      });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
    try {
      seedProvider(app);

      // Prepare 4 archived tasks covering completed / cancelled / failed / paused states
      const tCompleted = app.planner.createTask({
        title: '已完成的归档任务',
        problem: 'Completed work',
        tier: 'simple',
      });
      app.planner.transitionTask(tCompleted.id, 'running');
      app.planner.completeTask(tCompleted.id, { verificationSummary: 'ok' });
      app.backgroundTasks.archiveTask(tCompleted.id);

      const tCancelled = app.planner.createTask({
        title: '已取消的归档任务',
        problem: 'Cancelled work',
        tier: 'simple',
      });
      app.backgroundTasks.cancelTask(tCancelled.id, 'deferred');
      app.backgroundTasks.archiveTask(tCancelled.id);

      const tFailed = app.planner.createTask({
        title: '失败的归档任务',
        problem: 'Failed work',
        tier: 'simple',
      });
      app.planner.transitionTask(tFailed.id, 'running');
      app.planner.transitionTask(tFailed.id, 'failed', { reason: 'timeout' });
      app.backgroundTasks.archiveTask(tFailed.id);

      const tPaused = app.planner.createTask({
        title: '暂停的归档任务',
        problem: 'Paused work',
        tier: 'simple',
      });
      app.orchestrator.pauseTask(tPaused.id, 'wait review');
      app.backgroundTasks.archiveTask(tPaused.id);

      expect(app.planner.listTasks('personal')).toHaveLength(0);
      expect(app.planner.listArchivedTasks('personal')).toHaveLength(4);

      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // 1. TUI `$task resume <fuzzy archived title>` on completed archived task -> unarchives & runs!
      await ctrl.handleSubmit('$task resume 已完成的归档');
      await app.backgroundTasks.waitForTasks([tCompleted.id]);
      const resumedCompleted = app.planner.getTask(tCompleted.id);
      expect(resumedCompleted.archivedAt).toBeUndefined();
      expect(resumedCompleted.status).toBe('verifying');
      expect(app.planner.listTasks('personal').map((t) => t.code)).toContain(tCompleted.code);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain(`Unarchived & resumed ${tCompleted.code}`);

      // 2. Archive Page (`$board archive`) pressing `r` on an archived task -> unarchives & resumes!
      await ctrl.handleSubmit('$board archive');
      expect(capturedBoard?.getActiveTab()).toBe('archive');
      capturedBoard!.handleInput('j'); // move from group header onto first archived task (tPaused)
      const pickedRow = capturedBoard!.getArchivedRows()[1]!;
      expect(pickedRow.kind).toBe('task');
      const boardResumedCode = pickedRow.kind === 'task' ? pickedRow.row.task.code : '';
      capturedBoard!.handleInput('r');
      await app.backgroundTasks.waitForTasks([boardResumedCode]);
      expect(app.planner.getTask(boardResumedCode).archivedAt).toBeUndefined();
      expect(app.planner.getTask(boardResumedCode).status).toBe('verifying');

      // 3. MCP `orch_resume_task` on cancelled archived task -> unarchives cleanly
      const orchSes = app.chat.getOrCreateOrchestratorSession(app.domains.resolve('personal'), dir);
      await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: 'CALL_MCP_RESUME',
      });
      expect(app.planner.getTask(tCancelled.id).archivedAt).toBeUndefined();

      ctrl.stop();
    } finally {
      await app.close();
    }

    // 4. CLI `orc task resume <fuzzy archived>` on failed archived task -> unarchives & executes
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() }));
      cli.exitOverride();
      await cli.parseAsync(['node', 'orc', 'task', 'resume', '失败的归档', '--json']);
      const parsed = JSON.parse(stdoutChunks.join('')) as {
        task: { code: string; status: string; archivedAt?: string };
      };
      expect(parsed.task.archivedAt).toBeUndefined();
      expect(parsed.task.status).toBe('verifying');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('renders 4.Archive page with time sorting (desc/asc), date-group folding, task ID + title across narrow/wide screens, unarchive & empty-group-safe deletion', async () => {
    const dir = await makeTempDir('orc-s32-archive-page-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const tOld = app.planner.createTask({
        title: '旧任务：梳理监控告警阈值',
        problem: 'old',
        tier: 'simple',
      });
      const tMid = app.planner.createTask({
        title: '中任务：迁移 Redis 连接池',
        problem: 'mid',
        tier: 'medium',
      });
      const tNew1 = app.planner.createTask({
        title: '新任务一：优化归档页折叠',
        problem: 'new1',
        tier: 'complex',
      });
      const tNew2 = app.planner.createTask({
        title: '新任务二：处置页接入命令',
        problem: 'new2',
        tier: 'simple',
      });

      // Set explicit archivedAt timestamps across 3 calendar days
      app.store.updateTask(tOld.id, { archivedAt: '2026-12-23T09:15:00.000Z' });
      app.store.updateTask(tMid.id, { archivedAt: '2026-12-24T11:30:00.000Z' });
      app.store.updateTask(tNew1.id, { archivedAt: '2026-12-25T00:20:00.000Z' });
      app.store.updateTask(tNew2.id, { archivedAt: '2026-12-25T01:10:00.000Z' });

      // Pure helper check: desc vs asc order
      const rowsDesc = buildFlattenedArchiveRows(
        app.planner.listArchivedTasks('personal').map((task) => ({
          task,
          completedSubtasks: 0,
          totalSubtasks: 0,
          isActive: false,
        })),
        'desc',
        new Set(),
      );
      const taskCodesDesc = rowsDesc
        .filter((r) => r.kind === 'task')
        .map((r) => r.row.task.code);
      expect(taskCodesDesc).toEqual([tNew2.code, tNew1.code, tMid.code, tOld.code]);

      const rowsAsc = buildFlattenedArchiveRows(
        app.planner.listArchivedTasks('personal').map((task) => ({
          task,
          completedSubtasks: 0,
          totalSubtasks: 0,
          isActive: false,
        })),
        'asc',
        new Set(),
      );
      const taskCodesAsc = rowsAsc
        .filter((r) => r.kind === 'task')
        .map((r) => r.row.task.code);
      expect(taskCodesAsc).toEqual([tOld.code, tMid.code, tNew1.code, tNew2.code]);

      // Live TUI Mission Board `4.Archive` interaction
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let board: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) board = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      await ctrl.handleSubmit('$task archives');
      expect(board?.getActiveTab()).toBe('archive');

      // Review Focus #4: Both task ID and task title visible & width-safe across 72 & 130 cols
      for (const width of [72, 110, 130]) {
        board!.setMaxHeightProvider(() => 22);
        const lines = board!.render(width);
        expect(lines.length).toBeLessThanOrEqual(22);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
        const plain = stripAnsi(lines.join('\n'));
        expect(plain).toContain(tNew2.code);
        expect(plain).toContain('新任务二');
        expect(plain).toContain(t('tui.board.sortDesc'));
      }

      // Toggle sort order via 's' -> oldest first (tOld rises to top!)
      board!.handleInput('s');
      expect(board!.getArchiveSortOrder()).toBe('asc');
      const ascPlain = stripAnsi(board!.render(118).join('\n'));
      expect(ascPlain).toContain(t('tui.board.sortAsc'));
      expect(ascPlain.indexOf(tOld.code)).toBeLessThan(ascPlain.indexOf(tNew2.code));

      // Collapse first date group (2026-12-23, containing tOld) via Enter -> hides tOld and shows [+1]
      board!.handleInput('\r');
      const foldedOne = stripAnsi(board!.render(118).join('\n'));
      expect(foldedOne).toContain('[+1]');
      expect(foldedOne).not.toContain(tOld.code);

      // Expand back via Space
      board!.handleInput(' ');
      const unfoldedOne = stripAnsi(board!.render(118).join('\n'));
      expect(unfoldedOne).toContain(tOld.code);

      // Press 'z' -> collapse ALL date groups; press 'z' again -> expand ALL
      board!.handleInput('z');
      const allFolded = stripAnsi(board!.render(118).join('\n'));
      expect(allFolded).not.toContain(tOld.code);
      expect(allFolded).not.toContain(tMid.code);
      expect(allFolded).not.toContain(tNew2.code);
      board!.handleInput('z');
      const allExpanded = stripAnsi(board!.render(118).join('\n'));
      expect(allExpanded).toContain(tOld.code);
      expect(allExpanded).toContain(tNew2.code);

      // Review Focus #3: Delete the sole task (tOld) in date group 2026-12-23 -> empty group disappears & cursor clamps cleanly
      board!.handleInput('j'); // move from 2026-12-23 header onto tOld
      board!.handleInput('x');
      expect(stripAnsi(board!.render(118).join('\n'))).toContain(`Delete ${tOld.code}`);
      board!.handleInput('y');
      expect(app.store.getTaskById(tOld.id)).toBeUndefined();
      const afterDeletePlain = stripAnsi(board!.render(118).join('\n'));
      expect(afterDeletePlain).not.toContain(tOld.code);
      expect(afterDeletePlain).not.toContain('2026-12-23');
      expect(afterDeletePlain).toContain(tMid.code);

      // After deleting tOld (and removing empty 2026-12-23 group), cursor index 1 now points directly at tMid!
      // Press 'u' -> unarchives tMid cleanly back to active list without running
      board!.handleInput('u');
      expect(app.planner.getTask(tMid.id).archivedAt).toBeUndefined();
      expect(app.planner.listTasks('personal').map((t) => t.code)).toContain(tMid.code);
      expect(app.planner.listArchivedTasks('personal').map((t) => t.code)).not.toContain(tMid.code);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports $task commands (including $task archive for selected task), autocomplete, anti-misdelete guard & busy $board guard inside Ctrl+N Task Inbox', async () => {
    const dir = await makeTempDir('orc-s32-inbox-task-cmd-');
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
      const domain = app.domains.resolve('personal');
      const t1 = app.planner.createTask({
        title: '排查网关超时',
        problem: 'Check gateway timeout',
        tier: 'simple',
      });
      const t2 = app.planner.createTask({
        title: '整理发布清单',
        problem: 'Prepare release checklist',
        tier: 'simple',
      });
      const t3 = app.planner.createTask({
        title: '检查磁盘配额',
        problem: 'Check disk quota',
        tier: 'simple',
      });
      for (const [idx, t] of [t1, t2, t3].entries()) {
        app.store.createTaskHandoff({
          domainId: domain.id,
          taskId: t.id,
          taskStatus: 'verifying',
          outcome: 'awaiting_action',
          headline: `汇报 ${idx + 1}`,
          summaryMarkdown: `**结论**：任务 ${t.code} 汇报完成`,
          summarySource: 'heuristic',
        });
      }

      app.updateUiPreferences({ workMode: 'chat' });
      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // Open Ctrl+N Task Inbox
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inbox = ctrl.getInboxOverlay()!;
      const firstCode = inbox.getSelectedHandoff()!.taskCode;

      // 1. Typing `$ta` shows `task` in autocomplete; typing `$task ` prioritizes `archive` for current task!
      for (const ch of '$ta') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      expect(stripAnsi(inbox.render(120).join('\n'))).toContain('task');
      term.sendInput('\x1b');
      term.sendInput('\x03');

      for (const ch of '$task ') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      const taskAcPlain = stripAnsi(inbox.render(120).join('\n'));
      expect(taskAcPlain).toContain('archive');
      expect(taskAcPlain).toContain(firstCode);
      term.sendInput('\x1b');
      term.sendInput('\x03');

      // 2. `$task rename 新标题` renames currently selected task inside Inbox immediately
      for (const ch of '$task rename 网关超时已复核') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => inbox.getFeedback()?.level === 'ok');
      expect(app.planner.getTask(firstCode).title).toBe('网关超时已复核');
      expect(stripAnsi(inbox.render(120).join('\n'))).toContain('网关超时已复核');

      // 3. `$task rm` in Inbox is blocked (anti-misdelete) and keeps Inbox open
      for (const ch of '$task rm') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => inbox.getFeedback()?.level === 'warn');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      expect(inbox.getFeedback()?.message).toContain(t('tui.app.deleteArchiveOnly').slice(0, 12));
      expect(app.store.getTaskByRef(firstCode)).toBeDefined();

      // 4. Review Focus #5: `$task archive` (even with autocomplete open!) submits on single Enter,
      //    archives ONLY the currently selected task, and keeps remaining pending handoffs open!
      for (const ch of '$task archive') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      term.sendInput('\r');
      await waitFor(() => Boolean(app.store.getTaskByRef(firstCode)?.archivedAt));
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      expect(app.handoffs.listPending('personal')).toHaveLength(2);
      expect(inbox.getSelectedHandoff()?.taskCode).not.toBe(firstCode);
      expect(inbox.getFeedback()?.level).toBe('ok');
      expect(inbox.getFeedback()?.message).toContain(
        t('tui.app.archivedTask', { code: firstCode, title: '' }).trim(),
      );

      // 5. Explicit `$task archive <otherCode>` archives the other task without touching currently selected task
      const currentCode = inbox.getSelectedHandoff()!.taskCode;
      const otherCode = app.handoffs
        .listPending('personal')
        .find((h) => h.taskCode !== currentCode)!.taskCode;
      for (const ch of `$task archive ${otherCode}`) term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => Boolean(app.store.getTaskByRef(otherCode)?.archivedAt));
      expect(app.store.getTaskByRef(currentCode)?.archivedAt).toBeUndefined();
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      expect(inbox.getSelectedHandoff()?.taskCode).toBe(currentCode);

      // 6. Review Focus #6: While Main Session is busy, `$board archive` inside Inbox warns inline without closing modal
      term.sendInput('\x1b');
      const busyPromise = ctrl.handleSubmit('HOLD_MAIN_BUSY');
      await waitFor(() => ctrl.isBusy());
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const busyInbox = ctrl.getInboxOverlay()!;
      for (const ch of '$board archive') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => busyInbox.getFeedback()?.level === 'warn');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      busyGate.resolve('main done');
      await busyPromise;

      // 7. When Main Session is idle, `$board archive` inside Inbox switches straight to 4.Archive!
      for (const ch of '$board archive') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => capturedBoard?.getActiveTab() === 'archive');
      expect(ctrl.isInboxOverlayOpen()).toBe(false);
      expect(capturedBoard?.getActiveTab()).toBe('archive');
      const archivePlain = stripAnsi(capturedBoard!.render(120).join('\n'));
      expect(archivePlain).toContain(firstCode);
      expect(archivePlain).toContain(otherCode);

      // 8. Re-open Inbox (1 remaining task) and run `$archive` shorthand -> archives last task and closes Inbox cleanly
      capturedBoard!.handleInput('\x1b');
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      for (const ch of '$archive') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => !ctrl.isInboxOverlayOpen());
      expect(app.store.getTaskByRef(currentCode)?.archivedAt).toBeDefined();
      expect(app.handoffs.listPending('personal')).toHaveLength(0);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});

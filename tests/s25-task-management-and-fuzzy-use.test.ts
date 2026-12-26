import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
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

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 130, rows = 36) {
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

describe('Slice 24: Task Management (abort/delete, cancel, prune, rename) & $task use Fuzzy Search', () => {
  it('supports fuzzy task search across exact/compact codes, CJK titles, multi-token queries & live TUI autocomplete', async () => {
    const dir = await makeTempDir('orc-s24-fuzzy-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const p1 = app.planner.createTask({
        title: '梳理 host-a 磁盘清理方案',
        problem: '检查 /data/docker 和缓存目录占用',
        tier: 'simple',
      });
      const p2 = app.planner.createTask({
        title: '梳理 host-b 机器磁盘清理方案',
        problem: '清理 Xcode DerivedData 与 Homebrew 缓存',
        tier: 'medium',
      });
      const p3 = app.planner.createTask({
        title: 'Add OAuth2 token refresh middleware',
        problem: 'Handle 401 expiry gracefully',
        tier: 'complex',
      });
      // Mark p1 completed so open p2 ranks ahead of closed p1 on shared query "磁盘"
      app.planner.transitionTask(p1.id, 'running');
      app.planner.completeTask(p1.id, { verificationSummary: 'done' });

      // 1. Planner fuzzy resolution
      expect(app.planner.resolveTaskQuery('p-2', { domainSlug: 'personal' })).toMatchObject({
        kind: 'exact',
        task: { code: p2.code },
      });
      expect(app.planner.resolveTaskQuery('p2', { domainSlug: 'personal' })).toMatchObject({
        kind: 'unique',
        task: { code: p2.code },
      });
      expect(app.planner.resolveTaskQuery('host-a 清理', { domainSlug: 'personal' })).toMatchObject({
        kind: 'unique',
        task: { code: p1.code },
      });
      expect(app.planner.resolveTaskQuery('oa2', { domainSlug: 'personal' })).toMatchObject({
        kind: 'unique',
        task: { code: p3.code },
      });
      const amb = app.planner.resolveTaskQuery('磁盘', { domainSlug: 'personal' });
      expect(amb.kind).toBe('ambiguous');
      if (amb.kind === 'ambiguous') {
        expect(amb.matches.map((m) => m.item.code)).toEqual([p2.code, p1.code]);
      }

      // 2. TUI `$task use ` autocomplete shows titles & statuses (never bare `use P-2`),
      //    live-filters by fuzzy query, and Enter on `use P-2` applies & switches immediately.
      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedPicker: FuzzyPickerModal<string> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) capturedPicker = comp as FuzzyPickerModal<string>;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // `$task u` + Tab -> fills `$task use ` and immediately triggers task completions with titles!
      for (const ch of '$task u') term.sendInput(ch);
      await waitTick();
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      term.sendInput('\t');
      await waitTick();
      expect(ctrl.composer.editor.getText()).toBe('$task use ');
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);

      const allTasksPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(allTasksPopup).toContain('use P-2');
      expect(allTasksPopup).toContain('梳理 host-b');
      expect(allTasksPopup).toContain('use P-1');
      expect(allTasksPopup).toContain('梳理 host-a');
      expect(allTasksPopup).toContain('use P-3');

      // Type fuzzy query `host-b` -> narrows live to P-2 only; pressing Enter switches immediately!
      for (const ch of 'host-b') term.sendInput(ch);
      await waitTick();
      const filteredPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(filteredPopup).toContain('use P-2');
      expect(filteredPopup).not.toContain('use P-1');
      expect(filteredPopup).not.toContain('use P-3');

      term.sendInput('\r');
      await waitTick(40);
      expect(ctrl.getActiveTask()?.code).toBe(p2.code);
      expect(ctrl.composer.editor.getText()).toBe('');

      // Direct `$task use oauth` (unique fuzzy match) switches immediately without modal
      await ctrl.handleSubmit('$task use oauth');
      expect(ctrl.getActiveTask()?.code).toBe(p3.code);
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Direct `$task use 磁盘` (ambiguous 2 matches) opens FuzzyPickerModal pre-filled with `磁盘`
      await ctrl.handleSubmit('$task use 磁盘');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(capturedPicker).toBeDefined();
      const pickerPlain = stripAnsi(capturedPicker!.render(96).join('\n'));
      expect(pickerPlain).toContain('磁盘');
      expect(pickerPlain).toContain('P-2');
      expect(pickerPlain).toContain('P-1');
      expect(pickerPlain).not.toContain('P-3');
      // Press Enter in picker -> selects top match (P-2) and closes modal
      term.sendInput('\r');
      await waitTick(30);
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(ctrl.getActiveTask()?.code).toBe(p2.code);

      // Direct `$task use` (no args) opens FuzzyPickerModal with all tasks
      await ctrl.handleSubmit('$task use');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // `$task rm` / `$task abort` in TUI is blocked to prevent accidental deletion (must archive first, delete in 4.Archive)
      await ctrl.handleSubmit('$task abort host-b');
      expect(app.store.getTaskByRef('P-2')).toBeDefined();
      expect(ctrl.getActiveTask()?.code).toBe(p2.code);
      const blockedNotice = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(blockedNotice).toContain('为防误删');

      // `$task archive host-b` archives P-2 safely and clears active focus while preserving DB record
      await ctrl.handleSubmit('$task archive host-b');
      expect(app.store.getTaskByRef('P-2')?.archivedAt).toBeDefined();
      expect(app.planner.listTasks('personal').map((t) => t.code)).not.toContain('P-2');
      expect(ctrl.getActiveTask()).toBeUndefined();

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('aborts & deletes a running background task cleanly (evicts approval, stops run, cleans DB with 0 FK violations, keeps main session & sibling running)', async () => {
    const dir = await makeTempDir('orc-s24-abort-running-');
    const siblingGate = new Deferred<string>();
    const approvalDecisions = new Map<string, string>();
    let askedCount = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.onAskPermission) {
        askedCount += 1;
        const tag = req.input.includes('host-a') ? 'host-a' : 'host-b';
        const decision = await req.onAskPermission(
          {
            requestId: `req_${tag}`,
            toolName: 'run_command',
            toolKind: 'execute',
            title: `ssh ${tag} df -h`,
            input: { command: `ssh ${tag} df -h` },
          },
          'execute',
        );
        approvalDecisions.set(tag, decision);
        if (tag === 'host-b') {
          const text = await siblingGate.promise;
          return { text };
        }
        return { text: `finished ${tag}` };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let activeCard: ApprovalCardComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) activeCard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      await ctrl.handleSubmit('$switch orchestrator');
      const mainOrchSessionId = app.chat.listOrchestratorSessions('personal')[0]!.id;

      // Launch 2 concurrent background tasks (P-1 host-a, P-2 host-b)
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      await waitFor(() => askedCount === 1 && ctrl.getPendingApprovalCount() === 1);
      await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
      await waitFor(() => askedCount === 2 && ctrl.getPendingApprovalCount() === 2);

      const p1 = app.planner.getTask('P-1');
      // Attach subtasks, plan, todos & checkpoint to P-1 to verify deep cascade cleanup
      app.orchestrator.addSubtask(p1.code, {
        key: 'S1',
        title: 'Inspect disk',
        objective: 'Check df -h',
      });
      app.todos.setTree('task', p1.id, [{ id: 'td1', title: 'Step 1', status: 'in_progress' }]);
      app.checkpoints.saveCheckpoint(p1.id, {
        stage: 'executing',
        nextAction: 'Continue',
        contextSummary: 'Running',
      });
      const s1SessionId = app.orchestrator.listSubtasks(p1.code)[0]!.sessionId;

      // First approval card belongs to [P-1]
      expect(stripAnsi(activeCard!.render(96).join('\n'))).toContain('[P-1]');

      // Archive running P-1 (stops background run, evicts approval, saves paused checkpoint),
      // then delete it from 4.Archive to verify deep cascade cleanup with 0 FK violations!
      await ctrl.handleSubmit('$task archive host-a');
      expect(app.store.getTaskByRef('P-1')?.archivedAt).toBeDefined();
      expect(app.backgroundTasks.isTaskRunning(p1.id)).toBe(false);

      // P-1's pending approval was denied/evicted and P-2's approval card surfaced automatically!
      await waitFor(
        () =>
          approvalDecisions.get('host-a') === 'deny' &&
          stripAnsi(activeCard!.render(96).join('\n')).includes('[P-2]'),
      );
      expect(bridge.closedSessions).toContain(p1.orchestratorSessionId);

      // Now permanently delete archived P-1 via service/archive delete path
      app.backgroundTasks.abortTask(p1.id);

      // P-1 is immediately gone from DB, running jobs, todos, subtasks, checkpoints & owned sessions
      expect(app.store.getTaskByRef('P-1')).toBeUndefined();
      expect(app.store.getSession(p1.orchestratorSessionId)).toBeUndefined();
      expect(app.store.getSession(s1SessionId)).toBeUndefined();
      expect(app.todos.getTree('task', p1.id).summary.total).toBe(0);
      expect(app.backgroundTasks.isTaskRunning(p1.id)).toBe(false);
      // Main orchestrator session MUST remain intact!
      expect(app.store.getSession(mainOrchSessionId)).toBeDefined();
      // SQLite foreign key integrity check must be spotless
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(bridge.closedSessions).toContain(s1SessionId);

      // Approve P-2 and finish its turn cleanly — completely unaffected by P-1's archive/deletion
      term.sendInput('y');
      siblingGate.resolve('HOST-B 清理完成');
      await app.backgroundTasks.waitForTasks(['P-2']);
      expect(app.planner.getTask('P-2').status).toBe('verifying');

      // Feed must NOT contain any ghost "Background task P-1 failed" error notice
      const feedPlain = stripAnsi(ctrl.feed.render(100).join('\n'));
      expect(feedPlain).toContain('Archived P-1');
      expect(feedPlain).not.toContain('Background task P-1 failed');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports 2-step x-abort confirmation in Right Task Sidebar and Mission Board, plus $task cancel, rename & prune', async () => {
    const dir = await makeTempDir('orc-s24-ui-mgmt-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const t1 = app.planner.createTask({ title: 'Alpha task', problem: 'Alpha', tier: 'simple' });
      const t2 = app.planner.createTask({ title: 'Beta task', problem: 'Beta', tier: 'simple' });
      const t3 = app.planner.createTask({ title: 'Gamma task', problem: 'Gamma', tier: 'simple' });
      const t4 = app.planner.createTask({ title: 'Delta failed', problem: 'Delta', tier: 'simple' });

      app.planner.transitionTask(t3.id, 'running');
      app.planner.completeTask(t3.id, { verificationSummary: 'done' });
      app.planner.transitionTask(t4.id, 'running');
      app.planner.transitionTask(t4.id, 'failed', { reason: 'boom' });

      const term = new MemoryTerminal(130, 32);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // 1. Right Task Sidebar: focus with Ctrl+R; 'x' is blocked (anti-misdelete), 'a' archives safely!
      term.sendInput('\x12');
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      const firstSelected = ctrl.taskSidebar.getSelectedTask()!.task.code;
      term.sendInput('x');
      const blockedSidebar = stripAnsi(ctrl.taskSidebar.render(42, 20).join('\n'));
      expect(blockedSidebar).toContain(t('tui.sidebar.deleteBlockedHint').slice(0, 10));
      expect(app.store.getTaskByRef(firstSelected)).toBeDefined();
      expect(app.store.getTaskByRef(firstSelected)?.archivedAt).toBeUndefined();

      // Press 'a' -> archives selected task safely (moves out of sidebar, preserved in Archive)
      term.sendInput('a');
      expect(app.store.getTaskByRef(firstSelected)?.archivedAt).toBeDefined();
      expect(ctrl.taskSidebar.getOrderedTasks().some((r) => r.task.code === firstSelected)).toBe(false);
      term.sendInput('\x1b'); // unfocus sidebar
      expect(ctrl.isTaskSidebarFocused()).toBe(false);

      // Check full frame width safety across 130 & 84 cols
      for (const w of [130, 84]) {
        for (const line of ctrl.tui.render(w)) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(w);
        }
      }

      // 2. Mission Board Tasks tab: 'x' is blocked, 'a' archives; 4.Archive tab allows 2-step 'x' delete!
      await ctrl.handleSubmit('$board tasks');
      expect(capturedBoard).toBeDefined();
      const boardBefore = app.planner.listTasks('personal');
      const boardTopCode = boardBefore[0]!.code;

      capturedBoard!.handleInput('x');
      const blockedBoard = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(blockedBoard).toContain('4.Archive');
      expect(app.store.getTaskByRef(boardTopCode)).toBeDefined();

      capturedBoard!.handleInput('a');
      expect(app.store.getTaskByRef(boardTopCode)?.archivedAt).toBeDefined();

      // Switch to 4.Archive tab -> move to first archived task row -> 'x' arms confirmation, 'n' cancels, 'x'+'x' deletes!
      capturedBoard!.handleInput('4');
      expect(capturedBoard!.getActiveTab()).toBe('archive');
      capturedBoard!.handleInput('j'); // move from date header to first archived task row
      const archiveRows = capturedBoard!.getArchivedRows();
      const targetArchiveRow = archiveRows[1]!;
      expect(targetArchiveRow.kind).toBe('task');
      const delCode = targetArchiveRow.kind === 'task' ? targetArchiveRow.row.task.code : '';

      capturedBoard!.handleInput('x');
      const armedArchive = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(armedArchive).toContain(`Delete ${delCode}`);

      capturedBoard!.handleInput('n');
      expect(ctrl.tui.hasOverlay()).toBe(true); // Board stayed open!
      expect(app.store.getTaskByRef(delCode)).toBeDefined();

      capturedBoard!.handleInput('x');
      capturedBoard!.handleInput('x');
      expect(app.store.getTaskByRef(delCode)).toBeUndefined();
      capturedBoard!.handleInput('\x1b'); // close Board
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // 3. $task rename, $task cancel & TUI $task prune guard + service pruneClosedTasks on archived only
      const remaining = app.planner.listTasks('personal');
      const openOne = remaining.find((t) => t.status === 'draft') ?? app.planner.createTask({
        title: 'Fresh open task',
        problem: 'test',
        tier: 'simple',
      });
      await ctrl.handleSubmit(`$task rename ${openOne.code} Renamed Open Task`);
      expect(app.planner.getTask(openOne.code).title).toBe('Renamed Open Task');
      expect(app.store.getSession(openOne.orchestratorSessionId)?.title).toBe(
        `[${openOne.code}] Renamed Open Task`,
      );

      await ctrl.handleSubmit(`$task cancel Renamed Open`);
      expect(app.planner.getTask(openOne.code).status).toBe('cancelled');

      // Ensure completed, failed, and open tasks exist
      const cTask = app.planner.createTask({ title: 'Will complete', problem: 'x', tier: 'simple' });
      app.planner.transitionTask(cTask.id, 'running');
      app.planner.completeTask(cTask.id, { verificationSummary: 'ok' });
      const fTask = app.planner.createTask({ title: 'Will fail', problem: 'y', tier: 'simple' });
      app.planner.transitionTask(fTask.id, 'running');
      app.planner.transitionTask(fTask.id, 'failed', { reason: 'err' });
      const keepTask = app.planner.createTask({ title: 'Keep open', problem: 'z', tier: 'simple' });

      // TUI `$task prune` is blocked (anti-misdelete) and removes nothing
      await ctrl.handleSubmit('$task prune');
      expect(app.store.getTaskByRef(cTask.code)).toBeDefined();
      expect(app.store.getTaskByRef(openOne.code)).toBeDefined();

      // Archive cTask, openOne, fTask; service pruneClosedTasks only deletes archived closed tasks
      app.backgroundTasks.archiveTask(cTask.id);
      app.backgroundTasks.archiveTask(openOne.id);
      app.backgroundTasks.archiveTask(fTask.id);

      app.backgroundTasks.pruneClosedTasks({ domainSlug: 'personal' });
      expect(app.store.getTaskByRef(cTask.code)).toBeUndefined();
      expect(app.store.getTaskByRef(openOne.code)).toBeUndefined();
      expect(app.store.getTaskByRef(fTask.code)).toBeDefined();
      expect(app.store.getTaskByRef(keepTask.code)).toBeDefined();

      app.backgroundTasks.pruneClosedTasks({ domainSlug: 'personal', includeFailed: true });
      expect(app.store.getTaskByRef(fTask.code)).toBeUndefined();
      expect(app.store.getTaskByRef(keepTask.code)).toBeDefined();

      expect(t1.code).toBe('P-1');
      expect(t2.code).toBe('P-2');
      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('exposes CLI subcommands (abort/rm/cancel/rename/prune/list --query/show <fuzzy>), plain REPL fuzzy commands, and orch_abort_task plugin tool', async () => {
    const dir = await makeTempDir('orc-s24-cli-repl-');
    const dbPath = path.join(dir, 'orc.db');

    // 1. CLI subcommands
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() }));
      cli.exitOverride();

      await cli.parseAsync(['node', 'orc', 'task', 'new', '梳理 Redis 集群方案', '--tier', 'simple', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'new', '修复支付超时重试', '--tier', 'simple', '--json']);
      stdoutChunks.length = 0;

      // `orc task list --query redis --json`
      await cli.parseAsync(['node', 'orc', 'task', 'list', '--query', 'redis', '--json']);
      const listJson = JSON.parse(stdoutChunks.join('')) as { tasks: Array<{ code: string; title: string }> };
      expect(listJson.tasks.map((t) => t.code)).toEqual(['P-1']);

      // `orc task show 支付 --json` (fuzzy show!)
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'show', '支付', '--json']);
      const showJson = JSON.parse(stdoutChunks.join('')) as { task: { code: string } };
      expect(showJson.task.code).toBe('P-2');

      // `orc task rename redis "Redis 迁移方案" --json`
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'rename', 'redis', 'Redis 迁移方案', '--json']);
      const renameJson = JSON.parse(stdoutChunks.join('')) as { code: string; title: string };
      expect(renameJson.title).toBe('Redis 迁移方案');

      // `orc task cancel 支付 --reason "duplicate" --json`
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'cancel', '支付', '--reason', 'duplicate', '--json']);
      const cancelJson = JSON.parse(stdoutChunks.join('')) as { task: { code: string; status: string } };
      expect(cancelJson.task.status).toBe('cancelled');

      // `orc task prune --json` only deletes archived closed tasks -> unarchived P-2 is NOT deleted yet!
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'prune', '--json']);
      const pruneBeforeArchive = JSON.parse(stdoutChunks.join('')) as { count: number };
      expect(pruneBeforeArchive.count).toBe(0);

      // Archive P-2 first, then `orc task prune --json` deletes archived cancelled P-2, keeps draft P-1
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'archive', '支付', '--json']);
      expect(JSON.parse(stdoutChunks.join('')).task.archivedAt).toBeDefined();

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'prune', '--json']);
      const pruneJson = JSON.parse(stdoutChunks.join('')) as { count: number; deleted: Array<{ code: string }> };
      expect(pruneJson.count).toBe(1);
      expect(pruneJson.deleted[0]?.code).toBe('P-2');

      // `orc task rm P-1 --yes` rejects unarchived P-1; archiving first then deleting by exact code + --yes succeeds!
      await expect(
        cli.parseAsync(['node', 'orc', 'task', 'rm', 'P-1', '--yes', '--json']),
      ).rejects.toThrow(/Archive it first/u);

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'archive', '迁移', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'rm', 'P-1', '--yes', '--json']);
      const rmJson = JSON.parse(stdoutChunks.join('')) as { task: { code: string } };
      expect(rmJson.task.code).toBe('P-1');

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'list', '--include-archived', '--json']);
      const emptyJson = JSON.parse(stdoutChunks.join('')) as { tasks: unknown[] };
      expect(emptyJson.tasks).toHaveLength(0);
    } finally {
      process.stdout.write = origWrite;
    }

    // 2. Plain REPL `$task use <fuzzy>`, `$task archive` & `$task abort <fuzzy>` + Orchestrator plugin `orch_archive_task` & `orch_abort_task`
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('CALL_ABORT_TOOL')) {
        const archiveTool = (req.extraTools ?? []).find((t) => t.name === 'orch_archive_task');
        const abortTool = (req.extraTools ?? []).find((t) => t.name === 'orch_abort_task');
        expect(archiveTool).toBeDefined();
        expect(abortTool).toBeDefined();
        // Attempting to delete unarchived task via MCP tool MUST fail safely!
        const blocked = await abortTool!.execute(
          { taskRef: '插件目标' },
          { runId: 'r_abort_blocked', sessionId: req.sessionId, signal: new AbortController().signal },
        );
        expect(blocked.isError).toBe(true);
        // Archive first, then delete succeeds cleanly
        const archRes = await archiveTool!.execute(
          { taskRef: '插件目标' },
          { runId: 'r_archive', sessionId: req.sessionId, signal: new AbortController().signal },
        );
        expect(archRes.isError).toBe(false);
        const res = await abortTool!.execute(
          { taskRef: '插件目标' },
          { runId: 'r_abort', sessionId: req.sessionId, signal: new AbortController().signal },
        );
        expect(res.isError).toBe(false);
        return { text: `Aborted via tool: ${res.content}` };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvider(app);
      const replTarget = app.planner.createTask({
        title: 'REPL 模糊切换目标',
        problem: 'Test REPL fuzzy use and abort',
        tier: 'simple',
      });
      const pluginTarget = app.planner.createTask({
        title: '插件目标任务',
        problem: 'Test orch_abort_task tool',
        tier: 'simple',
      });

      const input = new PassThrough();
      const output = new PassThrough();
      const replOut: string[] = [];
      const origStdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      try {
        const replPromise = startChatRepl(app, { cwd: dir, input, output });
        await waitTick();
        input.write('$task use 模糊切换\n');
        await waitTick();
        input.write('$task archive\n');
        await waitTick();
        input.write(`$task rm ${replTarget.code}\n`);
        await waitTick();
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const replPlain = stripAnsi(replOut.join(''));
      expect(replPlain).toContain(`Switched to task ${replTarget.code}`);
      expect(replPlain).toContain(`Archived task ${replTarget.code}`);
      expect(replPlain).toContain(`Deleted task ${replTarget.code}`);
      expect(app.store.getTaskByRef(replTarget.code)).toBeUndefined();

      // Orchestrator plugin `orch_abort_task` deletes pluginTarget cleanly
      const orchSes = app.chat.getOrCreateOrchestratorSession(app.domains.resolve('personal'), dir);
      await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: 'CALL_ABORT_TOOL',
      });
      expect(app.store.getTaskByRef(pluginTarget.code)).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

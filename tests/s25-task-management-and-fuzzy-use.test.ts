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

describe('Slice 25: WorkSession Management (abort/delete, cancel, prune, rename) & $session use Fuzzy Search', () => {
  it('supports fuzzy work session search across exact/compact codes, CJK titles, multi-token queries & live TUI autocomplete', async () => {
    const dir = await makeTempDir('orc-s25-fuzzy-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const s1 = app.workSessions.createWorkSession({
        title: '梳理 host-a 磁盘清理方案',
        goal: '检查 /data/docker 和缓存目录占用',
        style: 'sage',
      });
      const s2 = app.workSessions.createWorkSession({
        title: '梳理 host-b 机器磁盘清理方案',
        goal: '清理 Xcode DerivedData 与 Homebrew 缓存',
        style: 'orchestrator',
      });
      const s3 = app.workSessions.createWorkSession({
        title: 'Add OAuth2 token refresh middleware',
        goal: 'Handle 401 expiry gracefully',
        style: 'orchestrator',
      });
      // Mark s1 done so open s2 ranks ahead of closed s1 on shared query "磁盘"
      app.workSessions.completeWorkSession(s1.id, { verificationSummary: 'done' });

      // 1. WorkSessionService fuzzy resolution
      expect(app.workSessions.resolveWorkSessionQuery('s-2', { domainSlug: 'personal' })).toMatchObject({
        kind: 'exact',
        session: { code: s2.code },
      });
      expect(app.workSessions.resolveWorkSessionQuery('s2', { domainSlug: 'personal' })).toMatchObject({
        kind: 'unique',
        session: { code: s2.code },
      });
      expect(app.workSessions.resolveWorkSessionQuery('host-a 清理', { domainSlug: 'personal' })).toMatchObject({
        kind: 'unique',
        session: { code: s1.code },
      });
      expect(app.workSessions.resolveWorkSessionQuery('oa2', { domainSlug: 'personal' })).toMatchObject({
        kind: 'unique',
        session: { code: s3.code },
      });
      const amb = app.workSessions.resolveWorkSessionQuery('磁盘', { domainSlug: 'personal' });
      expect(amb.kind).toBe('ambiguous');
      if (amb.kind === 'ambiguous') {
        expect(amb.matches.map((m) => m.item.code)).toEqual([s2.code, s1.code]);
      }

      // 2. TUI `$session use ` autocomplete shows titles & statuses (never bare `use S-2`),
      //    live-filters by fuzzy query, and Enter on `use S-2` applies & switches immediately.
      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedPicker: FuzzyPickerModal<string> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) capturedPicker = comp as FuzzyPickerModal<string>;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // `$session u` + Tab -> fills `$session use ` and immediately triggers session completions with titles!
      for (const ch of '$session u') term.sendInput(ch);
      await waitTick();
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      term.sendInput('\t');
      await waitTick();
      expect(ctrl.composer.editor.getText()).toBe('$session use ');
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);

      const allSessionsPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(allSessionsPopup).toContain('use S-2');
      expect(allSessionsPopup).toContain('梳理 host-b');
      expect(allSessionsPopup).toContain('use S-1');
      expect(allSessionsPopup).toContain('梳理 host-a');
      expect(allSessionsPopup).toContain('use S-3');

      // Type fuzzy query `host-b` -> narrows live to S-2 only; pressing Enter switches immediately!
      for (const ch of 'host-b') term.sendInput(ch);
      await waitTick();
      const filteredPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(filteredPopup).toContain('use S-2');
      expect(filteredPopup).not.toContain('use S-1');
      expect(filteredPopup).not.toContain('use S-3');

      term.sendInput('\r');
      await waitTick(40);
      expect(ctrl.getActiveWorkSession()?.code).toBe(s2.code);
      expect(ctrl.composer.editor.getText()).toBe('');

      // Direct `$session use oauth` (unique fuzzy match) switches immediately without modal
      await ctrl.handleSubmit('$session use oauth');
      expect(ctrl.getActiveWorkSession()?.code).toBe(s3.code);
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Direct `$session use 磁盘` (ambiguous 2 matches) opens FuzzyPickerModal pre-filled with `磁盘`
      await ctrl.handleSubmit('$session use 磁盘');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(capturedPicker).toBeDefined();
      const pickerPlain = stripAnsi(capturedPicker!.render(96).join('\n'));
      expect(pickerPlain).toContain('磁盘');
      expect(pickerPlain).toContain('S-2');
      expect(pickerPlain).toContain('S-1');
      expect(pickerPlain).not.toContain('S-3');
      // Press Enter in picker -> selects top match (S-2) and closes modal
      term.sendInput('\r');
      await waitTick(30);
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(ctrl.getActiveWorkSession()?.code).toBe(s2.code);

      // Direct `$session use` (no args) opens FuzzyPickerModal with all sessions
      await ctrl.handleSubmit('$session use');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // `$session rm` / `$session abort` in TUI is blocked to prevent accidental deletion (must archive first, delete in 3.Archive)
      await ctrl.handleSubmit('$session abort host-b');
      expect(app.store.getWorkSessionByRef('S-2')).toBeDefined();
      expect(ctrl.getActiveWorkSession()?.code).toBe(s2.code);
      const blockedNotice = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(blockedNotice).toContain('为防误删');

      // `$session archive host-b` opens confirmation dialog, then confirming archives S-2 safely and clears active focus
      await ctrl.handleSubmit('$session archive host-b');
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      expect(app.store.getWorkSessionByRef('S-2')?.archivedAt).toBeUndefined();
      term.sendInput('y');
      expect(ctrl.isArchiveConfirmOpen()).toBe(false);
      expect(app.store.getWorkSessionByRef('S-2')?.archivedAt).toBeDefined();
      expect(app.workSessions.listWorkSessions('personal').map((s) => s.code)).not.toContain('S-2');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('aborts & deletes a running background work session cleanly (evicts approval, stops run, cleans DB with 0 FK violations, keeps main session & sibling running)', async () => {
    const dir = await makeTempDir('orc-s25-abort-running-');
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
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let activeCard: ApprovalCardComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) activeCard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      const mainSessionId = app.chat.listMainSessions('personal')[0]!.id;

      // Launch 2 concurrent background WorkSessions (S-1 host-a, S-2 host-b)
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      await waitFor(() => askedCount === 1 && ctrl.getPendingApprovalCount() === 1);
      await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
      await waitFor(() => askedCount === 2 && ctrl.getPendingApprovalCount() === 2);

      const s1 = app.workSessions.getWorkSession('S-1');
      // Attach executable task, checklist task & checkpoint to S-1 to verify deep cascade cleanup
      const execTask = app.sessionTasks.addExecutableTask(s1.code, {
        key: 'T1',
        title: 'Inspect disk',
        objective: 'Check df -h',
      });
      app.sessionTasks.upsertTask('work_session', s1.id, {
        title: 'Step 1',
        status: 'in_progress',
      });
      app.checkpoints.saveCheckpoint(s1.id, {
        stage: 'active',
        nextAction: 'Continue',
        contextSummary: 'Running',
      });
      const t1WorkerSessionId = execTask.workerSessionId!;

      // First approval card belongs to [S-1]
      expect(stripAnsi(activeCard!.render(96).join('\n'))).toContain('[S-1]');

      // Archive running S-1 -> opens danger warning confirmation dialog, then confirming stops background run,
      // evicts approval, saves paused checkpoint, and lets us delete from 3.Archive cleanly
      await ctrl.handleSubmit('$session archive host-a');
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      expect(ctrl.getArchiveConfirmDialog()?.isDanger()).toBe(true);
      expect(app.workSessionRunner.isRunning(s1.id)).toBe(true);
      term.sendInput('y');
      expect(app.store.getWorkSessionByRef('S-1')?.archivedAt).toBeDefined();
      expect(app.workSessionRunner.isRunning(s1.id)).toBe(false);

      // S-1's pending approval was denied/evicted and S-2's approval card surfaced automatically!
      await waitFor(
        () =>
          approvalDecisions.get('host-a') === 'deny' &&
          stripAnsi(activeCard!.render(96).join('\n')).includes('[S-2]'),
      );
      expect(bridge.closedSessions).toContain(s1.transcriptSessionId);

      // Now permanently delete archived S-1 via service/archive delete path
      app.workSessionRunner.abortSession(s1.id);

      // S-1 is immediately gone from DB, running jobs, session tasks, checkpoints & owned sessions
      expect(app.store.getWorkSessionByRef('S-1')).toBeUndefined();
      expect(app.store.getSession(s1.transcriptSessionId)).toBeUndefined();
      expect(app.store.getSession(t1WorkerSessionId)).toBeUndefined();
      expect(app.sessionTasks.getTree('work_session', s1.id).summary.total).toBe(0);
      expect(app.workSessionRunner.isRunning(s1.id)).toBe(false);
      // Single-active Main session MUST remain intact!
      expect(app.store.getSession(mainSessionId)).toBeDefined();
      // SQLite foreign key integrity check must be spotless
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(bridge.closedSessions).toContain(t1WorkerSessionId);

      // Approve S-2 and finish its turn cleanly — completely unaffected by S-1's archive/deletion
      term.sendInput('y');
      siblingGate.resolve('HOST-B 清理完成');
      await app.workSessionRunner.waitForSessions(['S-2']);
      expect(app.workSessions.getWorkSession('S-2').status).toBe('waiting');

      // Feed must NOT contain any ghost failure error notice for archived S-1
      const feedPlain = stripAnsi(ctrl.feed.render(100).join('\n'));
      expect(feedPlain).toContain('Archived S-1');
      expect(feedPlain).not.toContain('Background session S-1 failed');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports archive & delete confirmation in Right Session Sidebar and Mission Board, plus $session cancel, rename & prune', async () => {
    const dir = await makeTempDir('orc-s25-ui-mgmt-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const s1 = app.workSessions.createWorkSession({ title: 'Alpha session', goal: 'Alpha', style: 'sage' });
      const s2 = app.workSessions.createWorkSession({ title: 'Beta session', goal: 'Beta', style: 'sage' });
      const s3 = app.workSessions.createWorkSession({ title: 'Gamma session', goal: 'Gamma', style: 'sage' });
      const s4 = app.workSessions.createWorkSession({ title: 'Delta failed', goal: 'Delta', style: 'sage' });

      app.workSessions.completeWorkSession(s3.id, { verificationSummary: 'done' });
      app.workSessions.transitionWorkSession(s4.id, 'failed', { reason: 'boom' });

      const term = new MemoryTerminal(130, 32);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // 1. Right Session Sidebar: focus with Ctrl+R, move from pinned MAIN down to first WorkSession;
      //    'x' is blocked (anti-misdelete), 'a' archives safely!
      term.sendInput('\x12');
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('j'); // move from pinned MAIN row onto first WorkSession
      const firstSelected = ctrl.taskSidebar.getSelectedSession()!.session.code;
      term.sendInput('x');
      const blockedSidebar = stripAnsi(ctrl.taskSidebar.render(42, 20).join('\n'));
      expect(blockedSidebar).toContain(t('tui.sidebar.deleteBlockedHint').slice(0, 10));
      expect(app.store.getWorkSessionByRef(firstSelected)).toBeDefined();
      expect(app.store.getWorkSessionByRef(firstSelected)?.archivedAt).toBeUndefined();

      // Press 'a' -> opens archive confirmation dialog; pressing 'y' archives selected session safely
      term.sendInput('a');
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      expect(app.store.getWorkSessionByRef(firstSelected)?.archivedAt).toBeUndefined();
      term.sendInput('y');
      expect(ctrl.isArchiveConfirmOpen()).toBe(false);
      expect(app.store.getWorkSessionByRef(firstSelected)?.archivedAt).toBeDefined();
      expect(ctrl.taskSidebar.getOrderedSessions().some((r) => r.session.code === firstSelected)).toBe(false);
      expect(ctrl.isTaskSidebarFocused()).toBe(false);

      // Check full frame width safety across 130 & 84 cols
      for (const w of [130, 84]) {
        for (const line of ctrl.tui.render(w)) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(w);
        }
      }

      // 2. Mission Board Sessions tab: 'x' is blocked, 'a' archives; 3.Archive tab allows 2-step delete confirmation!
      await ctrl.handleSubmit('$board sessions');
      expect(capturedBoard).toBeDefined();
      const boardBefore = app.workSessions.listWorkSessions('personal');
      const boardTopCode = boardBefore[0]!.code;

      capturedBoard!.handleInput('x');
      const blockedBoard = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(blockedBoard).toContain('3.Archive');
      expect(app.store.getWorkSessionByRef(boardTopCode)).toBeDefined();

      capturedBoard!.handleInput('a');
      expect(capturedBoard!.getConfirmArchiveCode()).toBe(boardTopCode);
      expect(app.store.getWorkSessionByRef(boardTopCode)?.archivedAt).toBeUndefined();
      capturedBoard!.handleInput('y');
      expect(app.store.getWorkSessionByRef(boardTopCode)?.archivedAt).toBeDefined();

      // Switch to 3.Archive tab -> move to first archived session row -> 'x' arms confirmation, 'n' cancels, 'x'+'y' deletes!
      capturedBoard!.handleInput('3');
      expect(capturedBoard!.getActiveTab()).toBe('archive');
      capturedBoard!.handleInput('j'); // move from date header to first archived session row
      const archiveRows = capturedBoard!.getArchivedRows();
      const targetArchiveRow = archiveRows[1]!;
      expect(targetArchiveRow.kind).toBe('session');
      const delCode = targetArchiveRow.kind === 'session' ? targetArchiveRow.row.session.code : '';

      capturedBoard!.handleInput('x');
      const armedArchive = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(armedArchive).toContain(delCode);

      capturedBoard!.handleInput('n');
      expect(ctrl.tui.hasOverlay()).toBe(true); // Board stayed open!
      expect(app.store.getWorkSessionByRef(delCode)).toBeDefined();

      capturedBoard!.handleInput('x');
      capturedBoard!.handleInput('y');
      expect(app.store.getWorkSessionByRef(delCode)).toBeUndefined();
      capturedBoard!.handleInput('\x1b'); // close Board
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // 3. $session rename, $session cancel & TUI $session prune guard + service pruneClosedSessions on archived only
      const remaining = app.workSessions.listWorkSessions('personal');
      const openOne = remaining.find((s) => s.status === 'active') ?? app.workSessions.createWorkSession({
        title: 'Fresh open session',
        goal: 'test',
        style: 'sage',
      });
      await ctrl.handleSubmit(`$session rename ${openOne.code} Renamed Open Session`);
      expect(app.workSessions.getWorkSession(openOne.code).title).toBe('Renamed Open Session');
      expect(app.store.getSession(openOne.transcriptSessionId)?.title).toBe(
        `[${openOne.code}] Renamed Open Session`,
      );

      await ctrl.handleSubmit('$session cancel Renamed Open');
      expect(app.workSessions.getWorkSession(openOne.code).status).toBe('cancelled');

      // Ensure done, failed, and open sessions exist
      const cSession = app.workSessions.createWorkSession({ title: 'Will complete', goal: 'x', style: 'sage' });
      app.workSessions.completeWorkSession(cSession.id, { verificationSummary: 'ok' });
      const fSession = app.workSessions.createWorkSession({ title: 'Will fail', goal: 'y', style: 'sage' });
      app.workSessions.transitionWorkSession(fSession.id, 'failed', { reason: 'err' });
      const keepSession = app.workSessions.createWorkSession({ title: 'Keep open', goal: 'z', style: 'sage' });

      // TUI `$session prune` is blocked (anti-misdelete) and removes nothing
      await ctrl.handleSubmit('$session prune');
      expect(app.store.getWorkSessionByRef(cSession.code)).toBeDefined();
      expect(app.store.getWorkSessionByRef(openOne.code)).toBeDefined();

      // Archive cSession, openOne, fSession; service pruneClosedSessions only deletes archived closed sessions
      app.workSessionRunner.archiveSession(cSession.id);
      app.workSessionRunner.archiveSession(openOne.id);
      app.workSessionRunner.archiveSession(fSession.id);

      app.workSessionRunner.pruneClosedSessions({ domainSlug: 'personal' });
      expect(app.store.getWorkSessionByRef(cSession.code)).toBeUndefined();
      expect(app.store.getWorkSessionByRef(openOne.code)).toBeUndefined();
      expect(app.store.getWorkSessionByRef(fSession.code)).toBeDefined();
      expect(app.store.getWorkSessionByRef(keepSession.code)).toBeDefined();

      app.workSessionRunner.pruneClosedSessions({ domainSlug: 'personal', includeFailed: true });
      expect(app.store.getWorkSessionByRef(fSession.code)).toBeUndefined();
      expect(app.store.getWorkSessionByRef(keepSession.code)).toBeDefined();

      expect(s1.code).toBe('S-1');
      expect(s2.code).toBe('S-2');
      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('exposes CLI subcommands (rm/cancel/rename/prune/list --query/show <fuzzy>), plain REPL fuzzy commands, and work-sessions plugin archive tool', async () => {
    const dir = await makeTempDir('orc-s25-cli-repl-');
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

      await cli.parseAsync(['node', 'orc', 'session', 'new', '梳理 Redis 集群方案', '--style', 'sage', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'new', '修复支付超时重试', '--style', 'sage', '--json']);
      stdoutChunks.length = 0;

      // `orc session list --query redis --json`
      await cli.parseAsync(['node', 'orc', 'session', 'list', '--query', 'redis', '--json']);
      const listJson = JSON.parse(stdoutChunks.join('')) as { sessions: Array<{ code: string; title: string }> };
      expect(listJson.sessions.map((s) => s.code)).toEqual(['S-1']);

      // `orc session show 支付 --json` (fuzzy show!)
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'show', '支付', '--json']);
      const showJson = JSON.parse(stdoutChunks.join('')) as { session: { code: string } };
      expect(showJson.session.code).toBe('S-2');

      // `orc session rename redis "Redis 迁移方案" --json`
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'rename', 'redis', 'Redis 迁移方案', '--json']);
      const renameJson = JSON.parse(stdoutChunks.join('')) as { code: string; title: string };
      expect(renameJson.title).toBe('Redis 迁移方案');

      // `orc session cancel 支付 --reason "duplicate" --json`
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'cancel', '支付', '--reason', 'duplicate', '--json']);
      const cancelJson = JSON.parse(stdoutChunks.join('')) as { code: string; status: string };
      expect(cancelJson.status).toBe('cancelled');

      // `orc session prune --json` only deletes archived closed sessions -> unarchived S-2 is NOT deleted yet!
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'prune', '--json']);
      const pruneBeforeArchive = JSON.parse(stdoutChunks.join('')) as { count: number };
      expect(pruneBeforeArchive.count).toBe(0);

      // Archive S-2 first, then `orc session prune --json` deletes archived cancelled S-2, keeps active S-1
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'archive', '支付', '--json']);
      expect((JSON.parse(stdoutChunks.join('')) as { archivedAt?: string }).archivedAt).toBeDefined();

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'prune', '--json']);
      const pruneJson = JSON.parse(stdoutChunks.join('')) as { count: number; deleted: Array<{ code: string }> };
      expect(pruneJson.count).toBe(1);
      expect(pruneJson.deleted[0]?.code).toBe('S-2');

      // `orc session rm S-1 --yes` rejects unarchived S-1; archiving first then deleting by exact code + --yes succeeds!
      await expect(
        cli.parseAsync(['node', 'orc', 'session', 'rm', 'S-1', '--yes', '--json']),
      ).rejects.toThrow(/Archive it first/u);

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'archive', '迁移', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'rm', 'S-1', '--yes', '--json']);
      const rmJson = JSON.parse(stdoutChunks.join('')) as { session: { code: string } };
      expect(rmJson.session.code).toBe('S-1');

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'list', '--include-archived', '--json']);
      const emptyJson = JSON.parse(stdoutChunks.join('')) as { sessions: unknown[] };
      expect(emptyJson.sessions).toHaveLength(0);
    } finally {
      process.stdout.write = origWrite;
    }

    // 2. Plain REPL `$session use <fuzzy>`, `$session archive` & `$session rm <exact>` + work-sessions plugin `session_archive`
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('CALL_ARCHIVE_TOOL')) {
        const archiveTool = (req.extraTools ?? []).find((t) => t.name === 'session_archive');
        expect(archiveTool).toBeDefined();
        const archRes = await archiveTool!.execute(
          { sessionRef: '插件目标' },
          { runId: 'r_archive', sessionId: req.sessionId, signal: new AbortController().signal },
        );
        expect(archRes.isError).toBe(false);
        return { text: `Archived via tool: ${archRes.content}` };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvider(app);
      const replTarget = app.workSessions.createWorkSession({
        title: 'REPL 模糊切换目标',
        goal: 'Test REPL fuzzy use and rm',
        style: 'sage',
      });
      const pluginTarget = app.workSessions.createWorkSession({
        title: '插件目标工作会话',
        goal: 'Test session_archive tool',
        style: 'sage',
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
        input.write('$session use 模糊切换\n');
        await waitTick();
        input.write('$session archive\n');
        await waitTick();
        input.write('y\n');
        await waitTick();
        input.write(`$session rm ${replTarget.code}\n`);
        await waitTick();
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const replPlain = stripAnsi(replOut.join(''));
      expect(replPlain).toContain(`Switched to session ${replTarget.code}`);
      expect(replPlain).toContain(`Archived session ${replTarget.code}`);
      expect(replPlain).toContain(`Deleted session ${replTarget.code}`);
      expect(app.store.getWorkSessionByRef(replTarget.code)).toBeUndefined();

      // Unarchived pluginTarget cannot be deleted directly; plugin `session_archive` archives it cleanly, then delete succeeds
      expect(() => app.workSessions.deleteWorkSession(pluginTarget.id)).toThrow(/Archive it first/u);
      const mainSes = app.chat.getOrCreateMainSession(app.domains.resolve('personal'), dir);
      await app.chat.sendMessage({
        sessionId: mainSes.id,
        agentMode: 'main',
        input: 'CALL_ARCHIVE_TOOL',
      });
      expect(app.store.getWorkSessionByRef(pluginTarget.code)?.archivedAt).toBeDefined();
      app.workSessions.deleteWorkSession(pluginTarget.id);
      expect(app.store.getWorkSessionByRef(pluginTarget.code)).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

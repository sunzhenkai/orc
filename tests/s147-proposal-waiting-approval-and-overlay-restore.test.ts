import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { inspectWorkSessionRunningState } from '../src/app/archive-guard.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  formatSessionTaskTreeLines,
  sessionTaskStatusIcon,
} from '../src/app/session-task-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { selectVisibleTaskRowIndices } from '../src/cli/tui/components/mission-strip.js';
import { resolveCurrentTaskAnchorIndex } from '../src/cli/tui/components/task-sidebar.js';
import { formatSessionTaskStatusIcon } from '../src/cli/tui/task-status-icons.js';
import { getActiveLocale, setActiveLocale, type Locale } from '../src/domain/i18n.js';
import {
  buildSessionTaskTree,
  isPendingWorkerProposal,
  isTaskActivelyExecuting,
  isTaskWaitingUserApproval,
} from '../src/domain/session-task-tree.js';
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

async function withLocale<T>(locale: Locale, fn: () => Promise<T> | T): Promise<T> {
  const prev = getActiveLocale();
  setActiveLocale(locale);
  try {
    return await fn();
  } finally {
    setActiveLocale(prev);
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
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

describe('S-147: Worker proposal waiting_approval isolation & ApprovalCard overlay restoration', () => {
  it('isolates pending worker proposals from human waiting_approval across MissionStrip, ComposerDock, TaskSidebar, BoardOverlay, archive-guard, and listWorkers', async () => {
    const dir = await makeTempDir('orc-s147-proposal-ui-');
    const runGate = new Deferred<string>();
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('HOLD_BG_PROPOSAL')) {
        return { text: await runGate.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);

      // 0. Domain predicates and icon helpers
      expect(isPendingWorkerProposal({ taskKind: 'proposal', status: 'waiting_approval' })).toBe(true);
      expect(isPendingWorkerProposal({ taskKind: 'task', status: 'waiting_approval' })).toBe(false);
      expect(isTaskWaitingUserApproval({ taskKind: 'proposal', status: 'waiting_approval' })).toBe(false);
      expect(isTaskWaitingUserApproval({ taskKind: 'task', status: 'waiting_approval' })).toBe(true);
      expect(isTaskActivelyExecuting({ taskKind: 'proposal', status: 'waiting_approval' })).toBe(false);
      expect(isTaskActivelyExecuting({ taskKind: 'task', status: 'waiting_approval' })).toBe(true);
      expect(isTaskActivelyExecuting({ taskKind: 'task', status: 'in_progress' })).toBe(true);

      expect(stripAnsi(formatSessionTaskStatusIcon('waiting_approval', 0, { taskKind: 'proposal' }))).toBe('◇');
      expect(stripAnsi(formatSessionTaskStatusIcon('waiting_approval', 0, { taskKind: 'task' }))).toBe('▲');
      expect(sessionTaskStatusIcon('waiting_approval', 'proposal')).toBe('◇');
      expect(sessionTaskStatusIcon('waiting_approval', 'task')).toBe('◷');

      // 1. Idle session with ONLY an unapproved worker proposal -> NOT running, NOT waiting approval, NOT in listWorkers
      const idleSession = app.workSessions.createWorkSession({
        title: 'Idle session with worker proposal',
        goal: 'Verify archive guard and workers',
        style: 'sage',
      });
      const doneParent = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: idleSession.id,
        key: 'VERIFY-LIVE',
        title: 'Verify live checks',
        roleId: 'reviewer',
        status: 'done',
      });
      app.sessionTasks.proposeDynamicTask(idleSession.code, {
        title: '修复 orc_config_sync.sh 同步顺序',
        objective: 'Fix config sync ordering',
        roleId: 'fixer',
        proposedByTaskRef: doneParent.key!,
      });

      const idleRunning = inspectWorkSessionRunningState(app, idleSession);
      expect(idleRunning.isRunning).toBe(false);
      expect(idleRunning.runningTaskCount).toBe(0);
      expect(idleRunning.waitingApproval).toBe(false);

      const idleWorkers = app.sessionTasks.listWorkers({ sessionRef: idleSession.code });
      expect(idleWorkers.map((w) => w.taskKey)).toEqual(['VERIFY-LIVE']);

      const textTree = formatSessionTaskTreeLines(
        app.sessionTasks.getTree('work_session', idleSession.id).roots,
      ).join('\n');
      expect(textTree).toContain('◇ 修复 orc_config_sync.sh 同步顺序');
      expect(textTree).not.toContain('◷ 修复 orc_config_sync.sh 同步顺序');

      // 2. Live running background session (like S-144) with an in_progress task AND an unapproved worker proposal
      const handle = app.workSessionRunner.dispatchTurn({
        title: 'S-144 live proposal reproduction',
        goal: 'HOLD_BG_PROPOSAL',
        input: 'HOLD_BG_PROPOSAL',
        style: 'sage',
      });
      await waitFor(() => app.workSessionRunner.isRunning(handle.session.id));

      const revTask = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: handle.session.id,
        key: 'REV-CHANGES',
        title: 'Review changes',
        roleId: 'reviewer',
        status: 'in_progress',
      });
      app.sessionTasks.proposeDynamicTask(handle.session.code, {
        title: '修复脚本配置同步',
        objective: 'Follow-up fix proposed by worker',
        roleId: 'fixer',
        proposedByTaskRef: revTask.key!,
      });

      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      let lastSidebarState: Parameters<typeof ctrl.taskSidebar.update>[0] | undefined;
      const origSidebarUpdate = ctrl.taskSidebar.update.bind(ctrl.taskSidebar);
      ctrl.taskSidebar.update = ((next) => {
        lastSidebarState = next;
        return origSidebarUpdate(next);
      }) as typeof ctrl.taskSidebar.update;
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      await ctrl.handleSubmit(`$session use ${handle.session.code}`);
      ctrl.refreshUi();

      await withLocale('en-US', async () => {
        const stripPlain = stripAnsi(ctrl!.missionStrip.render(120).join('\n'));
        const stripHeader = stripPlain.split('\n')[0]!;
        const composerPlain = stripAnsi(ctrl!.composer.render(120).join('\n'));
        const sidebarPlain = stripAnsi(ctrl!.taskSidebar.render(50).join('\n'));

        // Session header & footer MUST NOT show waiting approval alert
        expect(stripHeader).not.toContain('▲');
        expect(stripPlain).not.toContain('waiting approval');
        expect(composerPlain).not.toContain('▲');
        expect(composerPlain).not.toContain('waiting approval');

        // Proposal row renders diamond icon + ?prop + Sage review
        expect(stripPlain).toContain('◇');
        expect(stripPlain).toContain('?prop');
        expect(stripPlain).toContain('Sage review');

        // Sidebar does not emit waiting approval alert for proposal or fake active @fixer role
        expect(sidebarPlain).not.toContain('▲');
        expect(sidebarPlain).not.toContain('waiting approval');
        expect(sidebarPlain).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+@fixer/u);
        expect(sidebarPlain).toContain('◇');
        expect(sidebarPlain).toContain('?prop');
        const liveMeta = lastSidebarState?.liveByWorkSessionId?.get(handle.session.id);
        expect(liveMeta?.waitingApproval).toBe(false);
        expect(liveMeta?.activeRoles?.some((r) => r.roleId === 'fixer')).toBe(false);
        expect(liveMeta?.runningTasksById?.has(revTask.id)).toBe(true);
        expect(liveMeta?.runningTasksById?.size).toBe(1);
      });

      await withLocale('zh-CN', async () => {
        const stripPlainZh = stripAnsi(ctrl!.missionStrip.render(120).join('\n'));
        const sidebarPlainZh = stripAnsi(ctrl!.taskSidebar.render(50).join('\n'));
        expect(stripPlainZh).toContain('待编排审核');
        expect(stripPlainZh).not.toContain('待审批');
        expect(stripPlainZh).not.toContain('等待审批');
        expect(sidebarPlainZh).not.toContain('▲');
      });

      // BoardOverlay: Tasks & Workers tab shows ◇ + ?prop; idle session with proposal is NOT treated as running
      await ctrl.handleSubmit('$board tasks');
      expect(capturedBoard).toBeDefined();
      const boardTasksPlain = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(boardTasksPlain).toContain('◇');
      expect(boardTasksPlain).toContain('?prop');
      expect(boardTasksPlain).not.toContain('▲');
      capturedBoard!.handleInput('\x1b');

      // Archive confirm for idleSession (which only has a pending proposal) MUST be non-danger
      await ctrl.handleSubmit(`$session archive ${idleSession.code}`);
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      expect(ctrl.getArchiveConfirmDialog()!.isDanger()).toBe(false);
      term.sendInput('\x1b');

      // Compact MissionStrip 6-row budget: proposals MUST NOT evict in_progress tasks,
      // yet still rank above historical done tasks when slots remain
      const budgetSession = app.workSessions.createWorkSession({
        title: 'Compact budget test',
        goal: 'Priority ordering',
        style: 'sage',
      });
      for (let i = 1; i <= 2; i += 1) {
        app.store.createSessionTask({
          scopeType: 'work_session',
          scopeId: budgetSession.id,
          key: `D${i}`,
          title: `Done task ${i}`,
          status: 'done',
        });
      }
      const p1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: budgetSession.id,
        taskKind: 'proposal',
        origin: 'worker_proposed',
        title: 'Proposed task A',
        status: 'waiting_approval',
      });
      const p2 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: budgetSession.id,
        taskKind: 'proposal',
        origin: 'worker_proposed',
        title: 'Proposed task B',
        status: 'waiting_approval',
      });
      const activeIds: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const t = app.store.createSessionTask({
          scopeType: 'work_session',
          scopeId: budgetSession.id,
          key: `A${i}`,
          title: `Active task ${i}`,
          status: 'in_progress',
        });
        activeIds.push(t.id);
      }

      const fullTree = buildSessionTaskTree(
        app.store.listSessionTasks('work_session', budgetSession.id),
      );
      const sel6 = selectVisibleTaskRowIndices(fullTree, 6);
      const selectedIds6 = sel6.selectedIndices.map((idx) => sel6.flat[idx]!.node.id);
      expect(selectedIds6).toEqual(activeIds);
      expect(selectedIds6).not.toContain(p1.id);
      expect(selectedIds6).not.toContain(p2.id);

      // When only 2 active tasks exist (4 spare slots), proposals beat historical done tasks
      const sel8 = selectVisibleTaskRowIndices(fullTree, 8);
      const selectedIds8 = sel8.selectedIndices.map((idx) => sel8.flat[idx]!.node.id);
      expect(selectedIds8).toContain(p1.id);
      expect(selectedIds8).toContain(p2.id);

      // Sidebar anchor: prefers real in_progress over proposal; falls back to proposal when others done
      const sidebarItems = sel6.flat.map((e) => ({ node: e.node }));
      const anchorWithActive = resolveCurrentTaskAnchorIndex(sidebarItems);
      expect(sidebarItems[anchorWithActive]!.node.id).toBe(activeIds[0]);

      const donePlusProposalTree = buildSessionTaskTree(
        app.store.listSessionTasks('work_session', idleSession.id),
      );
      const idleFlat = selectVisibleTaskRowIndices(donePlusProposalTree, 10).flat.map((e) => ({
        node: e.node,
      }));
      const anchorOnlyProposal = resolveCurrentTaskAnchorIndex(idleFlat);
      expect(idleFlat[anchorOnlyProposal]!.node.taskKind).toBe('proposal');

      runGate.resolve('done');
      await handle.promise.catch(() => {});
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('preserves pending worker proposals during recoverStaleRuns and resetTasksForUserResume while resetting real waiting_approval tasks', async () => {
    const dir = await makeTempDir('orc-s147-recovery-');
    const dbPath = path.join(dir, 'orc.db');
    const app1 = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(),
      staleLeaseTtlMs: 1_000,
    });

    let wsId: string;
    let wsCode: string;
    let inProgressId: string;
    let humanApprovalId: string;
    let proposalId: string;

    try {
      seedProvider(app1);
      const ws = app1.workSessions.createWorkSession({
        title: 'Crash recovery proposal test',
        goal: 'Keep proposals intact',
        style: 'sage',
      });
      wsId = ws.id;
      wsCode = ws.code;

      const t1 = app1.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'T1',
        title: 'In progress worker',
        status: 'in_progress',
      });
      const t2 = app1.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'T2',
        title: 'Human approval worker',
        status: 'waiting_approval',
      });
      const prop = app1.sessionTasks.proposeDynamicTask(ws.code, {
        title: 'Follow-up proposal',
        objective: 'Should survive recovery & resume',
        roleId: 'fixer',
        proposedByTaskRef: 'T1',
      });

      inProgressId = t1.id;
      humanApprovalId = t2.id;
      proposalId = prop.id;

      // Simulate crashed previous process holding a stale lease (dead PID + expired heartbeat)
      app1.store.db
        .prepare(
          'UPDATE work_sessions SET owner_pid = ?, owner_token = ?, heartbeat_at = ? WHERE id = ?',
        )
        .run(
          99_999_999,
          'crashed-proc-token',
          new Date(Date.now() - 120_000).toISOString(),
          ws.id,
        );
    } finally {
      await app1.close();
    }

    // 1. Fresh process startup recovery (`recoverStaleRuns`)
    const app2 = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(),
      staleLeaseTtlMs: 1_000,
    });
    try {
      const recovered = app2.recoverStaleRuns();
      expect(recovered.recoveredWorkSessionIds).toContain(wsId);
      expect(recovered.recoveredTaskCount).toBe(2);

      const byId = new Map(
        app2.store.listSessionTasks('work_session', wsId).map((t) => [t.id, t]),
      );
      expect(byId.get(inProgressId)!.status).toBe('pending');
      expect(byId.get(humanApprovalId)!.status).toBe('pending');
      expect(byId.get(proposalId)!.status).toBe('waiting_approval');
      expect(byId.get(proposalId)!.taskKind).toBe('proposal');

      // 2. Explicit user resume (`resetTasksForUserResume`)
      app2.store.updateSessionTask(inProgressId, { status: 'in_progress' });
      app2.store.updateSessionTask(humanApprovalId, { status: 'waiting_approval' });
      const changed = app2.sessionTasks.resetTasksForUserResume(wsId);
      expect(changed).toBe(2);

      const byIdAfterResume = new Map(
        app2.store.listSessionTasks('work_session', wsId).map((t) => [t.id, t]),
      );
      expect(byIdAfterResume.get(inProgressId)!.status).toBe('pending');
      expect(byIdAfterResume.get(humanApprovalId)!.status).toBe('pending');
      expect(byIdAfterResume.get(proposalId)!.status).toBe('waiting_approval');

      // Proposal remains adoptable afterwards
      const adopted = app2.sessionTasks.adoptTaskProposal(wsCode, proposalId, {
        action: 'adopt',
        key: 'T3',
      });
      expect(adopted.task.taskKind).toBe('task');
      expect(adopted.task.status).toBe('pending');
      expect(adopted.task.key).toBe('T3');
    } finally {
      await app2.close();
    }
  });

  it('auto-restores hidden ApprovalCard after closing any replacing overlay, prevents reentrant pump on overlay swap, and avoids closing unrelated overlays on approval cancel', async () => {
    const dir = await makeTempDir('orc-s147-overlay-approval-');
    const gateA = new Deferred<string>();
    const gateB = new Deferred<string>();
    const gateC = new Deferred<string>();
    let permResultC: string | undefined;
    let askedCount = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('ASK_PERM_A') && req.onAskPermission) {
        askedCount += 1;
        await req.onAskPermission(
          {
            requestId: 'req_a',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'echo A',
            input: { command: 'echo A' },
          },
          'execute',
        );
        return { text: await gateA.promise };
      }
      if (req.input.includes('ASK_PERM_B') && req.onAskPermission) {
        askedCount += 1;
        await req.onAskPermission(
          {
            requestId: 'req_b',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'echo B',
            input: { command: 'echo B' },
          },
          'execute',
        );
        return { text: await gateB.promise };
      }
      if (req.input.includes('ASK_PERM_C') && req.onAskPermission) {
        askedCount += 1;
        const decision = await req.onAskPermission(
          {
            requestId: 'req_c',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'echo C',
            input: { command: 'echo C' },
          },
          'execute',
        );
        permResultC = decision;
        return { text: await gateC.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });

      let approvalShows = 0;
      let boardShows = 0;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) approvalShows += 1;
        if (comp instanceof BoardOverlayComponent) boardShows += 1;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // (a) ApprovalCard opens -> user opens BoardOverlay (replacing ApprovalCard) -> closes BoardOverlay -> ApprovalCard MUST auto-restore
      await ctrl.handleSubmit('ASK_PERM_A');
      await waitFor(() => askedCount === 1 && approvalShows === 1);
      expect(ctrl.getPendingApprovalCount()).toBe(1);

      await ctrl.handleSubmit('$board sessions');
      expect(boardShows).toBe(1);
      expect(ctrl.tui.hasOverlay()).toBe(true);
      // Close BoardOverlay via Esc -> ApprovalCard auto-restores!
      term.sendInput('\x1b');
      expect(approvalShows).toBe(2);
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(ctrl.getPendingApprovalCount()).toBe(1);

      // Approve A and let S-1 finish
      term.sendInput('y');
      gateA.resolve('done A');
      await app.workSessionRunner.waitForSessions(['S-1']);
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // (b) InboxOverlay is open & approvalQueue receives a request -> replacing Inbox with BoardOverlay
      //     MUST NOT reentrantly pump ApprovalCard underneath; closing BoardOverlay then shows ApprovalCard
      const domain = app.domains.resolve('personal');
      const handoffWs = app.workSessions.createWorkSession({
        title: 'Inbox item host',
        goal: 'Provide inbox entry',
        style: 'sage',
      });
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: handoffWs.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'Handoff ready',
        summaryMarkdown: 'Ready for disposition',
        summarySource: 'heuristic',
      });

      term.sendInput('\x0e'); // open InboxOverlay
      expect(ctrl.isInboxOverlayOpen()).toBe(true);

      const approvalShowsBeforeSwap = approvalShows;
      const runB = app.workSessionRunner.dispatchTurn({
        title: 'Queued approval B',
        goal: 'ASK_PERM_B',
        input: 'ASK_PERM_B',
        style: 'sage',
      });
      await waitFor(() => askedCount === 2 && ctrl!.getPendingApprovalCount() === 1);
      // Still queued behind InboxOverlay — no ApprovalCard popped yet
      expect(approvalShows).toBe(approvalShowsBeforeSwap);

      // Replace InboxOverlay with BoardOverlay via openOverlay -> MUST NOT leak ApprovalCard onto stack
      await ctrl.handleSubmit('$board sessions');
      expect(ctrl.isInboxOverlayOpen()).toBe(false);
      expect(boardShows).toBe(2);
      expect(approvalShows).toBe(approvalShowsBeforeSwap);

      // Closing BoardOverlay now pumps the queued ApprovalCard for B
      term.sendInput('\x1b');
      expect(approvalShows).toBe(approvalShowsBeforeSwap + 1);
      expect(ctrl.tui.hasOverlay()).toBe(true);

      term.sendInput('y');
      gateB.resolve('done B');
      await runB.promise;
      expect(ctrl.getPendingApprovalCount()).toBe(0);

      // (c) ApprovalCard for C is open -> replaced by BoardOverlay -> cancelling C's pending approvals
      //     MUST NOT close BoardOverlay and MUST clear runner waitingApproval
      const runC = app.workSessionRunner.dispatchTurn({
        title: 'Cancelled hidden approval C',
        goal: 'ASK_PERM_C',
        input: 'ASK_PERM_C',
        style: 'sage',
      });
      await waitFor(() => askedCount === 3 && approvalShows === approvalShowsBeforeSwap + 2);
      expect(app.workSessionRunner.getLiveView(runC.session.id)?.waitingApproval).toBe(true);

      await ctrl.handleSubmit('$board sessions');
      expect(boardShows).toBe(3);
      expect(ctrl.tui.hasOverlay()).toBe(true);

      // Trigger pause on C while BoardOverlay is in the foreground (simulating background session pause/cancel)
      app.workSessionRunner.pauseOrCancelSession(runC.session.code, 'Paused while board is open');
      await waitFor(() => permResultC === 'deny');

      // BoardOverlay MUST STILL BE OPEN (not accidentally closed by cancelPendingApprovalsForWorkSession!)
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(app.workSessionRunner.getLiveView(runC.session.id)?.waitingApproval ?? false).toBe(false);

      // Closing BoardOverlay afterwards MUST NOT resurrect the cancelled ApprovalCard
      const showsBeforeFinalClose = approvalShows;
      term.sendInput('\x1b');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(approvalShows).toBe(showsBeforeFinalClose);

      gateC.resolve('done C');
      await runC.promise.catch(() => {});
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

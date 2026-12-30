import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessRunResult } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  TaskSidebarComponent,
  type SessionSidebarDurationMeta,
  type SessionSidebarLiveMeta,
  type TaskSidebarState,
} from '../src/cli/tui/components/task-sidebar.js';
import { buildSessionTaskTree } from '../src/domain/session-task-tree.js';
import type { SessionTask, WorkSession } from '../src/domain/types.js';

const ANSI_RUNNING_GREEN = '\x1b[38;2;74;222;128m';
const ANSI_STUCK_ORANGE = '\x1b[38;2;251;146;60m';

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/gu, '');
}

async function withColorEnv<T>(fn: () => T | Promise<T>): Promise<T> {
  const prevNoColor = process.env['NO_COLOR'];
  const prevTerm = process.env['TERM'];
  delete process.env['NO_COLOR'];
  process.env['TERM'] = 'xterm-256color';
  try {
    return await fn();
  } finally {
    if (prevNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = prevNoColor;
    if (prevTerm === undefined) delete process.env['TERM'];
    else process.env['TERM'] = prevTerm;
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  constructor() {
    this.promise = new Promise<T>((res) => {
      this.resolve = res;
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

class MemoryTerminal implements Terminal {
  columns = 130;
  rows = 36;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

class FakeBridge implements AgentExecutionPort {
  constructor(
    private readonly handler?: (req: ExecuteAgentRequest) => Promise<{ text: string }>,
  ) {}
  listDescriptors = () => [];
  discoverLocalAcpAgents = async () => [];
  probe = async () => ({ kind: 'native' as const, ok: true, message: 'ok' });
  probeAcpModels = async () => ({ availableModels: [], source: 'none' as const });
  execute = async (req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> => {
    const out = this.handler ? await this.handler(req) : { text: `ok: ${req.input}` };
    const result: HarnessRunResult = {
      runId: `run_${Math.random().toString(36).slice(2, 8)}`,
      text: out.text,
      stopReason: 'completed',
      messages: [],
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, turns: 1 },
    };
    return { result, warnings: [] };
  };
  closeSession = async () => {};
  closeAll = async () => {};
}

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

function makeTempDir(prefix = 'orc-s192-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvider(app: OrcApp, cwd: string): void {
  app.agents.addProvider({
    id: 'openai',
    kind: 'openai-compatible',
    name: 'OpenAI',
    baseUrl: 'https://fake.local/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
    apiKey: 'sk-test-fake',
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
  app.domains.update('default', { defaultCwd: cwd });
}

function makeFakeWorkSession(overrides: Partial<WorkSession>): WorkSession {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? 'wses_1',
    domainId: overrides.domainId ?? 'dom_1',
    code: overrides.code ?? 'S-1',
    title: overrides.title ?? 'Sample session',
    goal: overrides.goal ?? 'Sample goal',
    status: overrides.status ?? 'active',
    cwd: overrides.cwd ?? '/tmp',
    transcriptSessionId: overrides.transcriptSessionId ?? 'ses_1',
    activePlanVersion: overrides.activePlanVersion ?? null,
    autoCreated: overrides.autoCreated ?? false,
    policy: overrides.policy ?? {
      style: 'sage',
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'quick',
      maxConcurrentWorkers: 2,
    },
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...overrides,
  };
}

function makeFakeTask(overrides: Partial<SessionTask>): SessionTask {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? 'tsk_1',
    scopeType: 'work_session',
    scopeId: overrides.scopeId ?? 'wses_1',
    parentId: overrides.parentId ?? null,
    key: overrides.key ?? 'T1',
    position: overrides.position ?? 0,
    origin: overrides.origin ?? 'planned',
    taskKind: overrides.taskKind ?? 'task',
    title: overrides.title ?? 'Implement sidebar duration',
    objective: overrides.objective ?? 'Objective',
    acceptance: overrides.acceptance ?? null,
    roleId: overrides.roleId ?? 'fixer',
    status: overrides.status ?? 'in_progress',
    dependsOn: overrides.dependsOn ?? [],
    artifacts: overrides.artifacts ?? [],
    attempts: overrides.attempts ?? 1,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openControllers.length > 0) {
    openControllers.pop()!.stop();
  }
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S192 — Right sidebar default WorkSession total duration', () => {
  it('batch-aggregates duration summaries identically to single-session getWorkSessionDurationSummary', () => {
    const dir = makeTempDir('orc-s192-batch-');
    const dbPath = path.join(dir, 'orc.db');
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvider(app, dir);

    const wsA = app.workSessions.createWorkSession({
      title: 'Overlapping runs + delegation',
      goal: 'Batch duration test A',
      cwd: dir,
    });
    const wsB = app.workSessions.createWorkSession({
      title: 'Handoff fallback only',
      goal: 'Batch duration test B',
      cwd: dir,
    });
    const wsC = app.workSessions.createWorkSession({
      title: 'No execution history',
      goal: 'Batch duration test C',
      cwd: dir,
    });

    const run1 = app.store.createRun({
      sessionId: wsA.transcriptSessionId,
      workSessionId: wsA.id,
      harnessKind: 'native',
      agentRef: 'openai',
      model: 'gpt-4o',
    });
    app.store.finishRun(run1.id, { status: 'completed' });

    const dlg1 = app.store.createRoleDelegation({
      id: 'dlg_s192_1',
      domainId: wsA.domainId,
      workSessionId: wsA.id,
      roleId: 'reviewer',
      mode: 'background',
      prompt: 'Review',
      bindingLabel: 'native:openai@gpt-4o',
      status: 'completed',
    });

    const staleRun = app.store.createRun({
      sessionId: wsA.transcriptSessionId,
      workSessionId: wsA.id,
      harnessKind: 'native',
      agentRef: 'openai',
      model: 'gpt-4o',
    });

    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
        .run('2026-12-29T08:00:00.000Z', '2026-12-29T08:01:00.000Z', run1.id);
      rawDb
        .prepare('UPDATE role_delegations SET started_at = ?, finished_at = ? WHERE id = ?')
        .run('2026-12-29T08:00:30.000Z', '2026-12-29T08:01:45.000Z', dlg1.id);
      rawDb
        .prepare('UPDATE runs SET started_at = ?, finished_at = NULL WHERE id = ?')
        .run('2026-12-29T07:00:00.000Z', staleRun.id);
    } finally {
      rawDb.close();
    }

    // wsA also has a handoff, which must be ignored because finished intervals exist
    app.store.createSessionHandoff({
      domainId: wsA.domainId,
      workSessionId: wsA.id,
      workSessionStatus: wsA.status,
      outcome: 'done',
      headline: 'Done A',
      summaryMarkdown: 'Summary A',
      summarySource: 'heuristic',
      durationMs: 999_000,
    });

    // wsB has two handoffs and zero finished runs -> fallback sum = 75_000ms
    app.store.createSessionHandoff({
      domainId: wsB.domainId,
      workSessionId: wsB.id,
      workSessionStatus: wsB.status,
      outcome: 'awaiting_action',
      headline: 'Turn 1',
      summaryMarkdown: 'Summary B1',
      summarySource: 'heuristic',
      durationMs: 30_000,
    });
    app.store.createSessionHandoff({
      domainId: wsB.domainId,
      workSessionId: wsB.id,
      workSessionStatus: wsB.status,
      outcome: 'done',
      headline: 'Turn 2',
      summaryMarkdown: 'Summary B2',
      summarySource: 'heuristic',
      durationMs: 45_000,
    });

    const batchMap = app.workSessions.getWorkSessionsDurationSummaryMap([
      wsA.id,
      wsB.id,
      wsC.id,
      wsA.id,
    ]);

    expect(batchMap.get(wsA.id)).toEqual(app.workSessions.getWorkSessionDurationSummary(wsA.id));
    expect(batchMap.get(wsB.id)).toEqual(app.workSessions.getWorkSessionDurationSummary(wsB.id));
    expect(batchMap.get(wsC.id)).toEqual(app.workSessions.getWorkSessionDurationSummary(wsC.id));
    expect(batchMap.get(wsA.id)?.finishedIntervals).toHaveLength(1);
    expect(batchMap.get(wsB.id)?.fallbackCompletedDurationMs).toBe(75_000);
    expect(batchMap.get(wsC.id)).toEqual({
      finishedIntervals: [],
      fallbackCompletedDurationMs: 0,
    });
  });

  it('renders session total duration for running, stuck, and idle sessions while preserving task/role step durations and width safety', async () => {
    await withColorEnv(() => {
      const now = Date.now();
      const wsRun = makeFakeWorkSession({ id: 'wses_run', code: 'S-10', title: 'Running build', status: 'active' });
      const wsStuck = makeFakeWorkSession({ id: 'wses_stuck', code: 'S-9', title: 'Stuck deploy', status: 'active' });
      const wsWait = makeFakeWorkSession({ id: 'wses_wait', code: 'S-8', title: 'Waiting review', status: 'waiting' });
      const wsDone = makeFakeWorkSession({ id: 'wses_done', code: 'S-7', title: 'Finished work', status: 'done' });
      const wsFresh = makeFakeWorkSession({ id: 'wses_fresh', code: 'S-6', title: 'Fresh session', status: 'waiting' });

      const t1 = makeFakeTask({
        id: 'tsk_run_1',
        scopeId: wsRun.id,
        key: 'T1',
        title: 'Run step',
        roleId: 'fixer',
        status: 'in_progress',
      });
      const taskRoots = buildSessionTaskTree([t1]);

      const liveByWorkSessionId = new Map<string, SessionSidebarLiveMeta>([
        [
          wsRun.id,
          {
            // Current turn started 12s ago, while total session duration is 3m5s (185_000ms)
            startedAt: now - 12_000,
            activeToolName: 'run_command',
            activeRoles: [
              {
                roleId: 'oracle',
                label: '@oracle',
                startedAt: now - 15_000,
                source: 'delegation',
              },
            ],
            runningTasksById: new Map([
              [
                t1.id,
                {
                  roleId: 'fixer',
                  roleLabel: '@fixer',
                  startedAt: now - 8_000,
                },
              ],
            ]),
            waitingApproval: false,
            queuedCount: 0,
          },
        ],
        [
          wsStuck.id,
          {
            // Current stuck run started 2m5s ago, while total session duration is 7m5s (425_000ms)
            startedAt: now - 125_000,
            activeToolName: 'run_command',
            waitingApproval: false,
            suspectedStuck: true,
            stuckReason: 'run_command silent 2m5s',
            queuedCount: 0,
          },
        ],
      ]);

      const durationByWorkSessionId = new Map<string, SessionSidebarDurationMeta>([
        [wsRun.id, { totalDurationMs: 185_000, isLive: true }],
        [wsStuck.id, { totalDurationMs: 425_000, isLive: true }],
        [wsWait.id, { totalDurationMs: 135_000, isLive: false }],
        [wsDone.id, { totalDurationMs: 95_000, isLive: false }],
        [wsFresh.id, { totalDurationMs: 0, isLive: false }],
      ]);

      const sidebar = new TaskSidebarComponent(
        {
          domainSlug: 'default',
          main: { running: false, isActive: false },
          sessions: [
            { session: wsRun, completedTasks: 0, totalTasks: 1, taskTree: taskRoots, isActive: true },
            { session: wsStuck, completedTasks: 0, totalTasks: 0, isActive: false },
            { session: wsWait, completedTasks: 1, totalTasks: 2, isActive: false },
            { session: wsDone, completedTasks: 0, totalTasks: 0, isActive: false },
            { session: wsFresh, completedTasks: 0, totalTasks: 0, isActive: false },
          ],
          activeWorkSessionId: wsRun.id,
          currentPermissionMode: 'ask',
          busy: false,
          liveByWorkSessionId,
          durationByWorkSessionId,
          spinnerTick: 1,
        },
        () => {},
        () => {},
      );

      // Width safety across narrow, standard, and wide sidebar sizes
      for (const width of [24, 26, 32, 36, 48, 64]) {
        const rendered = sidebar.render(width, 20);
        for (const line of rendered) {
          expect(visibleWidth(line), `width=${width}`).toBeLessThanOrEqual(width);
        }
      }

      const wideLines = sidebar.render(56, 20);
      const findLine = (needle: string): string => {
        const found = wideLines.find((l) => stripAnsi(l).includes(needle));
        expect(found, `expected line containing ${needle}`).toBeDefined();
        return found!;
      };

      // 1. Running session row shows total duration (3m5s) in green, NOT single-run live.startedAt (12s)
      const runLineRaw = findLine('S-10');
      const runLinePlain = stripAnsi(runLineRaw);
      expect(runLinePlain).toContain('3m5s');
      expect(runLinePlain).not.toContain('12.0s');
      expect(runLineRaw).toContain(`${ANSI_RUNNING_GREEN}3m5s`);

      // 2. Child role row & child task row preserve their own step elapsed durations
      const oracleLinePlain = stripAnsi(findLine('@oracle'));
      expect(oracleLinePlain).toMatch(/15\.\ds/u);
      const taskLinePlain = stripAnsi(findLine('T1'));
      expect(taskLinePlain).toContain('@fixer');
      expect(taskLinePlain).toMatch(/8\.\ds/u);

      // 3. Suspected stuck session row shows total duration (7m5s) in orange with zero green leak,
      // while the stuck footer keeps the stuck run's own elapsed duration (2m5s)
      const stuckLineRaw = findLine('S-9');
      const stuckLinePlain = stripAnsi(stuckLineRaw);
      expect(stuckLinePlain).toContain('7m5s');
      expect(stuckLineRaw).toContain(`${ANSI_STUCK_ORANGE}7m5s`);
      expect(stuckLineRaw).not.toContain(ANSI_RUNNING_GREEN);

      const stuckFooterPlain = stripAnsi(findLine('run_command silent'));
      expect(stuckFooterPlain).toContain('2m5s');

      // 4. Waiting & done sessions display persisted total duration in non-running style (no green)
      const waitLineRaw = findLine('S-8');
      expect(stripAnsi(waitLineRaw)).toContain('1/2');
      expect(stripAnsi(waitLineRaw)).toContain('2m15s');
      expect(waitLineRaw).not.toContain(ANSI_RUNNING_GREEN);

      const doneLineRaw = findLine('S-7');
      expect(stripAnsi(doneLineRaw)).toContain('1m35s');
      expect(doneLineRaw).not.toContain(ANSI_RUNNING_GREEN);

      // 5. Fresh idle session with 0 duration omits duration and retains preset badge
      const freshLinePlain = stripAnsi(findLine('S-6'));
      expect(freshLinePlain).toContain('ship');
      expect(freshLinePlain).not.toContain('0ms');
    });
  });

  it('shows multi-session total durations in OrcTuiController, increments live duration with 0 SQLite queries on renderLiveTick, and invalidates per-session on completion', async () => {
    const dir = makeTempDir('orc-s192-e2e-');
    const dbPath = path.join(dir, 'orc.db');
    const runGate = new Deferred<string>();
    let liveStarted = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('s192-live-probe')) {
        liveStarted = true;
        return { text: await runGate.promise };
      }
      return { text: `ok: ${req.input}` };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvider(app, dir);

    // 1. wsLive: 120_450ms historical finished run (2m0s), will run a live turn on top
    const wsLive = app.workSessions.createWorkSession({
      title: 'Live total sidebar session',
      goal: 'Verify live accumulation on sidebar',
      cwd: dir,
      preset: 'ship',
    });
    const liveHistRun = app.store.createRun({
      sessionId: wsLive.transcriptSessionId,
      workSessionId: wsLive.id,
      harnessKind: 'native',
      agentRef: 'openai',
      model: 'gpt-4o',
    });
    app.store.finishRun(liveHistRun.id, { status: 'completed' });

    // 2. wsDone: done session with 95_000ms finished run (1m35s)
    const wsDone = app.workSessions.createWorkSession({
      title: 'Completed historical session',
      goal: 'Done session duration',
      cwd: dir,
      preset: 'ship',
    });
    const doneRun = app.store.createRun({
      sessionId: wsDone.transcriptSessionId,
      workSessionId: wsDone.id,
      harnessKind: 'native',
      agentRef: 'openai',
      model: 'gpt-4o',
    });
    app.store.finishRun(doneRun.id, { status: 'completed' });
    app.workSessions.transitionWorkSession(wsDone.id, 'done', { actor: 'user' });

    // 3. wsPaused: paused session with handoff-only fallback 70_000ms (1m10s)
    const wsPaused = app.workSessions.createWorkSession({
      title: 'Paused fallback session',
      goal: 'Paused handoff duration',
      cwd: dir,
      preset: 'ship',
    });
    app.store.createSessionHandoff({
      domainId: wsPaused.domainId,
      workSessionId: wsPaused.id,
      workSessionStatus: 'paused',
      outcome: 'awaiting_action',
      headline: 'Paused after 70s',
      summaryMarkdown: 'Summary',
      summarySource: 'heuristic',
      durationMs: 70_000,
    });
    app.workSessions.transitionWorkSession(wsPaused.id, 'paused', { actor: 'user' });

    // 4. wsStale: idle with 90_000ms finished run (1m30s) + stale in_progress DB task (3h ago)
    const wsStale = app.workSessions.createWorkSession({
      title: 'Stale task guard session',
      goal: 'Stale task must not inflate sidebar duration',
      cwd: dir,
      preset: 'ship',
    });
    const staleFinishedRun = app.store.createRun({
      sessionId: wsStale.transcriptSessionId,
      workSessionId: wsStale.id,
      harnessKind: 'native',
      agentRef: 'openai',
      model: 'gpt-4o',
    });
    app.store.finishRun(staleFinishedRun.id, { status: 'completed' });
    const staleTask = app.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: wsStale.id,
      key: 'T1',
      title: 'Stale DB task',
      roleId: 'fixer',
      status: 'in_progress',
    });

    const threeHoursAgoIso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
        .run('2026-12-29T08:00:00.000Z', '2026-12-29T08:02:00.450Z', liveHistRun.id);
      rawDb
        .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
        .run('2026-12-29T08:00:00.000Z', '2026-12-29T08:01:35.000Z', doneRun.id);
      rawDb
        .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
        .run('2026-12-29T08:00:00.000Z', '2026-12-29T08:01:30.000Z', staleFinishedRun.id);
      rawDb
        .prepare('UPDATE session_tasks SET updated_at = ? WHERE id = ?')
        .run(threeHoursAgoIso, staleTask.id);
    } finally {
      rawDb.close();
    }

    const ctrl = new OrcTuiController(app, {
      cwd: dir,
      terminal: new MemoryTerminal(),
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);
    void ctrl.run();

    const internals = ctrl as unknown as {
      spinnerTick: number;
      renderLiveTick: () => void;
    };

    // Initial render (staying in MAIN view — none of the WorkSessions is activeWorkSession)
    await withColorEnv(() => {
      const lines = ctrl.taskSidebar.render(52, 24);
      const findRow = (code: string): string => {
        const line = lines.find((l) => stripAnsi(l).includes(code));
        expect(line, `missing sidebar row for ${code}`).toBeDefined();
        return line!;
      };

      expect(stripAnsi(findRow(wsLive.code))).toContain('2m0s');
      expect(stripAnsi(findRow(wsDone.code))).toContain('1m35s');
      expect(stripAnsi(findRow(wsPaused.code))).toContain('1m10s');

      // Stale DB task must NOT inflate duration to 3h or render duration in running green
      const staleRow = findRow(wsStale.code);
      expect(stripAnsi(staleRow)).toContain('1m30s');
      expect(stripAnsi(staleRow)).not.toMatch(/3h/u);
      expect(staleRow).not.toContain(`${ANSI_RUNNING_GREEN}1m30s`);
    });

    // Repeated refreshUi() with no duration-mutating events does NOT re-query duration summaries
    const singleDurSpy = vi.spyOn(app.workSessions, 'getWorkSessionDurationSummary');
    const batchDurSpy = vi.spyOn(app.workSessions, 'getWorkSessionsDurationSummaryMap');
    ctrl.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
    ctrl.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
    expect(singleDurSpy).toHaveBeenCalledTimes(0);
    expect(batchDurSpy).toHaveBeenCalledTimes(0);
    singleDurSpy.mockRestore();
    batchDurSpy.mockRestore();

    // Start a live background turn on wsLive while staying in MAIN view
    app.workSessionRunner.dispatchTurn({
      sessionRef: wsLive.id,
      input: 's192-live-probe',
      permissionMode: 'auto',
      emitHandoff: false,
    });
    await waitFor(() => liveStarted && Boolean(app.workSessionRunner.getLiveView(wsLive.id)));

    // Verify repeated renderLiveTick() executes ZERO SQLite queries while incrementing wsLive's total duration
    const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare');
    await waitFor(() => {
      internals.spinnerTick = (internals.spinnerTick + 1) % 10;
      internals.renderLiveTick();
      const sidebarState = (ctrl.taskSidebar as unknown as { state: TaskSidebarState }).state;
      const liveDur = sidebarState.durationByWorkSessionId?.get(wsLive.id);
      return Boolean(liveDur && liveDur.isLive && liveDur.totalDurationMs >= 120_500);
    }, 3000);
    expect(prepareSpy).toHaveBeenCalledTimes(0);
    prepareSpy.mockRestore();

    await withColorEnv(() => {
      const liveRowRaw = ctrl.taskSidebar
        .render(52, 24)
        .find((l) => stripAnsi(l).includes(wsLive.code))!;
      expect(stripAnsi(liveRowRaw)).toMatch(/2m[1-9]\d*s/u);
      expect(liveRowRaw).toContain(ANSI_RUNNING_GREEN);
    });

    // Finish wsLive turn -> only wsLive should be invalidated & refreshed from DB (not wsDone/wsPaused/wsStale)
    const finishSingleSpy = vi.spyOn(app.workSessions, 'getWorkSessionDurationSummary');
    const finishBatchSpy = vi.spyOn(app.workSessions, 'getWorkSessionsDurationSummaryMap');
    runGate.resolve('Live probe finished');
    await waitFor(() => !app.workSessionRunner.getLiveView(wsLive.id), 3000);

    // Event-driven invalidation refreshed wsLive cleanly without batch-reloading clean siblings
    expect(finishBatchSpy).toHaveBeenCalledTimes(0);
    expect(finishSingleSpy).toHaveBeenCalled();
    for (const [calledWsId] of finishSingleSpy.mock.calls) {
      expect(calledWsId).toBe(wsLive.id);
    }
    finishSingleSpy.mockRestore();
    finishBatchSpy.mockRestore();

    const afterFinishState = (ctrl.taskSidebar as unknown as { state: TaskSidebarState }).state;
    const afterLiveDur = afterFinishState.durationByWorkSessionId?.get(wsLive.id);
    expect(afterLiveDur?.isLive).toBe(false);
    expect(afterLiveDur?.totalDurationMs).toBeGreaterThan(120_450);
  });
});

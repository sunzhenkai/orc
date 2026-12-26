import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  formatSubtaskStatusIcon,
  formatTaskStatusBadge,
  formatTaskStatusIcon,
  formatWorkerStatusBadge,
  getSpinnerFrame,
  resolveTaskVisualState,
  TASK_SPINNER_FRAMES,
  type TaskVisualState,
} from '../src/cli/tui/task-status-icons.js';
import {
  TaskSidebarComponent,
  type TaskSidebarLiveMeta,
} from '../src/cli/tui/components/task-sidebar.js';
import { parseBindingSpec, type Task } from '../src/domain/types.js';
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

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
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

async function withColorEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevNoColor = process.env['NO_COLOR'];
  const prevTerm = process.env['TERM'];
  delete process.env['NO_COLOR'];
  process.env['TERM'] = 'xterm-256color';
  try {
    return await fn();
  } finally {
    if (prevNoColor !== undefined) process.env['NO_COLOR'] = prevNoColor;
    else delete process.env['NO_COLOR'];
    if (prevTerm !== undefined) process.env['TERM'] = prevTerm;
    else delete process.env['TERM'];
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

function makeFakeTask(
  overrides: Partial<Task> & { readonly id: string; readonly code: string; readonly title: string },
): Task {
  const now = new Date().toISOString();
  return {
    domainId: 'dom_1',
    problem: overrides.title,
    status: 'draft',
    tier: 'simple',
    policy: { planMode: 'none', executionMode: 'direct', verificationMode: 'quick' },
    autoCreated: false,
    cwd: '/tmp',
    orchestratorSessionId: `ses_${overrides.id}`,
    activePlanVersion: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const ANSI_RUNNING_GREEN = '\x1b[38;2;74;222;128m';
const ANSI_STUCK_ORANGE = '\x1b[38;2;251;146;60m';
const ANSI_OK_EMERALD = '\x1b[38;2;52;211;153m';
const ANSI_MUTED_SLATE = '\x1b[38;2;148;163;184m';
const ANSI_ERR_RED = '\x1b[38;2;248;113;113m';
const ANSI_WARN_AMBER = '\x1b[38;2;251;191;36m';

describe('Slice 24: Unified Task Status Icons (Green Animated Running, Stuck/Approval, & Distinct States)', () => {
  it('resolves all task visual states with strictly 1-column icons and distinct colors/glyphs', async () => {
    const allStates: readonly TaskVisualState[] = [
      'live_running',
      'waiting_approval',
      'suspected_stuck',
      'waiting_slot',
      'blocked',
      'running_idle',
      'verifying',
      'exploring',
      'planning',
      'plan_ready',
      'approved',
      'paused',
      'draft',
      'completed',
      'failed',
      'cancelled',
    ];

    // Every state icon (and every spinner frame) must occupy exactly 1 visible terminal column
    for (const state of allStates) {
      for (let tick = 0; tick < TASK_SPINNER_FRAMES.length; tick += 1) {
        const icon = formatTaskStatusIcon(state, tick);
        expect(visibleWidth(icon), `${state}@${tick}`).toBe(1);
        expect(visibleWidth(formatTaskStatusBadge(state, tick))).toBeGreaterThanOrEqual(4);
      }
    }

    // Priority rules: waitingApproval > waitingSlot > live_running > persisted status
    expect(resolveTaskVisualState('running', { waitingApproval: true, waitingSlot: true })).toBe(
      'waiting_approval',
    );
    expect(resolveTaskVisualState('exploring', { waitingApproval: false, waitingSlot: true })).toBe(
      'waiting_slot',
    );
    expect(resolveTaskVisualState('exploring', { waitingApproval: false })).toBe('live_running');
    expect(resolveTaskVisualState('running', undefined, true)).toBe('waiting_approval');
    expect(resolveTaskVisualState('running')).toBe('running_idle');
    expect(resolveTaskVisualState('blocked')).toBe('blocked');
    expect(resolveTaskVisualState('paused')).toBe('paused');

    await withColorEnv(() => {
      const runFrame0 = formatTaskStatusIcon('live_running', 0);
      const runFrame1 = formatTaskStatusIcon('live_running', 1);
      expect(runFrame0).toContain(ANSI_RUNNING_GREEN);
      expect(stripAnsi(runFrame0)).toBe(getSpinnerFrame(0));
      expect(stripAnsi(runFrame1)).toBe(getSpinnerFrame(1));
      expect(stripAnsi(runFrame0)).not.toBe(stripAnsi(runFrame1));

      const approvalIcon = formatTaskStatusIcon('waiting_approval', 3);
      expect(approvalIcon).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(approvalIcon)).toBe('▲');

      // Suspected stuck keeps the animated running spinner while switching color to warning orange
      const stuckFrame0 = formatTaskStatusIcon('suspected_stuck', 0);
      const stuckFrame1 = formatTaskStatusIcon('suspected_stuck', 1);
      expect(stuckFrame0).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(stuckFrame0)).toBe(getSpinnerFrame(0));
      expect(stripAnsi(stuckFrame1)).toBe(getSpinnerFrame(1));
      expect(stripAnsi(stuckFrame0)).not.toBe(stripAnsi(stuckFrame1));

      const blockedIcon = formatTaskStatusIcon('blocked', 3);
      expect(blockedIcon).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(blockedIcon)).toBe('!');

      const pausedIcon = formatTaskStatusIcon('paused', 3);
      expect(pausedIcon).toContain(ANSI_MUTED_SLATE);
      expect(stripAnsi(pausedIcon)).toBe('⏸');

      const completedIcon = formatTaskStatusIcon('completed', 0);
      expect(completedIcon).toContain(ANSI_OK_EMERALD);
      expect(stripAnsi(completedIcon)).toBe('✓');

      const failedIcon = formatTaskStatusIcon('failed', 0);
      expect(failedIcon).toContain(ANSI_ERR_RED);
      expect(stripAnsi(failedIcon)).toBe('✗');

      const planReadyIcon = formatTaskStatusIcon('plan_ready', 0);
      expect(planReadyIcon).toContain(ANSI_WARN_AMBER);
      expect(stripAnsi(planReadyIcon)).toBe('◆');

      // Subtask & worker helpers align with the same green-animated / orange-stuck semantics
      expect(formatSubtaskStatusIcon('running', 2)).toContain(ANSI_RUNNING_GREEN);
      expect(stripAnsi(formatSubtaskStatusIcon('running', 2))).toBe(getSpinnerFrame(2));
      expect(formatSubtaskStatusIcon('waiting_approval', 2)).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(formatSubtaskStatusIcon('waiting_approval', 2))).toBe('▲');

      expect(formatWorkerStatusBadge('running', 4)).toContain(ANSI_RUNNING_GREEN);
      expect(stripAnsi(formatWorkerStatusBadge('waiting_approval', 4))).toBe('▲ approval');
      expect(stripAnsi(formatWorkerStatusBadge('blocked', 4))).toBe('! blocked');
      expect(formatWorkerStatusBadge('paused', 0)).toContain(ANSI_MUTED_SLATE);
    });
  });

  it('animates live running tasks in TaskSidebar while keeping stuck (▲1), bg:N, blocked, queued, paused, and done crisp even at 32 cols', async () => {
    await withColorEnv(() => {
      const tRun = makeFakeTask({ id: 't_run', code: 'P-6', title: 'Sync env', status: 'running' });
      const tWait = makeFakeTask({ id: 't_wait', code: 'P-5', title: 'Need perm', status: 'running' });
      const tBlock = makeFakeTask({ id: 't_blk', code: 'P-4', title: 'Wait DNS', status: 'blocked' });
      const tQueue = makeFakeTask({ id: 't_q', code: 'P-3', title: 'ACP queued', status: 'running' });
      const tPause = makeFakeTask({ id: 't_p', code: 'P-2', title: 'Paused work', status: 'paused' });
      const tDone = makeFakeTask({ id: 't_d', code: 'P-1', title: 'Shipped', status: 'completed' });

      const liveByTaskId = new Map<string, TaskSidebarLiveMeta>([
        ['t_run', { startedAt: Date.now() - 2000, activeToolName: 'run_command', waitingApproval: false, queuedCount: 0, source: 'background' }],
        ['t_wait', { startedAt: Date.now() - 5000, waitingApproval: true, queuedCount: 0, source: 'background' }],
        ['t_q', { startedAt: Date.now() - 1000, waitingApproval: false, waitingSlot: true, queuedCount: 0, source: 'background' }],
      ]);

      const rows = [tRun, tWait, tBlock, tQueue, tPause, tDone].map((task) => ({
        task,
        completedSubtasks: 0,
        totalSubtasks: 0,
        isActive: task.id === 't_wait',
      }));

      const sidebar = new TaskSidebarComponent(
        {
          domainSlug: 'personal',
          tasks: rows,
          activeTaskId: 't_wait',
          currentPermissionMode: 'ask',
          busy: false,
          liveByTaskId,
          spinnerTick: 0,
        },
        () => {},
        () => {},
      );

      // Verify both 32-col (standard 130-col split) and 24-col (minimum split) preserve bg:3 and ▲1 without clipping
      for (const w of [32, 24]) {
        const rendered = sidebar.render(w, 16);
        for (const l of rendered) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(w);
        }
        const plain = rendered.map(stripAnsi).join('\n');
        expect(plain, `width=${w}`).toContain('bg:3');
        expect(plain, `width=${w}`).toContain('▲1');
      }

      const frame0Lines = sidebar.render(32, 16);
      const frame0Raw = frame0Lines.join('\n');
      const frame0Plain = frame0Lines.map(stripAnsi).join('\n');

      // Each row shows its distinct icon
      expect(frame0Plain).toContain(`${getSpinnerFrame(0)} P-6`);
      expect(frame0Plain).toContain('▲ P-5');
      expect(frame0Plain).toContain('! P-4');
      expect(frame0Plain).toContain('⋯ P-3');
      expect(frame0Plain).toContain('⏸ P-2');
      expect(frame0Plain).toContain('✓ P-1');
      // Running frame is vivid green; approval icon & detail strip are vivid orange
      expect(frame0Raw).toContain(`${ANSI_RUNNING_GREEN}${getSpinnerFrame(0)}`);
      expect(frame0Raw).toContain(`${ANSI_STUCK_ORANGE}▲`);
      expect(frame0Plain).toContain('▲ waiting approval');

      // Advancing spinnerTick changes ONLY the running task's frame, keeping stuck/paused/done static
      sidebar.update({
        domainSlug: 'personal',
        tasks: rows,
        activeTaskId: 't_wait',
        currentPermissionMode: 'ask',
        busy: false,
        liveByTaskId,
        spinnerTick: 3,
      });
      const frame3Plain = sidebar.render(32, 16).map(stripAnsi).join('\n');
      expect(frame3Plain).toContain(`${getSpinnerFrame(3)} P-6`);
      expect(frame3Plain).not.toContain(`${getSpinnerFrame(0)} P-6`);
      expect(frame3Plain).toContain('▲ P-5');
      expect(frame3Plain).toContain('! P-4');
      expect(frame3Plain).toContain('⏸ P-2');
      expect(frame3Plain).toContain('✓ P-1');
    });
  });

  it('transitions live task icons end-to-end in OrcTuiController: green animated running -> orange ▲ on permission wait -> green animated running -> emerald ✓ completed', async () => {
    await withColorEnv(async () => {
      const dir = await makeTempDir('orc-s24-e2e-');
      const p1PermTrigger = new Deferred<void>();
      const p1PostPermHold = new Deferred<string>();
      const p2Hold = new Deferred<string>();
      let p1Running = false;
      let p2Running = false;

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.input.includes('同步环境')) {
          p1Running = true;
          await awaitWithAbort(p1PermTrigger.promise, req.signal);
          if (req.onAskPermission) {
            await req.onAskPermission(
              {
                requestId: 'req_perm_p1',
                toolName: 'run_command',
                toolKind: 'execute',
                title: 'ssh host-a sync-env',
                input: { command: 'ssh host-a sync-env' },
              },
              'execute',
            );
          }
          const text = await awaitWithAbort(p1PostPermHold.promise, req.signal);
          return { text };
        }
        if (req.input.includes('磁盘清理')) {
          p2Running = true;
          const text = await awaitWithAbort(p2Hold.promise, req.signal);
          return { text };
        }
        return { text: 'ok' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      let ctrl: OrcTuiController | undefined;
      try {
        seedProvider(app);
        app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
        const term = new MemoryTerminal(130, 34);
        ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
        void ctrl.run();

        await ctrl.handleSubmit('$switch orchestrator');
        await ctrl.handleSubmit('梳理 host-a 同步环境方案');
        await ctrl.handleSubmit('梳理 host-b 磁盘清理方案');
        await waitFor(() => p1Running && p2Running);

        // Phase 1: Both P-1 and P-2 are actively running with green animated spinner frames
        const sample1 = ctrl.taskSidebar.render(32, 20).join('\n');
        const plain1 = stripAnsi(sample1);
        const p1Match1 = plain1.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) P-1/u);
        const p2Match1 = plain1.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) P-2/u);
        expect(p1Match1, plain1).not.toBeNull();
        expect(p2Match1, plain1).not.toBeNull();
        expect(sample1).toContain(`${ANSI_RUNNING_GREEN}${p1Match1![1]}`);

        // Wait for the 120ms spinner timer to advance at least 1 frame
        const initialFrame = p1Match1![1]!;
        await waitFor(() => {
          const cur = stripAnsi(ctrl!.taskSidebar.render(32, 20).join('\n'));
          const m = cur.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) P-1/u);
          return Boolean(m && m[1] !== initialFrame);
        }, 1500);

        // Phase 2: P-1 hits permission prompt -> P-1 flips to bold orange ▲ while P-2 keeps spinning green!
        p1PermTrigger.resolve();
        await waitFor(() => ctrl!.getPendingApprovalCount() === 1 && ctrl!.tui.hasOverlay());

        const stuckRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const stuckPlain = stripAnsi(stuckRaw);
        expect(stuckPlain).toContain('▲ P-1');
        expect(stuckPlain).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] P-2/u);
        expect(stuckRaw).toContain(`${ANSI_STUCK_ORANGE}▲`);
        expect(stuckPlain).toContain('▲1');

        // Full viewport render stays strictly within terminal width while approval overlay + sidebar coexist
        for (const l of ctrl.tui.render(130)) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(130);
        }

        // Phase 3: Approve P-1 ('y') -> P-1 immediately resumes green animated spinner!
        term.sendInput('y');
        await waitFor(() => ctrl!.getPendingApprovalCount() === 0 && !ctrl!.tui.hasOverlay());

        const resumedRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const resumedPlain = stripAnsi(resumedRaw);
        expect(resumedPlain).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] P-1/u);
        expect(resumedPlain).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] P-2/u);
        expect(resumedPlain).not.toContain('▲ P-1');

        // Phase 4: Finish both turns -> land in ◎ verifying with ✦ inbox marker, then explicit complete flips to emerald green ✓
        p1PostPermHold.resolve('同步完成');
        p2Hold.resolve('清理方案完成');
        await app.backgroundTasks.waitForTasks(['P-1', 'P-2']);

        const awaitingPlain = stripAnsi(ctrl.taskSidebar.render(32, 20).join('\n'));
        expect(awaitingPlain).toContain('◎ ✦ P-1');
        expect(awaitingPlain).toContain('◎ ✦ P-2');

        await ctrl.handleSubmit('$task complete P-1');
        await ctrl.handleSubmit('$task complete P-2');

        const doneRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const donePlain = stripAnsi(doneRaw);
        expect(donePlain).toContain('✓ P-1');
        expect(donePlain).toContain('✓ P-2');
        expect(doneRaw).toContain(`${ANSI_OK_EMERALD}✓`);
      } finally {
        ctrl?.stop();
        await app.close();
      }
    });
  });

  it('marks queued ACP background tasks as waitingSlot (⋯) until a concurrency slot frees up', async () => {
    const dir = await makeTempDir('orc-s24-acp-slot-');
    const g1 = new Deferred<string>();
    const g2 = new Deferred<string>();
    const g3 = new Deferred<string>();
    let started = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      started += 1;
      if (req.input.includes('Task A')) return { text: await awaitWithAbort(g1.promise, req.signal) };
      if (req.input.includes('Task B')) return { text: await awaitWithAbort(g2.promise, req.signal) };
      return { text: await awaitWithAbort(g3.promise, req.signal) };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      app.agents.updateHarnixSettings({
        defaultKind: 'acp',
        acp: {
          defaultAgentId: 'antigravity',
          maxConcurrentSessions: 2,
          agents: {
            antigravity: {
              id: 'antigravity',
              name: 'Antigravity',
              command: 'antigravity',
              args: ['--acp'],
              envPassthrough: [],
              enabled: true,
              permission: {
                defaultDecision: 'allow',
                allowKinds: ['read'],
                denyKinds: [],
                readonlyOnly: false,
              },
            },
          },
        },
      });

      const term = new MemoryTerminal(130, 34);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      const h1 = app.backgroundTasks.dispatchTaskTurn({
        domainSlug: 'personal',
        title: 'Task A',
        input: '梳理 Task A',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });
      const h2 = app.backgroundTasks.dispatchTaskTurn({
        domainSlug: 'personal',
        title: 'Task B',
        input: '梳理 Task B',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });
      const h3 = app.backgroundTasks.dispatchTaskTurn({
        domainSlug: 'personal',
        title: 'Task C',
        input: '梳理 Task C',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });

      await waitFor(
        () =>
          started === 2 &&
          app.backgroundTasks.getLiveView(h3.task.id)?.waitingSlot === true,
      );

      ctrl.refreshUi();
      const queuedSidebar = stripAnsi(ctrl.taskSidebar.render(32, 20).join('\n'));
      expect(queuedSidebar).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] P-1/u);
      expect(queuedSidebar).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] P-2/u);
      expect(queuedSidebar).toContain('⋯ P-3');

      // Release slot 1 -> P-3 immediately acquires slot and transitions from ⋯ to green spinner!
      g1.resolve('A done');
      await waitFor(
        () =>
          started === 3 &&
          app.backgroundTasks.getLiveView(h3.task.id)?.waitingSlot === false,
      );
      ctrl.refreshUi();
      const activeSidebar = stripAnsi(ctrl.taskSidebar.render(32, 20).join('\n'));
      expect(activeSidebar).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] P-3/u);

      g2.resolve('B done');
      g3.resolve('C done');
      await app.backgroundTasks.waitForTasks([h1.task.code, h2.task.code, h3.task.code]);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('tracks foreground $run subtask waiting_approval state in both MissionStrip and TaskSidebar', async () => {
    await withColorEnv(async () => {
      const dir = await makeTempDir('orc-s24-fg-subtask-');
      const permGate = new Deferred<void>();
      let subStarted = false;

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        subStarted = true;
        await awaitWithAbort(permGate.promise, req.signal);
        if (req.onAskPermission) {
          await req.onAskPermission(
            {
              requestId: 'req_sub_s1',
              toolName: 'run_command',
              toolKind: 'execute',
              title: 'echo deploy',
              input: { command: 'echo deploy' },
            },
            'execute',
          );
        }
        return { text: '## Summary\nSubtask S1 ok\nARTIFACTS: none' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      let ctrl: OrcTuiController | undefined;
      try {
        seedProvider(app);
        const task = app.planner.createTask({
          title: 'Foreground DAG task',
          problem: 'Run DAG subtask',
          tier: 'simple',
        });
        app.orchestrator.addSubtask(task.code, {
          key: 'S1',
          title: 'Deploy step',
          objective: 'Run command',
        });

        const term = new MemoryTerminal(130, 34);
        ctrl = new OrcTuiController(app, { cwd: dir, taskRef: task.code, terminal: term });
        void ctrl.run();

        const runPromise = ctrl.handleSubmit('$run');
        await waitFor(() => subStarted);

        // Running foreground DAG -> green animated spinner in sidebar & mission strip
        const runningSidebar = ctrl.taskSidebar.render(32, 20).join('\n');
        expect(stripAnsi(runningSidebar)).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] P-1/u);
        expect(runningSidebar).toContain(ANSI_RUNNING_GREEN);

        // Trigger permission prompt on subtask -> subtask & task flip to bold orange ▲
        permGate.resolve();
        await waitFor(() => ctrl!.getPendingApprovalCount() === 1 && ctrl!.tui.hasOverlay());

        const stuckSidebar = ctrl.taskSidebar.render(32, 20).join('\n');
        expect(stripAnsi(stuckSidebar)).toContain('▲ P-1');
        expect(stuckSidebar).toContain(`${ANSI_STUCK_ORANGE}▲`);
        const stuckStrip = stripAnsi(ctrl.missionStrip.render(96).join('\n'));
        expect(stuckStrip).toContain('▲ S1');
        expect(stuckStrip).toContain('waiting approval');

        // Approve -> finishes cleanly
        term.sendInput('y');
        await runPromise;
        expect(app.planner.getTask(task.code).status).toBe('completed');
      } finally {
        ctrl?.stop();
        await app.close();
      }
    });
  });
});

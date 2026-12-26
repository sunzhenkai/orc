import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HEALTH_OBSERVER_MARKER } from '../src/app/task-health-observer.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  formatSessionTaskStatusIcon,
  formatWorkerStatusBadge,
  formatWorkSessionStatusBadge,
  formatWorkSessionStatusIcon,
  getSpinnerFrame,
  resolveWorkSessionVisualState,
  TASK_SPINNER_FRAMES,
  type WorkSessionVisualState,
} from '../src/cli/tui/task-status-icons.js';
import {
  TaskSidebarComponent,
  type SessionSidebarLiveMeta,
} from '../src/cli/tui/components/task-sidebar.js';
import { DEFAULT_WORK_SESSION_POLICY, type WorkSession } from '../src/domain/types.js';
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

function makeFakeWorkSession(
  overrides: Partial<WorkSession> & {
    readonly id: string;
    readonly code: string;
    readonly title: string;
  },
): WorkSession {
  const now = new Date().toISOString();
  return {
    domainId: 'dom_1',
    goal: overrides.title,
    status: 'active',
    policy: DEFAULT_WORK_SESSION_POLICY,
    autoCreated: false,
    cwd: '/tmp',
    transcriptSessionId: `ses_${overrides.id}`,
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

describe('Slice 24: Unified WorkSession & SessionTask Status Icons (Green Animated Running, Stuck/Approval, & Distinct States)', () => {
  it('resolves all WorkSession visual states with strictly 1-column icons and distinct colors/glyphs', async () => {
    const allStates: readonly WorkSessionVisualState[] = [
      'live_running',
      'waiting_approval',
      'suspected_stuck',
      'active_idle',
      'waiting',
      'paused',
      'blocked',
      'done',
      'failed',
      'cancelled',
    ];

    // Every state icon (and every spinner frame) must occupy exactly 1 visible terminal column
    for (const state of allStates) {
      for (let tick = 0; tick < TASK_SPINNER_FRAMES.length; tick += 1) {
        const icon = formatWorkSessionStatusIcon(state, tick);
        expect(visibleWidth(icon), `${state}@${tick}`).toBe(1);
        expect(visibleWidth(formatWorkSessionStatusBadge(state, tick))).toBeGreaterThanOrEqual(4);
      }
    }

    // Priority rules: waitingApproval > suspectedStuck > live_running > persisted status
    expect(
      resolveWorkSessionVisualState('active', { waitingApproval: true, suspectedStuck: true }),
    ).toBe('waiting_approval');
    expect(
      resolveWorkSessionVisualState('active', { waitingApproval: false, suspectedStuck: true }),
    ).toBe('suspected_stuck');
    expect(resolveWorkSessionVisualState('active', { waitingApproval: false })).toBe(
      'live_running',
    );
    expect(resolveWorkSessionVisualState('active', undefined, true)).toBe('waiting_approval');
    expect(resolveWorkSessionVisualState('active')).toBe('active_idle');
    expect(resolveWorkSessionVisualState('waiting')).toBe('waiting');
    expect(resolveWorkSessionVisualState('blocked')).toBe('blocked');
    expect(resolveWorkSessionVisualState('paused')).toBe('paused');
    expect(resolveWorkSessionVisualState('done')).toBe('done');

    await withColorEnv(() => {
      const runFrame0 = formatWorkSessionStatusIcon('live_running', 0);
      const runFrame1 = formatWorkSessionStatusIcon('live_running', 1);
      expect(runFrame0).toContain(ANSI_RUNNING_GREEN);
      expect(stripAnsi(runFrame0)).toBe(getSpinnerFrame(0));
      expect(stripAnsi(runFrame1)).toBe(getSpinnerFrame(1));
      expect(stripAnsi(runFrame0)).not.toBe(stripAnsi(runFrame1));

      const approvalIcon = formatWorkSessionStatusIcon('waiting_approval', 3);
      expect(approvalIcon).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(approvalIcon)).toBe('▲');

      // Suspected stuck keeps the animated running spinner while switching color to warning orange
      const stuckFrame0 = formatWorkSessionStatusIcon('suspected_stuck', 0);
      const stuckFrame1 = formatWorkSessionStatusIcon('suspected_stuck', 1);
      expect(stuckFrame0).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(stuckFrame0)).toBe(getSpinnerFrame(0));
      expect(stripAnsi(stuckFrame1)).toBe(getSpinnerFrame(1));
      expect(stripAnsi(stuckFrame0)).not.toBe(stripAnsi(stuckFrame1));

      const blockedIcon = formatWorkSessionStatusIcon('blocked', 3);
      expect(blockedIcon).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(blockedIcon)).toBe('!');

      const pausedIcon = formatWorkSessionStatusIcon('paused', 3);
      expect(pausedIcon).toContain(ANSI_MUTED_SLATE);
      expect(stripAnsi(pausedIcon)).toBe('⏸');

      const doneIcon = formatWorkSessionStatusIcon('done', 0);
      expect(doneIcon).toContain(ANSI_OK_EMERALD);
      expect(stripAnsi(doneIcon)).toBe('✓');

      const failedIcon = formatWorkSessionStatusIcon('failed', 0);
      expect(failedIcon).toContain(ANSI_ERR_RED);
      expect(stripAnsi(failedIcon)).toBe('✗');

      const waitingIcon = formatWorkSessionStatusIcon('waiting', 0);
      expect(stripAnsi(waitingIcon)).toBe('◎');

      // SessionTask & worker helpers align with the same green-animated / orange-stuck semantics
      expect(formatSessionTaskStatusIcon('in_progress', 2)).toContain(ANSI_RUNNING_GREEN);
      expect(stripAnsi(formatSessionTaskStatusIcon('in_progress', 2))).toBe(getSpinnerFrame(2));
      expect(formatSessionTaskStatusIcon('waiting_approval', 2)).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(formatSessionTaskStatusIcon('waiting_approval', 2))).toBe('▲');

      expect(formatWorkerStatusBadge('in_progress', 4)).toContain(ANSI_RUNNING_GREEN);
      expect(stripAnsi(formatWorkerStatusBadge('waiting_approval', 4))).toBe('▲ approval');
      expect(stripAnsi(formatWorkerStatusBadge('blocked', 4))).toBe('! blocked');
      expect(formatWorkerStatusBadge('paused', 0)).toContain(ANSI_MUTED_SLATE);
    });
  });

  it('animates live running WorkSessions & MAIN in TaskSidebar while keeping approval, stuck, blocked, paused, and done crisp even at 24-32 cols', async () => {
    await withColorEnv(() => {
      const sRun = makeFakeWorkSession({ id: 'ws_run', code: 'S-6', title: 'Sync env', status: 'active' });
      const sWait = makeFakeWorkSession({ id: 'ws_wait', code: 'S-5', title: 'Need perm', status: 'active' });
      const sBlock = makeFakeWorkSession({ id: 'ws_blk', code: 'S-4', title: 'Wait DNS', status: 'blocked' });
      const sStuck = makeFakeWorkSession({ id: 'ws_stk', code: 'S-3', title: 'Stuck PTY', status: 'active' });
      const sPause = makeFakeWorkSession({ id: 'ws_p', code: 'S-2', title: 'Paused work', status: 'paused' });
      const sDone = makeFakeWorkSession({ id: 'ws_d', code: 'S-1', title: 'Shipped', status: 'done' });

      const liveByWorkSessionId = new Map<string, SessionSidebarLiveMeta>([
        ['ws_run', { startedAt: Date.now() - 2000, activeToolName: 'run_command', waitingApproval: false, queuedCount: 0 }],
        ['ws_wait', { startedAt: Date.now() - 5000, waitingApproval: true, queuedCount: 0 }],
        ['ws_stk', { startedAt: Date.now() - 9000, waitingApproval: false, suspectedStuck: true, queuedCount: 0 }],
      ]);

      const rows = [sRun, sWait, sBlock, sStuck, sPause, sDone].map((session) => ({
        session,
        completedTasks: 0,
        totalTasks: 0,
        isActive: session.id === 'ws_wait',
      }));

      const sidebar = new TaskSidebarComponent(
        {
          domainSlug: 'personal',
          main: { running: true, startedAt: Date.now() - 500, readonlyToolCount: 1, maxReadonlySteps: 5, isActive: false },
          sessions: rows,
          activeWorkSessionId: 'ws_wait',
          currentPermissionMode: 'ask',
          busy: false,
          liveByWorkSessionId,
          spinnerTick: 0,
        },
        () => {},
        () => {},
      );

      // Verify both 32-col (standard 130-col split) and 24-col (tight width) preserve bg:3 without overflow
      for (const w of [32, 24]) {
        const rendered = sidebar.render(w, 16);
        for (const l of rendered) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(w);
        }
        const plain = rendered.map(stripAnsi).join('\n');
        expect(plain, `width=${w}`).toContain('bg:3');
      }

      const frame0Lines = sidebar.render(32, 16);
      const frame0Raw = frame0Lines.join('\n');
      const frame0Plain = frame0Lines.map(stripAnsi).join('\n');

      // Each row shows its distinct icon
      expect(frame0Plain).toContain(`${getSpinnerFrame(0)} MAIN`);
      expect(frame0Plain).toContain(`${getSpinnerFrame(0)} S-6`);
      expect(frame0Plain).toContain('▲ S-5');
      expect(frame0Plain).toContain('! S-4');
      expect(frame0Plain).toContain(`${getSpinnerFrame(0)} S-3`);
      expect(frame0Plain).toContain('⏸ S-2');
      expect(frame0Plain).toContain('✓ S-1');
      // Running frame is vivid green; approval & stuck icons are vivid orange
      expect(frame0Raw).toContain(`${ANSI_RUNNING_GREEN}${getSpinnerFrame(0)}`);
      expect(frame0Raw).toContain(`${ANSI_STUCK_ORANGE}▲`);
      expect(frame0Raw).toContain(`${ANSI_STUCK_ORANGE}${getSpinnerFrame(0)}`);

      // Advancing spinnerTick changes ONLY animated rows (MAIN, S-6, S-3), keeping ▲/!/⏸/✓ static
      sidebar.update({
        domainSlug: 'personal',
        main: { running: true, startedAt: Date.now() - 500, readonlyToolCount: 1, maxReadonlySteps: 5, isActive: false },
        sessions: rows,
        activeWorkSessionId: 'ws_wait',
        currentPermissionMode: 'ask',
        busy: false,
        liveByWorkSessionId,
        spinnerTick: 3,
      });
      const frame3Plain = sidebar.render(32, 16).map(stripAnsi).join('\n');
      expect(frame3Plain).toContain(`${getSpinnerFrame(3)} MAIN`);
      expect(frame3Plain).toContain(`${getSpinnerFrame(3)} S-6`);
      expect(frame3Plain).not.toContain(`${getSpinnerFrame(0)} S-6`);
      expect(frame3Plain).toContain(`${getSpinnerFrame(3)} S-3`);
      expect(frame3Plain).toContain('▲ S-5');
      expect(frame3Plain).toContain('! S-4');
      expect(frame3Plain).toContain('⏸ S-2');
      expect(frame3Plain).toContain('✓ S-1');
    });
  });

  it('transitions live WorkSession icons end-to-end in OrcTuiController: green animated running -> orange ▲ on permission wait -> green animated running -> ◎ waiting with ✦ -> emerald ✓ done', async () => {
    await withColorEnv(async () => {
      const dir = await makeTempDir('orc-s24-e2e-');
      const s1PermTrigger = new Deferred<void>();
      const s1PostPermHold = new Deferred<string>();
      const s2Hold = new Deferred<string>();
      let s1Running = false;
      let s2Running = false;

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.input.includes('同步环境')) {
          s1Running = true;
          await awaitWithAbort(s1PermTrigger.promise, req.signal);
          if (req.onAskPermission) {
            await req.onAskPermission(
              {
                requestId: 'req_perm_s1',
                toolName: 'run_command',
                toolKind: 'execute',
                title: 'ssh host-a sync-env',
                input: { command: 'ssh host-a sync-env' },
              },
              'execute',
            );
          }
          const text = await awaitWithAbort(s1PostPermHold.promise, req.signal);
          return { text };
        }
        if (req.input.includes('磁盘清理')) {
          s2Running = true;
          const text = await awaitWithAbort(s2Hold.promise, req.signal);
          return { text };
        }
        return { text: 'ok' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      let ctrl: OrcTuiController | undefined;
      try {
        seedProvider(app);
        const term = new MemoryTerminal(130, 34);
        ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
        void ctrl.run();

        await ctrl.handleSubmit('$bg --preset ship 梳理 host-a 同步环境方案');
        await ctrl.handleSubmit('$bg --preset ship 梳理 host-b 磁盘清理方案');
        await waitFor(() => s1Running && s2Running);

        // Phase 1: Both S-1 and S-2 are actively running with green animated spinner frames
        const sample1 = ctrl.taskSidebar.render(32, 20).join('\n');
        const plain1 = stripAnsi(sample1);
        const s1Match1 = plain1.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
        const s2Match1 = plain1.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-2/u);
        expect(s1Match1, plain1).not.toBeNull();
        expect(s2Match1, plain1).not.toBeNull();
        expect(sample1).toContain(`${ANSI_RUNNING_GREEN}${s1Match1![1]}`);

        // Wait for the 120ms spinner timer to advance at least 1 frame
        const initialFrame = s1Match1![1]!;
        await waitFor(() => {
          const cur = stripAnsi(ctrl!.taskSidebar.render(32, 20).join('\n'));
          const m = cur.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
          return Boolean(m && m[1] !== initialFrame);
        }, 1500);

        // Phase 2: S-1 hits permission prompt -> S-1 flips to bold orange ▲ while S-2 keeps spinning green!
        s1PermTrigger.resolve();
        await waitFor(() => ctrl!.getPendingApprovalCount() === 1 && ctrl!.tui.hasOverlay());

        const stuckRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const stuckPlain = stripAnsi(stuckRaw);
        expect(stuckPlain).toContain('▲ S-1');
        expect(stuckPlain).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] S-2/u);
        expect(stuckRaw).toContain(`${ANSI_STUCK_ORANGE}▲`);

        // Full viewport render stays strictly within terminal width while approval overlay + sidebar coexist
        const fullFrame = ctrl.tui.render(130);
        for (const l of fullFrame) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(130);
        }
        expect(stripAnsi(fullFrame.join('\n'))).toContain('▲ 1 approval');

        // Phase 3: Approve S-1 ('y') -> S-1 immediately resumes green animated spinner!
        term.sendInput('y');
        await waitFor(() => ctrl!.getPendingApprovalCount() === 0 && !ctrl!.tui.hasOverlay());

        const resumedRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const resumedPlain = stripAnsi(resumedRaw);
        expect(resumedPlain).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] S-1/u);
        expect(resumedPlain).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] S-2/u);
        expect(resumedPlain).not.toContain('▲ S-1');

        // Phase 4: Finish both turns -> land in ◎ waiting with ✦ inbox marker, then explicit complete flips to emerald green ✓
        s1PostPermHold.resolve('同步完成');
        s2Hold.resolve('清理方案完成');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);

        const awaitingPlain = stripAnsi(ctrl.taskSidebar.render(32, 20).join('\n'));
        expect(awaitingPlain).toContain('◎ S-1 SG ✦');
        expect(awaitingPlain).toContain('◎ S-2 SG ✦');

        await ctrl.handleSubmit('$session complete S-1');
        await ctrl.handleSubmit('$session complete S-2');

        const doneRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const donePlain = stripAnsi(doneRaw);
        expect(donePlain).toContain('✓ S-1');
        expect(donePlain).toContain('✓ S-2');
        expect(doneRaw).toContain(`${ANSI_OK_EMERALD}✓`);
      } finally {
        ctrl?.stop();
        await app.close();
      }
    });
  });

  it('transitions a running WorkSession to orange suspected_stuck spinner on agent.liveness stall and recovers to green on resumed output', async () => {
    await withColorEnv(async () => {
      const dir = await makeTempDir('orc-s24-stuck-liveness-');
      const resumeTrigger = new Deferred<void>();
      const finishGate = new Deferred<string>();
      let stallEmitted = false;

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.systemPrompt?.includes(ORC_HEALTH_OBSERVER_MARKER)) {
          return {
            text: JSON.stringify({
              verdict: 'waiting_input',
              confidence: 'high',
              reason: 'Waiting for interactive PTY prompt',
              suggestion: 'Press p to pause',
            }),
          };
        }
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_stuck',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_pty',
          toolName: 'run_command',
          title: 'ssh host interactive',
        });
        await req.onEvent?.({
          type: 'agent.liveness',
          runId: 'r_stuck',
          timestamp: new Date().toISOString(),
          liveness: {
            status: 'suspected_stuck',
            silentMs: 120_000,
            processAlive: true,
            cpuActive: false,
            stderrActive: false,
            waitingForInput: true,
            message: 'Subprocess waiting for input',
          },
        });
        stallEmitted = true;
        await awaitWithAbort(resumeTrigger.promise, req.signal);
        await req.onEvent?.({
          type: 'text.delta',
          runId: 'r_stuck',
          timestamp: new Date().toISOString(),
          text: 'Resumed progress output.',
        });
        return { text: await awaitWithAbort(finishGate.promise, req.signal) };
      });

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        healthInspectCooldownMs: 0,
      });
      let ctrl: OrcTuiController | undefined;
      try {
        seedProvider(app);
        const term = new MemoryTerminal(130, 34);
        ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
        void ctrl.run();

        const handle = app.workSessionRunner.dispatchTurn({
          domainSlug: 'personal',
          title: 'Interactive SSH check',
          input: 'Inspect remote host',
          cwd: dir,
        });

        await waitFor(
          () =>
            stallEmitted &&
            app.workSessionRunner.getLiveView(handle.session.id)?.suspectedStuck === true,
        );
        ctrl.refreshUi();
        const stuckRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const stuckMatch = stripAnsi(stuckRaw).match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
        expect(stuckMatch, stripAnsi(stuckRaw)).not.toBeNull();
        expect(stuckRaw).toContain(`${ANSI_STUCK_ORANGE}${stuckMatch![1]}`);

        // Resume text output -> suspectedStuck clears back to green animated spinner
        resumeTrigger.resolve();
        await waitFor(
          () => app.workSessionRunner.getLiveView(handle.session.id)?.suspectedStuck === false,
        );
        ctrl.refreshUi();
        const recoveredRaw = ctrl.taskSidebar.render(32, 20).join('\n');
        const recoveredMatch = stripAnsi(recoveredRaw).match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
        expect(recoveredMatch, stripAnsi(recoveredRaw)).not.toBeNull();
        expect(recoveredRaw).toContain(`${ANSI_RUNNING_GREEN}${recoveredMatch![1]}`);

        finishGate.resolve('Done.');
        await app.workSessionRunner.waitForSessions([handle.session.code]);
      } finally {
        ctrl?.stop();
        await app.close();
      }
    });
  });

  it('tracks foreground $run task waiting_approval state in both MissionStrip and TaskSidebar', async () => {
    await withColorEnv(async () => {
      const dir = await makeTempDir('orc-s24-fg-task-');
      const permGate = new Deferred<void>();
      let taskStarted = false;

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        taskStarted = true;
        await awaitWithAbort(permGate.promise, req.signal);
        if (req.onAskPermission) {
          await req.onAskPermission(
            {
              requestId: 'req_task_t1',
              toolName: 'run_command',
              toolKind: 'execute',
              title: 'echo deploy',
              input: { command: 'echo deploy' },
            },
            'execute',
          );
        }
        return { text: '## Summary\nTask T1 ok\n## Artifacts\n- none' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      let ctrl: OrcTuiController | undefined;
      try {
        seedProvider(app);
        const ws = app.workSessions.createWorkSession({
          title: 'Foreground DAG session',
          goal: 'Run DAG task',
          preset: 'ship',
        });
        app.sessionTasks.addExecutableTask(ws.code, {
          key: 'T1',
          title: 'Deploy step',
          objective: 'Run command',
        });

        const term = new MemoryTerminal(130, 34);
        ctrl = new OrcTuiController(app, { cwd: dir, workSessionRef: ws.code, terminal: term });
        void ctrl.run();

        const runPromise = ctrl.handleSubmit('$run');
        await waitFor(() => taskStarted);

        // Running foreground DAG -> green animated spinner in sidebar & mission strip
        const runningSidebar = ctrl.taskSidebar.render(32, 20).join('\n');
        expect(stripAnsi(runningSidebar)).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] S-1/u);
        expect(runningSidebar).toContain(ANSI_RUNNING_GREEN);

        // Trigger permission prompt on task -> task & session flip to bold orange ▲
        permGate.resolve();
        await waitFor(() => ctrl!.getPendingApprovalCount() === 1 && ctrl!.tui.hasOverlay());

        const stuckSidebar = ctrl.taskSidebar.render(32, 20).join('\n');
        expect(stripAnsi(stuckSidebar)).toContain('▲ S-1');
        expect(stuckSidebar).toContain(`${ANSI_STUCK_ORANGE}▲`);
        const stuckStrip = stripAnsi(ctrl.missionStrip.render(96).join('\n'));
        expect(stuckStrip).toContain('▲ [T1]');
        expect(stuckStrip).toContain('waiting approval');

        // Approve -> finishes cleanly
        term.sendInput('y');
        await runPromise;
        expect(app.workSessions.getWorkSession(ws.code).status).toBe('done');
      } finally {
        ctrl?.stop();
        await app.close();
      }
    });
  });
});

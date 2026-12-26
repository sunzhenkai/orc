import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TUI, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ComposerDockComponent } from '../src/cli/tui/components/composer-dock.js';
import { LaunchDeckComponent } from '../src/cli/tui/components/launch-deck.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import {
  TaskSidebarComponent,
  type SessionSidebarLiveMeta,
} from '../src/cli/tui/components/task-sidebar.js';
import {
  formatWorkSessionStatusBadge,
  formatWorkSessionStatusIcon,
  getSpinnerFrame,
} from '../src/cli/tui/task-status-icons.js';
import type { WorkSession } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const ANSI_STUCK_ORANGE = '\x1b[38;2;251;146;60m';
const ANSI_RUNNING_GREEN = '\x1b[38;2;74;222;128m';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 140, rows = 38) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
  }

  stop(): void {}
  async drainInput(): Promise<void> {}
  write(_data: string): void {}
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}

  sendInput(data: string): void {
    this.onInput?.(data);
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (err: unknown) => void;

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

async function withColorEnv(fn: () => void): Promise<void> {
  const prevNoColor = process.env['NO_COLOR'];
  const prevTerm = process.env['TERM'];
  delete process.env['NO_COLOR'];
  process.env['TERM'] = 'xterm-256color';
  try {
    fn();
  } finally {
    if (prevNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = prevNoColor;
    if (prevTerm === undefined) delete process.env['TERM'];
    else process.env['TERM'] = prevTerm;
  }
}

function feedText(ctrl: OrcTuiController, width = 130): string {
  return ctrl.feed
    .render(width)
    .map((line) => stripAnsi(line).trimEnd())
    .join('\n');
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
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
}

function makeFakeWorkSession(overrides: Partial<WorkSession>): WorkSession {
  const now = new Date().toISOString();
  return {
    id: 'ws_1',
    domainId: 'dom_1',
    code: 'S-2',
    title: '看下 adx-service !554 评论',
    goal: 'Investigate MR !554',
    cwd: '/tmp',
    status: 'active',
    policy: {
      style: 'orchestrator',
      phaseGate: 'none',
      verificationMode: 'quick',
    },
    autoCreated: false,
    transcriptSessionId: 'ses_1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Slice 42: TUI Notice Deduplication & Suspected-Stuck Running Indicators', () => {
  it('never stacks duplicate Entered session / Returned to Main notices across repeated session↔main round-trips, and keeps Entered session above live background stream', async () => {
    const dir = await makeTempDir('orc-s42-nav-dedup-');
    const bgGate = new Deferred<string>();
    let bgStarted = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('检查 MR !554')) {
        bgStarted = true;
        req.onEvent?.({
          type: 'text.delta',
          text: '已触发 L1 stage helm tag，正在等待部署流水线收敛。',
        });
        req.onEvent?.({
          type: 'agent.liveness',
          liveness: {
            status: 'suspected_stuck',
            silentMs: 480_000,
            message: 'Waiting on run_command (silent 8m0s · 3 child procs · CPU active)',
          },
        });
        return { text: await bgGate.promise };
      }
      return { text: `reply: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$main style orchestrator');
        await ctrl.handleSubmit('$bg 看下 adx-service !554 :: 检查 MR !554');
        await waitFor(() => bgStarted);
        await waitFor(
          () => app.workSessionRunner.getLiveView(app.workSessions.getWorkSession('S-1').id)?.suspectedStuck === true,
        );

        // Bounce between S-1 and Main Session 4 times (plus re-selecting S-1 while already inside S-1)
        for (let round = 0; round < 4; round += 1) {
          await ctrl.handleSubmit('$session use S-1');
          // Re-selecting the same active work session must be a no-op for notices
          await ctrl.handleSubmit('$session use S-1');

          const sessionPlain = feedText(ctrl);
          const enteredMatches = sessionPlain.match(/Entered session S-1:/gu) ?? [];
          expect(enteredMatches, `round ${round} session feed:\n${sessionPlain}`).toHaveLength(1);

          // Entered session banner must stay ABOVE the attached live stream, never below it
          const enteredIdx = sessionPlain.indexOf('Entered session S-1:');
          const streamIdx = sessionPlain.indexOf('已触发 L1 stage helm tag');
          expect(enteredIdx).toBeGreaterThan(-1);
          expect(streamIdx).toBeGreaterThan(enteredIdx);

          if (round === 0) {
            // Live suspected_stuck session must keep an animated spinner across real 120ms ticks
            const initialSidebar = stripAnsi(ctrl.taskSidebar.render(56, 16).join('\n'));
            const initialStrip = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
            const stuckTagEscaped = t('tui.mission.stuckTag').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
            const stripRe = new RegExp(`┃ ([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1 \\[OR\\](?: \\[orch\\])? ${stuckTagEscaped}`, 'u');
            const sbMatch = initialSidebar.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
            const stripMatch = initialStrip.match(stripRe);
            expect(sbMatch, initialSidebar).not.toBeNull();
            expect(stripMatch, initialStrip).not.toBeNull();
            await waitFor(() => {
              const nextSidebar = stripAnsi(ctrl.taskSidebar.render(56, 16).join('\n'));
              const nextStrip = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
              const nextSb = nextSidebar.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) S-1/u);
              const nextSt = nextStrip.match(stripRe);
              return Boolean(
                nextSb && nextSb[1] !== sbMatch![1] && nextSt && nextSt[1] !== stripMatch![1],
              );
            }, 1500);
          }

          // Press Ctrl+X back to Main Session
          term.sendInput('\x18');
          expect(ctrl.getActiveWorkSession()).toBeUndefined();
          const mainPlain = feedText(ctrl);
          const returnedMatches =
            mainPlain.match(/Returned to Main session \(Ctrl\+X\)\./gu) ?? [];
          expect(returnedMatches, `round ${round} main feed:\n${mainPlain}`).toHaveLength(1);
        }

        // Calling `$session resume S-1` repeatedly while already running must not pile up notices
        await ctrl.handleSubmit('$session resume S-1');
        await ctrl.handleSubmit('$session resume S-1');
        const afterResumePlain = feedText(ctrl);
        expect(afterResumePlain.match(/Attached to running S-1:/gu) ?? []).toHaveLength(1);
        expect(afterResumePlain.match(/Entered session S-1:/gu) ?? []).toHaveLength(0);
        expect(afterResumePlain.indexOf('Attached to running S-1:')).toBeLessThan(
          afterResumePlain.indexOf('已触发 L1 stage helm tag'),
        );

        // Return to Main: main feed still has single Returned notice (no attach-only spam mirrored)
        term.sendInput('\x18');
        const finalMain = feedText(ctrl);
        expect(finalMain.match(/Returned to Main session \(Ctrl\+X\)\./gu) ?? []).toHaveLength(1);
        expect(finalMain).not.toContain('Attached to running S-1:');

        bgGate.resolve('部署完成');
        await app.workSessionRunner.waitForSessions(['S-1']);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('coalesces repeated style switches, preference toggles, and identical transient hints without dropping distinct messages', async () => {
    const dir = await makeTempDir('orc-s42-general-dedup-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();

        // 1. Repeated default session style switches coalesce cleanly to at most 1 notice
        await ctrl.handleSubmit('$main style orchestrator');
        await ctrl.handleSubmit('$main style sage');
        await ctrl.handleSubmit('$main style orchestrator');
        await ctrl.handleSubmit('$main style orchestrator');
        const orchPlain = feedText(ctrl);
        expect(orchPlain.match(/Default WorkSession style → Orchestrator/gu) ?? []).toHaveLength(1);

        await ctrl.handleSubmit('$main style sage');
        const sagePlain = feedText(ctrl);
        expect(sagePlain.match(/Default WorkSession style → Sage/gu) ?? []).toHaveLength(1);

        // 2. Consecutive preference toggles coalesce to the latest effective value
        await ctrl.handleSubmit('$permission ask');
        await ctrl.handleSubmit('$permission auto');
        await ctrl.handleSubmit('$permission readonly');
        await ctrl.handleSubmit('$think low');
        await ctrl.handleSubmit('$think high');
        await ctrl.handleSubmit('$output minimal');
        await ctrl.handleSubmit('$output standard');

        const afterPrefs = feedText(ctrl);
        expect(afterPrefs.match(/Permission mode →/gu) ?? []).toHaveLength(1);
        expect(afterPrefs).toContain('Permission mode → readonly');
        expect(afterPrefs.match(/Reasoning effort →/gu) ?? []).toHaveLength(1);
        expect(afterPrefs).toContain('Reasoning effort → high');
        expect(afterPrefs.match(/Output mode →/gu) ?? []).toHaveLength(1);
        expect(afterPrefs).toContain('Output mode → standard');

        // 3. Repeated Shift+Tab (no presets configured) & repeated invalid usage do not spam
        term.sendInput('\x1b[Z');
        term.sendInput('\x1b[Z');
        term.sendInput('\x1b[Z');
        await ctrl.handleSubmit('$think invalid');
        await ctrl.handleSubmit('$think invalid');
        const afterHints = feedText(ctrl);
        expect(
          afterHints.match(/No agent\+model\+effort presets configured yet\./gu) ?? [],
        ).toHaveLength(1);
        expect(
          afterHints.match(/Usage: \$think \[off \| low \| medium \| high\]/gu) ?? [],
        ).toHaveLength(1);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('keeps an animated running indicator while coloring suspected_stuck orange across TaskSidebar, MissionStrip, ComposerDock, and static LaunchDeck', async () => {
    await withColorEnv(() => {
      // 1. Unified icons: suspected_stuck animates across spinner frames in warning orange (not static ⚠)
      const icon0 = formatWorkSessionStatusIcon('suspected_stuck', 0);
      const icon1 = formatWorkSessionStatusIcon('suspected_stuck', 1);
      expect(icon0).toContain(ANSI_STUCK_ORANGE);
      expect(icon0).not.toContain(ANSI_RUNNING_GREEN);
      expect(stripAnsi(icon0)).toBe(getSpinnerFrame(0));
      expect(stripAnsi(icon1)).toBe(getSpinnerFrame(1));
      expect(stripAnsi(icon0)).not.toBe(stripAnsi(icon1));
      expect(formatWorkSessionStatusBadge('suspected_stuck', 2)).toContain(ANSI_STUCK_ORANGE);
      expect(stripAnsi(formatWorkSessionStatusBadge('suspected_stuck', 2))).toBe(`${getSpinnerFrame(2)} stuck?`);

      const session = makeFakeWorkSession({});
      const liveMeta: SessionSidebarLiveMeta = {
        startedAt: Date.now() - 125_000,
        activeToolName: 'run_command',
        waitingApproval: false,
        suspectedStuck: true,
        stuckReason: 'run_command 已静默 8m0s · 3 child procs',
        livenessNote: 'Waiting on run_command (silent 8m0s)',
        queuedCount: 0,
        source: 'background',
      };

      // 2. TaskSidebar: row animates with orange spinner, colors code orange, and keeps running duration without green leak
      const liveMap = new Map<string, SessionSidebarLiveMeta>([[session.id, liveMeta]]);
      const sidebar = new TaskSidebarComponent(
        {
          domainSlug: 'personal',
          sessions: [{ session, completedTasks: 0, totalTasks: 0, isActive: true }],
          activeWorkSessionId: session.id,
          currentPermissionMode: 'ask',
          busy: false,
          liveByWorkSessionId: liveMap,
          spinnerTick: 0,
        },
        () => {},
        () => {},
      );
      const sbFrame0Raw = sidebar.render(64, 12).join('\n');
      const sbFrame0 = stripAnsi(sbFrame0Raw);
      expect(sbFrame0).toContain(`${getSpinnerFrame(0)} S-2`);
      expect(sbFrame0).toContain('2m');
      expect(sbFrame0Raw).toContain(`${ANSI_STUCK_ORANGE}${getSpinnerFrame(0)}`);
      expect(sbFrame0Raw).toContain(`${ANSI_STUCK_ORANGE}S-2`);
      expect(sbFrame0Raw).not.toContain(ANSI_RUNNING_GREEN);

      sidebar.update({
        domainSlug: 'personal',
        sessions: [{ session, completedTasks: 0, totalTasks: 0, isActive: true }],
        activeWorkSessionId: session.id,
        currentPermissionMode: 'ask',
        busy: false,
        liveByWorkSessionId: liveMap,
        spinnerTick: 3,
      });
      const sbFrame3 = stripAnsi(sidebar.render(64, 12).join('\n'));
      expect(sbFrame3).toContain(`${getSpinnerFrame(3)} S-2`);

      // 3. MissionStrip: orange left bar + orange spinning icon + ⚠ stuck? + running duration hint
      const strip = new MissionStripComponent({
        session,
        tasks: [],
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        liveMeta,
        spinnerTick: 4,
      });
      const stripRaw = strip.render(120).join('\n');
      const stripPlain = stripAnsi(stripRaw);
      expect(stripRaw).toContain(`${ANSI_STUCK_ORANGE}┃`);
      expect(stripRaw).toContain(`${ANSI_STUCK_ORANGE}${getSpinnerFrame(4)}`);
      expect(stripPlain).toContain(`┃ ${getSpinnerFrame(4)} S-2 [OR] [orch] ${t('tui.mission.stuckTag')}`);
      expect(stripPlain).toContain(t('tui.mission.stuckHint', { prefix: 'bg', dur: '2m', reason: '' }).split(')')[0]!);

      // 4. ComposerDock: orange animated spinner + orange stuck label (never green while suspected_stuck)
      const mockTui = new TUI(new MemoryTerminal(120, 30));
      const composer = new ComposerDockComponent(mockTui, {
        mode: 'task',
        hasActiveWorkSession: true,
        domainSlug: 'personal',
        contextLabel: 'S-2',
        agentLabel: 'acp:antigravity',
        reasoningEffort: 'medium',
        permissionMode: 'ask',
        outputMode: 'standard',
        displayCwd: '~/projects',
        sessionTokens: 0,
        contextInjected: true,
        expandDetails: false,
        busy: false,
        backgroundRunningCount: 1,
        suspectedStuckCount: 1,
        activeTaskBackgroundStartedAt: liveMeta.startedAt,
        activeTaskSuspectedStuck: true,
        activeTaskBackgroundLabel: '⚠ S-2 stuck?',
      });
      const compFrame0Raw = composer.render(120).join('\n');
      expect(compFrame0Raw).toContain(`${ANSI_STUCK_ORANGE}${getSpinnerFrame(0)}`);
      expect(compFrame0Raw).toContain(`${ANSI_STUCK_ORANGE}⚠ S-2 stuck?`);
      composer.tickSpinner();
      const compFrame1Raw = composer.render(120).join('\n');
      expect(compFrame1Raw).toContain(`${ANSI_STUCK_ORANGE}${getSpinnerFrame(1)}`);

      // 5. LaunchDeck: static orange ▶ stuck? (zero spinner frames so scrollback stays clean)
      const now = new Date().toISOString();
      const fakeDomain = {
        id: 'dom_1',
        slug: 'personal',
        name: 'Personal',
        createdAt: now,
        updatedAt: now,
      };
      const deck = new LaunchDeckComponent({
        version: '0.2.0',
        activeDomain: fakeDomain,
        domains: [fakeDomain],
        defaultSessionStyle: 'orchestrator',
        activeAgentLabel: 'acp:antigravity',
        sessions: [session],
        liveByWorkSessionId: liveMap,
      });
      const deckRaw = deck.render(110).join('\n');
      const deckPlain = stripAnsi(deckRaw);
      expect(deckPlain).toContain(`▶ ${t('tui.badge.stuck')}`);
      expect(deckPlain).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      expect(deckRaw).toContain(`${ANSI_STUCK_ORANGE}▶`);
    });
  });
});

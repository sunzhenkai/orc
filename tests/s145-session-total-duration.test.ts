import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TUI, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  ComposerDockComponent,
  type ComposerStatus,
} from '../src/cli/tui/components/composer-dock.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import type { SessionSidebarLiveMeta } from '../src/cli/tui/components/task-sidebar.js';
import { formatDurationMs } from '../src/cli/tui/theme.js';
import { withLocale } from '../src/domain/i18n.js';
import {
  computeWorkSessionTotalDurationMs,
  extractFinishedRunIntervals,
  mergeDurationIntervals,
  sumDurationIntervalsMs,
} from '../src/domain/session-duration.js';
import type { WorkSession } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string): string => s.replace(ANSI_RE, '');

const ANSI_RUNNING_GREEN = '\x1b[38;2;74;222;128m'; // palette.running (#4ade80)
const ANSI_MUTED_SLATE = '\x1b[38;2;148;163;184m'; // palette.muted (#94a3b8)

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

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 120, rows = 36) {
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

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

  sendInput(data: string): void {
    this.onInput?.(data);
  }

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

function withColorEnv<T>(fn: () => T): T {
  const prevNoColor = process.env['NO_COLOR'];
  const prevTerm = process.env['TERM'];
  delete process.env['NO_COLOR'];
  process.env['TERM'] = 'xterm-256color';
  try {
    return fn();
  } finally {
    if (prevNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = prevNoColor;
    if (prevTerm === undefined) delete process.env['TERM'];
    else process.env['TERM'] = prevTerm;
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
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
  app.agents.setDefaultHarnessKind('native');
}

function makeFakeSession(overrides?: Partial<WorkSession>): WorkSession {
  const now = '2026-12-29T08:00:00.000Z';
  return {
    id: 'ws_s145',
    domainId: 'dom_1',
    code: 'S-145',
    title: 'Session duration tracking across multi-turn runs',
    goal: 'Track accurate active execution total duration per WorkSession',
    status: 'active',
    policy: {
      style: 'sage',
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'strict',
    },
    autoCreated: false,
    cwd: '/tmp/orc',
    transcriptSessionId: 'ses_s145',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeComposerStatus(overrides: Partial<ComposerStatus>): ComposerStatus {
  return {
    mode: 'sage',
    hasActiveWorkSession: false,
    domainSlug: 'personal',
    contextLabel: 'Main (sage)',
    agentLabel: 'native',
    reasoningEffort: 'medium',
    permissionMode: 'ask',
    outputMode: 'standard',
    displayCwd: '~/projects',
    sessionTokens: 1200,
    contextInjected: true,
    expandDetails: false,
    busy: false,
    ...overrides,
  };
}

describe('S-145.1: Pure domain session duration helpers', () => {
  it('computes single finished run duration accurately', () => {
    const intervals = extractFinishedRunIntervals([
      {
        startedAt: '2026-12-29T10:00:00.000Z',
        finishedAt: '2026-12-29T10:00:45.000Z',
      },
    ]);
    expect(intervals).toHaveLength(1);
    expect(sumDurationIntervalsMs(intervals)).toBe(45_000);
    expect(computeWorkSessionTotalDurationMs({ finishedIntervals: intervals })).toBe(45_000);
  });

  it('excludes long idle gaps between multi-turn runs', () => {
    const intervals = extractFinishedRunIntervals([
      {
        startedAt: '2026-12-29T10:00:00.000Z',
        finishedAt: '2026-12-29T10:01:00.000Z', // 60s
      },
      // 2-hour idle gap between turns
      {
        startedAt: '2026-12-29T12:01:00.000Z',
        finishedAt: '2026-12-29T12:02:30.000Z', // 90s
      },
    ]);
    expect(intervals).toHaveLength(2);
    expect(computeWorkSessionTotalDurationMs({ finishedIntervals: intervals })).toBe(150_000);
  });

  it('merges overlapping Layer 2 turn + Layer 3 task workers + role delegations without double-counting', () => {
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    const merged = mergeDurationIntervals([
      { startMs: t0, endMs: t0 + 120_000 }, // L2 turn: 0..120s
      { startMs: t0 + 10_000, endMs: t0 + 60_000 }, // L3 worker A: 10..60s (nested)
      { startMs: t0 + 40_000, endMs: t0 + 100_000 }, // L3 worker B: 40..100s (nested & overlapping A)
      { startMs: t0 + 90_000, endMs: t0 + 150_000 }, // role delegation: 90..150s (extends past L2)
    ]);
    expect(merged).toEqual([{ startMs: t0, endMs: t0 + 150_000 }]);
    expect(computeWorkSessionTotalDurationMs({ finishedIntervals: merged })).toBe(150_000);
  });

  it('computes merged union for standalone parallel Layer 3 task runs without an enclosing Layer 2 turn', () => {
    const merged = mergeDurationIntervals([
      { startMs: 1_000, endMs: 41_000 }, // worker 1: 40s
      { startMs: 21_000, endMs: 71_000 }, // worker 2: 50s (overlaps 20s -> union 70s)
      { startMs: 100_000, endMs: 130_000 }, // worker 3: 30s (disjoint)
    ]);
    expect(merged).toEqual([
      { startMs: 1_000, endMs: 71_000 },
      { startMs: 100_000, endMs: 130_000 },
    ]);
    expect(computeWorkSessionTotalDurationMs({ finishedIntervals: merged })).toBe(100_000);
  });

  it('prevents double-counting when a child run finishes mid-turn inside a still-running live parent turn', () => {
    const priorTurn = { startMs: 500_000, endMs: 560_000 }; // 60s
    const midTurnChild = { startMs: 1_010_000, endMs: 1_050_000 }; // 40s finished inside parent
    const parentLiveStartedAt = 1_000_000;
    const nowMs = 1_090_000; // parent has been live for 90s

    // Only mid-turn child + live parent -> 90s (NOT 130s)
    expect(
      computeWorkSessionTotalDurationMs({
        finishedIntervals: [midTurnChild],
        activeStartedAtMs: [parentLiveStartedAt],
        nowMs,
      }),
    ).toBe(90_000);

    // Prior finished turn + mid-turn child + live parent -> 60s + 90s = 150s
    expect(
      computeWorkSessionTotalDurationMs({
        finishedIntervals: [priorTurn, midTurnChild],
        activeStartedAtMs: [parentLiveStartedAt],
        nowMs,
      }),
    ).toBe(150_000);
  });

  it('ignores stale unfinished runs (finishedAt: undefined) and counts only active live timestamps', () => {
    const intervals = extractFinishedRunIntervals([
      {
        startedAt: '2026-12-28T00:00:00.000Z',
        finishedAt: undefined, // stale unfinished run from yesterday
      },
      {
        startedAt: '2026-12-29T10:00:00.000Z',
        finishedAt: '2026-12-29T10:00:30.000Z', // 30s valid finished run
      },
      {
        startedAt: '2026-12-29T10:05:00.000Z',
        finishedAt: '2026-12-29T10:04:00.000Z', // inverted invalid record
      },
    ]);
    expect(intervals).toHaveLength(1);
    const nowMs = Date.parse('2026-12-29T11:00:15.000Z');
    const liveStartedAt = Date.parse('2026-12-29T11:00:00.000Z'); // 15s live
    expect(
      computeWorkSessionTotalDurationMs({
        finishedIntervals: intervals,
        activeStartedAtMs: [liveStartedAt],
        nowMs,
      }),
    ).toBe(45_000);
  });

  it('falls back to fallbackCompletedDurationMs only when no finished runs exist', () => {
    // No finished intervals -> uses fallback
    expect(
      computeWorkSessionTotalDurationMs({
        finishedIntervals: [],
        fallbackCompletedDurationMs: 42_000,
      }),
    ).toBe(42_000);

    // No finished intervals + active live run -> adds live elapsed onto fallback
    expect(
      computeWorkSessionTotalDurationMs({
        finishedIntervals: [],
        fallbackCompletedDurationMs: 42_000,
        activeStartedAtMs: [1_000_000],
        nowMs: 1_018_000,
      }),
    ).toBe(60_000);

    // Non-empty finished intervals -> ignores fallback
    expect(
      computeWorkSessionTotalDurationMs({
        finishedIntervals: [{ startMs: 0, endMs: 30_000 }],
        fallbackCompletedDurationMs: 99_000,
      }),
    ).toBe(30_000);
  });
});

describe('S-145.2: formatDurationMs edge cases', () => {
  it('formats sub-second, boundary minute carry-over, and hour durations cleanly', () => {
    expect(formatDurationMs(0)).toBe('0ms');
    expect(formatDurationMs(50)).toBe('50ms');
    expect(formatDurationMs(999)).toBe('999ms');
    expect(formatDurationMs(1000)).toBe('1.0s');
    expect(formatDurationMs(59_940)).toBe('59.9s');
    expect(formatDurationMs(59_960)).toBe('1m0s');
    expect(formatDurationMs(119_700)).toBe('2m0s');
    expect(formatDurationMs(119_700)).not.toBe('1m60s');
    expect(formatDurationMs(3_600_000)).toBe('1h0m');
    expect(formatDurationMs(3_665_000)).toBe('1h1m5s');
  });
});

describe('S-145.3: MissionStripComponent total duration rendering', () => {
  it('renders localized total duration when > 0 and omits when undefined or 0', () => {
    const session = makeFakeSession();

    withLocale('en-US', () => {
      const shown = new MissionStripComponent({
        session,
        tasks: [],
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        totalDurationMs: 135_000,
      })
        .render(120)
        .map(stripAnsi)
        .join('\n');
      expect(shown).toContain('total 2m15s');

      for (const emptyDur of [undefined, 0] as const) {
        const omitted = new MissionStripComponent({
          session,
          tasks: [],
          runningSinceByTaskKey: new Map(),
          activeToolByTaskKey: new Map(),
          ...(emptyDur !== undefined ? { totalDurationMs: emptyDur } : {}),
        })
          .render(120)
          .map(stripAnsi)
          .join('\n');
        expect(omitted).not.toContain('total ');
      }
    });

    withLocale('zh-CN', () => {
      const shownZh = new MissionStripComponent({
        session,
        tasks: [],
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        totalDurationMs: 135_000,
      })
        .render(120)
        .map(stripAnsi)
        .join('\n');
      expect(shownZh).toContain('总耗时 2m15s');

      const omittedZh = new MissionStripComponent({
        session,
        tasks: [],
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        totalDurationMs: 0,
      })
        .render(120)
        .map(stripAnsi)
        .join('\n');
      expect(omittedZh).not.toContain('总耗时');
    });
  });

  it('keeps totalDurationMs visible on both wide (120 cols) and narrow (64 cols) widths within visibleWidth bounds', () => {
    const session = makeFakeSession({
      title: 'A very long WorkSession title that must truncate before hiding total duration',
    });

    for (const [locale, expectedText] of [
      ['en-US', 'total 2m15s'],
      ['zh-CN', '总耗时 2m15s'],
    ] as const) {
      withLocale(locale, () => {
        const strip = new MissionStripComponent({
          session,
          tasks: [],
          runningSinceByTaskKey: new Map(),
          activeToolByTaskKey: new Map(),
          totalDurationMs: 135_000,
        });

        for (const width of [120, 64]) {
          const lines = strip.render(width);
          const plain = lines.map(stripAnsi).join('\n');
          expect(plain, `locale=${locale} width=${width}`).toContain(expectedText);
          for (const line of lines) {
            expect(visibleWidth(line), `locale=${locale} width=${width}`).toBeLessThanOrEqual(width);
          }
        }
      });
    }
  });

  it('styles total duration with running green when liveMeta is present and muted slate when idle or done', () => {
    withColorEnv(() => {
      withLocale('en-US', () => {
        const liveMeta: SessionSidebarLiveMeta = {
          startedAt: Date.now() - 10_000,
          waitingApproval: false,
          queuedCount: 0,
        };

        const runningHeader = new MissionStripComponent({
          session: makeFakeSession({ status: 'active' }),
          tasks: [],
          runningSinceByTaskKey: new Map(),
          activeToolByTaskKey: new Map(),
          liveMeta,
          totalDurationMs: 135_000,
        }).render(120)[0]!;
        expect(runningHeader).toContain(`${ANSI_RUNNING_GREEN}total 2m15s`);
        expect(runningHeader).not.toContain(`${ANSI_MUTED_SLATE}total 2m15s`);

        for (const idleStatus of ['active', 'done'] as const) {
          const idleHeader = new MissionStripComponent({
            session: makeFakeSession({ status: idleStatus }),
            tasks: [],
            runningSinceByTaskKey: new Map(),
            activeToolByTaskKey: new Map(),
            totalDurationMs: 135_000,
          }).render(120)[0]!;
          expect(idleHeader, `status=${idleStatus}`).toContain(`${ANSI_MUTED_SLATE}total 2m15s`);
          expect(idleHeader, `status=${idleStatus}`).not.toContain(`${ANSI_RUNNING_GREEN}total 2m15s`);
        }
      });
    });
  });
});

describe('S-145.4: ComposerDockComponent session total duration vs Main lastDurationMs', () => {
  it('renders sessionTotalDurationMs in WorkSession mode and never leaks unrelated lastDurationMs', () => {
    const tui = new TUI(new MemoryTerminal(120, 30));

    withLocale('en-US', () => {
      const withTotal = new ComposerDockComponent(
        tui,
        makeComposerStatus({
          hasActiveWorkSession: true,
          contextLabel: 'S-145 · active',
          sessionTotalDurationMs: 195_000,
          lastDurationMs: 7_500,
        }),
      );
      const rendered = stripAnsi(withTotal.render(120).join('\n'));
      expect(rendered).toContain('total 3m15s');
      expect(rendered).not.toContain('7.5s');

      // When sessionTotalDurationMs is undefined or 0, never fall back to lastDurationMs
      for (const emptyTotal of [undefined, 0] as const) {
        const noTotal = new ComposerDockComponent(
          tui,
          makeComposerStatus({
            hasActiveWorkSession: true,
            contextLabel: 'S-145 · active',
            ...(emptyTotal !== undefined ? { sessionTotalDurationMs: emptyTotal } : {}),
            lastDurationMs: 7_500,
          }),
        );
        const noTotalRendered = stripAnsi(noTotal.render(120).join('\n'));
        expect(noTotalRendered).not.toContain('total ');
        expect(noTotalRendered).not.toContain('7.5s');
      }
    });

    withLocale('zh-CN', () => {
      const withTotalZh = new ComposerDockComponent(
        tui,
        makeComposerStatus({
          hasActiveWorkSession: true,
          contextLabel: 'S-145 · active',
          sessionTotalDurationMs: 195_000,
          lastDurationMs: 7_500,
        }),
      );
      const renderedZh = stripAnsi(withTotalZh.render(120).join('\n'));
      expect(renderedZh).toContain('总耗时 3m15s');
      expect(renderedZh).not.toContain('7.5s');
    });
  });

  it('preserves lastDurationMs display when in Main session (hasActiveWorkSession: false)', () => {
    const tui = new TUI(new MemoryTerminal(120, 30));

    withLocale('en-US', () => {
      const mainDock = new ComposerDockComponent(
        tui,
        makeComposerStatus({
          hasActiveWorkSession: false,
          contextLabel: 'Main (sage)',
          lastDurationMs: 7_500,
          sessionTotalDurationMs: 195_000,
        }),
      );
      const rendered = stripAnsi(mainDock.render(120).join('\n'));
      expect(rendered).toContain('7.5s');
      expect(rendered).not.toContain('total 3m15s');
    });
  });
});

describe('S-145.5: SQLite + WorkSessionService + OrcTuiController integration', () => {
  it('computes exact merged duration across persisted multi-turn runs, overlapping delegations, and stale unfinished runs, surviving fresh controllers', async () => {
    const dir = await makeTempDir('orc-s145-persist-');
    const dbPath = path.join(dir, 'orc.db');
    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    let wsId = '';
    let wsCode = '';
    let handoffOnlyWsId = '';

    try {
      seedProvider(app1);
      const ws = app1.workSessions.createWorkSession({
        title: 'Multi-turn persisted duration',
        goal: 'Verify merged total duration survives restarts',
        preset: 'ship',
      });
      wsId = ws.id;
      wsCode = ws.code;

      // Turn 1: 08:00:00 -> 08:01:00 (60s)
      const run1 = app1.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });
      app1.store.finishRun(run1.id, { status: 'completed' });

      // Overlapping role delegation extending Turn 1: 08:00:20 -> 08:01:30 (union for Turn 1 = 90s)
      const dlg1 = app1.store.createRoleDelegation({
        domainId: ws.domainId,
        parentSessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        roleId: 'explorer',
        mode: 'sync',
        prompt: 'Inspect schema',
        bindingLabel: 'native:gpt-4o',
      });
      app1.store.updateRoleDelegation(dlg1.id, {
        status: 'completed',
        finishedAt: '2026-12-29T08:01:30.000Z',
        durationMs: 70_000,
      });

      // Turn 2 after ~2h idle gap: 10:00:00 -> 10:00:45 (45s)
      const run2 = app1.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });
      app1.store.finishRun(run2.id, { status: 'completed' });

      // Nested L3 task run inside Turn 2: 10:00:10 -> 10:00:35 (0 additional ms)
      const run3 = app1.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });
      app1.store.finishRun(run3.id, { status: 'completed' });

      // Stale unfinished running run (finished_at IS NULL) — must be ignored
      const staleRun = app1.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });

      // Set deterministic timestamps in SQLite
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb
          .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
          .run('2026-12-29T08:00:00.000Z', '2026-12-29T08:01:00.000Z', run1.id);
        rawDb
          .prepare('UPDATE role_delegations SET started_at = ?, finished_at = ? WHERE id = ?')
          .run('2026-12-29T08:00:20.000Z', '2026-12-29T08:01:30.000Z', dlg1.id);
        rawDb
          .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
          .run('2026-12-29T10:00:00.000Z', '2026-12-29T10:00:45.000Z', run2.id);
        rawDb
          .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
          .run('2026-12-29T10:00:10.000Z', '2026-12-29T10:00:35.000Z', run3.id);
        rawDb
          .prepare('UPDATE runs SET started_at = ?, finished_at = NULL WHERE id = ?')
          .run('2026-12-29T07:00:00.000Z', staleRun.id);
      } finally {
        rawDb.close();
      }

      // Create a pending handoff so inbox Context tab can inspect this session
      app1.store.createSessionHandoff({
        domainId: ws.domainId,
        workSessionId: ws.id,
        workSessionStatus: ws.status,
        outcome: 'done',
        headline: 'Persisted duration check ready',
        summaryMarkdown: 'Summary body for inbox verification.',
        summarySource: 'heuristic',
        durationMs: 999_000, // Finished runs take precedence over fallback
      });

      // Second session with ONLY handoff duration (no finished runs) -> verifies SQLite fallback
      const handoffOnlyWs = app1.workSessions.createWorkSession({
        title: 'Handoff fallback only',
        goal: 'Verify SQLite fallback when no finished runs exist',
      });
      handoffOnlyWsId = handoffOnlyWs.id;
      app1.store.createSessionHandoff({
        domainId: handoffOnlyWs.domainId,
        workSessionId: handoffOnlyWs.id,
        workSessionStatus: handoffOnlyWs.status,
        outcome: 'done',
        headline: 'Fallback duration handoff',
        summaryMarkdown: 'Fallback test',
        summarySource: 'heuristic',
        durationMs: 85_000,
      });

      // 90s (Turn 1 + delegation union) + 45s (Turn 2 + nested L3) = 135_000ms = 2m15s
      expect(app1.workSessions.getWorkSessionTotalDurationMs(ws.id)).toBe(135_000);
      expect(app1.workSessions.getWorkSessionDurationSummary(ws.id).finishedIntervals).toHaveLength(2);
      expect(app1.workSessions.getWorkSessionTotalDurationMs(handoffOnlyWs.id)).toBe(85_000);
    } finally {
      await app1.close();
    }

    // Reopen fresh OrcApp + fresh OrcTuiController instances against the same SQLite DB
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    let ctrl1: OrcTuiController | undefined;
    let ctrl2: OrcTuiController | undefined;
    try {
      expect(app2.workSessions.getWorkSessionTotalDurationMs(wsId)).toBe(135_000);
      expect(app2.workSessions.getWorkSessionTotalDurationMs(handoffOnlyWsId)).toBe(85_000);

      // Fresh controller #1 (en-US): MissionStrip + ComposerDock + $session show + inbox Context tab
      await withLocale('en-US', async () => {
        const term1 = new MemoryTerminal(130, 38);
        ctrl1 = new OrcTuiController(app2, {
          cwd: dir,
          terminal: term1,
          language: 'en-US',
          autoSummaryOnFinish: false,
        });
        ctrl1.tui.start();
        await ctrl1.handleSubmit(`$session use ${wsCode}`);

        const stripPlain = stripAnsi(ctrl1.missionStrip.render(120).join('\n'));
        expect(stripPlain).toContain('total 2m15s');

        const composerPlain = stripAnsi(ctrl1.composer.render(120).join('\n'));
        expect(composerPlain).toContain('total 2m15s');

        await ctrl1.handleSubmit('$session show');
        const feedPlain = stripAnsi(ctrl1.feed.render(120).join('\n'));
        expect(feedPlain).toContain('Total Duration: 2m15s');

        // Open inbox overlay and switch to Context tab via Ctrl+O
        await ctrl1.handleSubmit('$inbox');
        let inboxPlain = stripAnsi(ctrl1.tui.render(130).join('\n'));
        for (let step = 0; step < 3 && !inboxPlain.includes('Total Duration: 2m15s'); step += 1) {
          term1.sendInput('\x0f');
          inboxPlain = stripAnsi(ctrl1.tui.render(130).join('\n'));
        }
        expect(inboxPlain).toContain('Total Duration: 2m15s');
      });

      ctrl1?.stop();
      ctrl1 = undefined;
    } finally {
      ctrl1?.stop();
      await app2.close();
    }

    // Fresh app + fresh OrcTuiController #2 (zh-CN): survives fresh instance & renders localized total duration
    const app3 = createOrcApp({
      dbPath,
      homeDir: dir,
      language: 'zh-CN',
      bridge: new FakeBridge(),
    });
    try {
      await withLocale('zh-CN', async () => {
        const term2 = new MemoryTerminal(130, 38);
        ctrl2 = new OrcTuiController(app3, {
          cwd: dir,
          terminal: term2,
          language: 'zh-CN',
          autoSummaryOnFinish: false,
        });
        ctrl2.tui.start();
        await ctrl2.handleSubmit(`$session use ${wsCode}`);

        expect(stripAnsi(ctrl2.missionStrip.render(120).join('\n'))).toContain('总耗时 2m15s');
        expect(stripAnsi(ctrl2.composer.render(120).join('\n'))).toContain('总耗时 2m15s');

        await ctrl2.handleSubmit('$inbox');
        let inboxZhPlain = stripAnsi(ctrl2.tui.render(130).join('\n'));
        for (let step = 0; step < 3 && !inboxZhPlain.includes('总耗时'); step += 1) {
          term2.sendInput('\x0f');
          inboxZhPlain = stripAnsi(ctrl2.tui.render(130).join('\n'));
        }
        expect(inboxZhPlain).toContain('总耗时');
        expect(inboxZhPlain).toContain('2m15s');
      });
    } finally {
      ctrl2?.stop();
      await app3.close();
    }
  });

  it('adds live active run elapsed time on top of historical finished runs', async () => {
    const dir = await makeTempDir('orc-s145-live-');
    const dbPath = path.join(dir, 'orc.db');
    const runGate = new Deferred<string>();
    let liveRunStarted = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('live-duration-probe')) {
        liveRunStarted = true;
        return { text: await runGate.promise };
      }
      return { text: `ok: ${req.input}` };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Live duration accumulation',
        goal: 'Add live run elapsed time on top of finished historical runs',
        preset: 'ship',
      });

      // Historical finished run: 120_450ms -> displays as 2m0s when idle
      const histRun = app.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });
      app.store.finishRun(histRun.id, { status: 'completed' });
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb
          .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
          .run('2026-12-29T08:00:00.000Z', '2026-12-29T08:02:00.450Z', histRun.id);
      } finally {
        rawDb.close();
      }

      // Deterministic service-level check: 120_450ms historical + 30_000ms live = 150_450ms
      const fixedNow = Date.parse('2026-12-29T09:00:30.000Z');
      expect(
        app.workSessions.getWorkSessionTotalDurationMs(ws.id, [fixedNow - 30_000], fixedNow),
      ).toBe(150_450);

      // End-to-end live active run in OrcTuiController
      await withLocale('en-US', async () => {
        const term = new MemoryTerminal(130, 38);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'en-US',
          autoSummaryOnFinish: false,
        });
        void ctrl.run();
        await ctrl.handleSubmit(`$session use ${ws.code}`);

        // Before live run: idle shows historical 2m0s
        expect(stripAnsi(ctrl.missionStrip.render(120).join('\n'))).toContain('total 2m0s');

        // Start a live turn in this WorkSession
        const submitPromise = ctrl.handleSubmit('live-duration-probe');
        await waitFor(() => liveRunStarted && Boolean(app.workSessionRunner.getLiveView(ws.id)));

        // As live elapsed time exceeds ~50ms on top of 120_450ms (>= 120_500ms -> rounds to 121s = 2m1s),
        // MissionStrip and ComposerDock reflect historical + live elapsed time
        await waitFor(() => {
          const stripText = stripAnsi(ctrl!.missionStrip.render(120).join('\n'));
          const composerText = stripAnsi(ctrl!.composer.render(120).join('\n'));
          return /total 2m[1-9]\d*s/u.test(stripText) && /total 2m[1-9]\d*s/u.test(composerText);
        }, 3000);

        const liveView = app.workSessionRunner.getLiveView(ws.id)!;
        const combinedMs = app.workSessions.getWorkSessionTotalDurationMs(
          ws.id,
          [liveView.startedAt],
        );
        expect(combinedMs).toBeGreaterThan(120_450);

        runGate.resolve('Live probe finished');
        await submitPromise;
      });
    } finally {
      runGate.resolve('cleanup');
      ctrl?.stop();
      await app.close();
    }
  });

  it('ignores idle waiting_approval proposals and stale in_progress DB tasks with no active in-memory worker, renders muted, and avoids duplicate duration queries in refreshUi', async () => {
    const dir = await makeTempDir('orc-s145-static-tasks-');
    const dbPath = path.join(dir, 'orc.db');
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Idle proposal and stale task duration guard',
        goal: 'Static DB task updatedAt must not inflate total duration',
        preset: 'ship',
      });

      // Finished 90s run -> 1m30s
      const finishedRun = app.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });
      app.store.finishRun(finishedRun.id, { status: 'completed' });

      // Idle waiting_approval proposal task (updated_at 2h ago)
      const proposalTask = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'P1',
        taskKind: 'proposal',
        title: 'Proposed follow-up waiting for user approval',
        roleId: 'reviewer',
        status: 'waiting_approval',
      });

      // Stale in_progress task (updated_at 3h ago) with no active in-memory worker
      const staleInProgressTask = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'T2',
        title: 'Stale in-progress task from previous process',
        roleId: 'fixer',
        status: 'in_progress',
      });

      const nowMs = Date.now();
      const twoHoursAgoIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
      const threeHoursAgoIso = new Date(nowMs - 3 * 60 * 60 * 1000).toISOString();
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb
          .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
          .run('2026-12-29T08:00:00.000Z', '2026-12-29T08:01:30.000Z', finishedRun.id);
        rawDb
          .prepare('UPDATE session_tasks SET updated_at = ? WHERE id = ?')
          .run(twoHoursAgoIso, proposalTask.id);
        rawDb
          .prepare('UPDATE session_tasks SET updated_at = ? WHERE id = ?')
          .run(threeHoursAgoIso, staleInProgressTask.id);
      } finally {
        rawDb.close();
      }

      await withLocale('en-US', async () => {
        const term = new MemoryTerminal(130, 38);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'en-US',
          autoSummaryOnFinish: false,
        });
        ctrl.tui.start();
        await ctrl.handleSubmit(`$session use ${ws.code}`);

        const durationSummarySpy = vi.spyOn(app.workSessions, 'getWorkSessionDurationSummary');
        durationSummarySpy.mockClear();
        ctrl.refreshUi();
        expect(durationSummarySpy).toHaveBeenCalledTimes(1);
        durationSummarySpy.mockRestore();

        withColorEnv(() => {
          const stripLines = ctrl!.missionStrip.render(120);
          const stripHeader = stripLines[0]!;
          const stripPlain = stripAnsi(stripLines.join('\n'));
          const composerPlain = stripAnsi(ctrl!.composer.render(120).join('\n'));

          // Must display exact 1m30s (NOT 2h/3h from static task updated_at)
          expect(stripPlain).toContain('total 1m30s');
          expect(composerPlain).toContain('total 1m30s');
          expect(stripPlain).not.toMatch(/total [23]h/u);
          expect(composerPlain).not.toMatch(/total [23]h/u);

          // Must render muted slate (not green running color) in MissionStrip
          expect(stripHeader).toContain(`${ANSI_MUTED_SLATE}total 1m30s`);
          expect(stripHeader).not.toContain(`${ANSI_RUNNING_GREEN}total 1m30s`);
        });
      });
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Component, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import type { SessionTaskTreeSnapshot } from '../src/app/session-task-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  COMPACT_MAX_TODO_ROWS,
  MissionStripComponent,
  selectVisibleTaskRowIndices,
} from '../src/cli/tui/components/mission-strip.js';
import { SplitWorkspaceComponent } from '../src/cli/tui/components/split-workspace.js';
import { StatusLineComponent } from '../src/cli/tui/components/status-line.js';
import { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import { withLocale } from '../src/domain/i18n.js';
import type {
  SessionTask,
  SessionTaskStatus,
  SessionTaskSummary,
  SessionTaskTreeInput,
  SessionTaskTreeNode,
  WorkSession,
} from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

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

  constructor(columns = 130, rows = 42) {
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

interface TreeSpec {
  readonly id?: string;
  readonly key?: string;
  readonly title: string;
  readonly status: SessionTaskStatus;
  readonly error?: string;
  readonly children?: readonly TreeSpec[];
}

function makeFakeSession(overrides?: Partial<WorkSession>): WorkSession {
  const now = '2026-12-29T07:00:00.000Z';
  return {
    id: 'ws_s15',
    domainId: 'dom_1',
    code: 'S-15',
    title: 'MissionStrip Todos Priority Windowing',
    goal: 'Keep active tasks visible in MissionStrip',
    status: 'active',
    policy: {
      style: 'sage',
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'strict',
    },
    autoCreated: false,
    cwd: '/tmp/orc',
    transcriptSessionId: 'ses_s15',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function buildSnapshot(specs: readonly TreeSpec[], scopeId = 'ws_s15'): SessionTaskTreeSnapshot {
  const now = '2026-12-29T07:00:00.000Z';
  let seq = 0;
  const flat: SessionTask[] = [];
  const counts: Record<SessionTaskStatus, number> = {
    pending: 0,
    in_progress: 0,
    waiting_approval: 0,
    done: 0,
    blocked: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  };

  const buildNode = (
    spec: TreeSpec,
    parentId: string | undefined,
    position: number,
    depth: number,
  ): SessionTaskTreeNode => {
    seq += 1;
    const id = spec.id ?? `task_${seq}`;
    const base: SessionTask = {
      id,
      scopeType: 'work_session',
      scopeId,
      ...(spec.key ? { key: spec.key } : {}),
      ...(parentId ? { parentId } : {}),
      position,
      title: spec.title,
      objective: spec.title,
      acceptance: '',
      dependsOn: [],
      status: spec.status,
      artifacts: [],
      ...(spec.error ? { error: spec.error } : {}),
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    flat.push(base);
    counts[spec.status] += 1;
    const children = (spec.children ?? []).map((child, idx) =>
      buildNode(child, id, idx, depth + 1),
    );
    return {
      ...base,
      depth,
      children,
    };
  };

  const roots = specs.map((spec, idx) => buildNode(spec, undefined, idx, 0));
  const summary: SessionTaskSummary = {
    total: flat.length,
    pending: counts.pending,
    inProgress: counts.in_progress,
    waitingApproval: counts.waiting_approval,
    done: counts.done,
    blocked: counts.blocked,
    failed: counts.failed,
    cancelled: counts.cancelled,
    skipped: counts.skipped,
  };

  return {
    scopeType: 'work_session',
    scopeId,
    roots,
    flat,
    summary,
  };
}

/**
 * Reproduces the exact S-15 22-task shape:
 * - 13 done tasks
 * - 6 skipped split-parent containers nested up to depth 3
 * - 1 in_progress leaf at flat index 19 (20th item)
 * - 2 upcoming pending siblings at flat indices 20 and 21
 */
function buildS15Specs(): TreeSpec[] {
  return [
    {
      key: 'P1',
      title: 'Phase 1: Explore & Baseline (split)',
      status: 'skipped', // idx 0 (skipped #1)
      children: [
        { key: 'T1', title: 'Audit mission-strip layout', status: 'done' }, // idx 1 (done #1)
        { key: 'T2', title: 'Audit split-workspace clipping', status: 'done' }, // idx 2 (done #2)
        {
          key: 'P1B',
          title: 'Sub-phase 1B: i18n catalog checks (split)',
          status: 'skipped', // idx 3 (skipped #2)
          children: [
            { key: 'T3', title: 'Verify EN keys', status: 'done' }, // idx 4 (done #3)
            { key: 'T4', title: 'Verify ZH keys', status: 'done' }, // idx 5 (done #4)
          ],
        },
      ],
    },
    {
      key: 'P2',
      title: 'Phase 2: Core Data & Service (split)',
      status: 'skipped', // idx 6 (skipped #3)
      children: [
        { key: 'T5', title: 'Verify DAG persistence', status: 'done' }, // idx 7 (done #5)
        { key: 'T6', title: 'Verify task tree ordering', status: 'done' }, // idx 8 (done #6)
        { key: 'T7', title: 'Verify status transitions', status: 'done' }, // idx 9 (done #7)
        { key: 'T8', title: 'Verify summary counters', status: 'done' }, // idx 10 (done #8)
        { key: 'T9', title: 'Verify sidebar sync', status: 'done' }, // idx 11 (done #9)
        { key: 'T10', title: 'Verify board tab rendering', status: 'done' }, // idx 12 (done #10)
        { key: 'T11', title: 'Verify live timer tracking', status: 'done' }, // idx 13 (done #11)
      ],
    },
    {
      key: 'P3',
      title: 'Phase 3: TUI Rendering Overhaul (split)',
      status: 'skipped', // idx 14 (skipped #4, depth 0)
      children: [
        {
          key: 'P3A',
          title: 'Sub-phase 3A: Priority Windowing (split)',
          status: 'skipped', // idx 15 (skipped #5, depth 1)
          children: [
            { key: 'T12', title: 'Extract pure selector helper', status: 'done' }, // idx 16 (done #12, depth 2)
            {
              key: 'P3A1',
              title: 'Batch 3A.1: Connector & Height Integration (split)',
              status: 'skipped', // idx 17 (skipped #6, depth 2)
              children: [
                { key: 'T13', title: 'Build induced visible sub-forest', status: 'done' }, // idx 18 (done #13, depth 3)
                { key: 'T14', title: 'Implement viewport-safe Ctrl+O expansion', status: 'in_progress' }, // idx 19 (in_progress, depth 3)
                { key: 'T15', title: 'Add s136 regression test suite', status: 'pending' }, // idx 20 (pending #1, depth 3)
                { key: 'T16', title: 'Run full typecheck & vitest verification', status: 'pending' }, // idx 21 (pending #2, depth 3)
              ],
            },
          ],
        },
      ],
    },
  ];
}

function specsToTreeInputs(specs: readonly TreeSpec[]): SessionTaskTreeInput[] {
  return specs.map((spec) => ({
    ...(spec.key ? { key: spec.key } : {}),
    title: spec.title,
    status: spec.status,
    ...(spec.children ? { children: specsToTreeInputs(spec.children) } : {}),
  }));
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

describe('Slice 136: MissionStrip Todos priority-aware windowing & viewport-safe Ctrl+O expansion', () => {
  it('prioritizes running task, ancestor context, and next pending steps in compact mode for S-15 22-task tree', () => {
    withLocale('en-US', () => {
      const session = makeFakeSession();
      const snapshot = buildSnapshot(buildS15Specs());
      expect(snapshot.summary.total).toBe(22);
      expect(snapshot.summary.done).toBe(13);
      expect(snapshot.summary.skipped).toBe(6);
      expect(snapshot.summary.inProgress).toBe(1);
      expect(snapshot.summary.pending).toBe(2);
      expect(COMPACT_MAX_TODO_ROWS).toBe(6);

      const strip = new MissionStripComponent({
        session,
        tasks: snapshot.flat,
        taskTree: snapshot,
        runningSinceByTaskKey: new Map([['T14', Date.now() - 12_000]]),
        activeToolByTaskKey: new Map([['T14', 'edit_file']]),
        expandDetails: false,
      });

      const lines = strip.render(120);
      const plain = lines.map(stripAnsi).join('\n');

      // Header advertises expand in compact mode
      expect(plain).toContain('· Ctrl+O expand · Ctrl+B board');
      expect(plain).not.toContain('Ctrl+O collapse');

      // Running task at index 19, its ancestor chain (P3 -> P3A -> P3A1), and both upcoming pending tasks (T15, T16) are shown!
      expect(plain).toContain('[P3]');
      expect(plain).toContain('[P3A]');
      expect(plain).toContain('[P3A1]');
      expect(plain).toContain('[T14]');
      expect(plain).toContain('Implement viewport-safe Ctrl+O expansion');
      expect(plain).toContain('[T15]');
      expect(plain).toContain('[T16]');

      // Early completed history must NOT crowd out active/upcoming work
      expect(plain).not.toContain('[T1]');
      expect(plain).not.toContain('[T2]');

      // Focused hidden footer reflects exact hidden count (22 - 6 = 16) and mentions Ctrl+O expand
      expect(plain).toContain('16 steps hidden (active/next shown · Ctrl+O expand · Ctrl+B board)');
    });
  });

  it('removes the 16-row ceiling when expanded (standalone and inside OrcTuiController on a 42-row terminal)', async () => {
    await withLocale('en-US', async () => {
      const session = makeFakeSession();
      const snapshot = buildSnapshot(buildS15Specs());

      // 1. Standalone expanded render without maxHeight: all 22 tasks render, zero hidden footer
      const strip = new MissionStripComponent({
        session,
        tasks: snapshot.flat,
        taskTree: snapshot,
        runningSinceByTaskKey: new Map([['T14', Date.now() - 8_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: true,
      });
      const standaloneLines = strip.render(120);
      const standalonePlain = standaloneLines.map(stripAnsi).join('\n');
      expect(standalonePlain).toContain('· Ctrl+O collapse · Ctrl+B board');
      expect(standalonePlain).not.toContain('more steps');
      expect(standalonePlain).not.toContain('steps hidden');
      for (const key of ['P1', 'T1', 'P1B', 'T4', 'P2', 'T11', 'P3', 'P3A', 'P3A1', 'T13', 'T14', 'T15', 'T16']) {
        expect(standalonePlain, `missing [${key}] in standalone expanded render`).toContain(`[${key}]`);
      }
      // Verify standard tree connectors when all nodes are visible
      expect(standalonePlain).toContain('├─ ');
      expect(standalonePlain).toContain('└─ ');
      expect(standalonePlain).not.toContain('↳ ');

      // 2. End-to-end inside OrcTuiController + SplitWorkspaceComponent on a 42-row terminal
      const dir = await makeTempDir('orc-s136-42row-');
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
      let ctrl: OrcTuiController | undefined;
      try {
        seedProvider(app);
        const ws = app.workSessions.createWorkSession({
          title: 'S-15 Full Expand Session',
          goal: 'Verify all 22 tasks render in expanded mode',
          preset: 'ship',
        });
        app.sessionTasks.setTree('work_session', ws.id, specsToTreeInputs(buildS15Specs()));

        const term = new MemoryTerminal(130, 42);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'en-US',
          autoSummaryOnFinish: false,
        });
        ctrl.tui.start();
        await ctrl.handleSubmit(`$session use ${ws.code}`);
        ctrl.feed.addNotice('info', 'Feed anchor', 'Visible feed line');

        // Compact first: shows focused 6 rows + Ctrl+O expand
        const compactScreen = stripAnsi(ctrl.tui.render(130).join('\n'));
        expect(compactScreen).toContain('Ctrl+O expand');
        expect(compactScreen).toContain('[T14]');
        expect(compactScreen).toContain('16 steps hidden');

        // Toggle Ctrl+O -> expanded mode shows ALL 22 tasks and switches header to Ctrl+O collapse
        term.sendInput('\x0f');
        expect(ctrl.feed.getExpandDetails()).toBe(true);
        const expandedLines = ctrl.tui.render(130);
        expect(expandedLines.length).toBe(42);
        const expandedPlain = expandedLines.map(stripAnsi).join('\n');

        expect(expandedPlain).toContain(ws.code);
        expect(expandedPlain).toContain('Ctrl+O collapse');
        expect(expandedPlain).not.toContain('more steps');
        expect(expandedPlain).not.toContain('steps hidden');
        for (const key of ['P1', 'T1', 'T5', 'T11', 'P3', 'P3A', 'P3A1', 'T14', 'T15', 'T16']) {
          expect(expandedPlain, `missing [${key}] in 42-row expanded TUI`).toContain(`[${key}]`);
        }
        expect(ctrl.workspaceLayout.getFeedViewportRows()).toBeGreaterThanOrEqual(3);
      } finally {
        ctrl?.stop();
        await app.close();
      }
    });
  });

  it('preserves session header, >=3 feed rows, running task visibility, and accurate viewport footer on short terminals and 40-task trees', async () => {
    await withLocale('en-US', async () => {
      const dir = await makeTempDir('orc-s136-short-');
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
      let ctrl: OrcTuiController | undefined;
      try {
        seedProvider(app);
        const ws = app.workSessions.createWorkSession({
          title: 'Short Terminal Guard',
          goal: 'Never clip session header or crush feed',
          preset: 'ship',
        });

        // Build a 40-task tree: 35 done, 1 running at #36, 4 pending at #37..#40
        const fortySpecs: TreeSpec[] = [];
        for (let i = 1; i <= 35; i += 1) {
          fortySpecs.push({ key: `T${i}`, title: `Completed step ${i}`, status: 'done' });
        }
        fortySpecs.push({ key: 'T36', title: 'Active critical worker step', status: 'in_progress' });
        for (let i = 37; i <= 40; i += 1) {
          fortySpecs.push({ key: `T${i}`, title: `Upcoming follow-up ${i}`, status: 'pending' });
        }
        app.sessionTasks.setTree('work_session', ws.id, specsToTreeInputs(fortySpecs));

        // Short 24-row terminal with expandDetails=true
        const term = new MemoryTerminal(130, 24);
        ctrl = new OrcTuiController(app, {
          cwd: dir,
          terminal: term,
          language: 'en-US',
          autoSummaryOnFinish: false,
        });
        ctrl.tui.start();
        await ctrl.handleSubmit(`$session use ${ws.code}`);
        ctrl.feed.addUserMessage('Important user message in feed', 'chat');
        ctrl.feed.addNotice('info', 'Feed Status', 'Feed must stay readable');

        // Press Ctrl+O to expand
        term.sendInput('\x0f');
        expect(ctrl.feed.getExpandDetails()).toBe(true);

        const renderedLines = ctrl.tui.render(130);
        expect(renderedLines.length).toBe(24);
        const plain = renderedLines.map(stripAnsi).join('\n');

        // Session header is NEVER clipped
        expect(plain).toContain(ws.code);
        expect(plain).toContain('Short Terminal Guard');

        // Feed still gets >= 3 rows
        expect(ctrl.workspaceLayout.getFeedViewportRows()).toBeGreaterThanOrEqual(3);

        // Running task and upcoming pending remain visible despite 35 done tasks ahead
        expect(plain).toContain('[T36]');
        expect(plain).toContain('Active critical worker step');
        expect(plain).toContain('[T37]');

        // Footer states viewport height + Ctrl+B board and MUST NOT suggest Ctrl+O!
        const footerLine = renderedLines
          .map(stripAnsi)
          .find((line) => line.includes('viewport height'));
        expect(footerLine, 'expected viewport-height footer line').toBeDefined();
        expect(footerLine).toContain('Ctrl+B board');
        expect(footerLine).not.toContain('Ctrl+O');
      } finally {
        ctrl?.stop();
        await app.close();
      }
    });
  });

  it('enforces priority order: attached > waiting_approval > deepest active leaves > active containers > failed > blocked, with orphan ↳ connector', () => {
    withLocale('en-US', () => {
      // 1. Attached beats waiting_approval & in_progress when budget = 2
      const prioritySpecs: TreeSpec[] = [
        { key: 'T1', title: 'Done 1', status: 'done' },
        { key: 'T2', title: 'Done 2', status: 'done' },
        { key: 'T3', title: 'Running task', status: 'in_progress' },
        { key: 'T4', title: 'Approval task', status: 'waiting_approval' },
        { key: 'T5', title: 'Attached task', status: 'pending' },
        { key: 'T6', title: 'Failed task', status: 'failed', error: 'exit 1' },
        { key: 'T7', title: 'Blocked task', status: 'blocked' },
      ];
      const prioritySnap = buildSnapshot(prioritySpecs);

      const selTop2 = selectVisibleTaskRowIndices(prioritySnap.roots, 2, {
        attachedKey: 'T5',
      });
      expect(selTop2.selectedIndices.map((i) => selTop2.flat[i]!.node.key)).toEqual(['T4', 'T5']);

      const selTop5 = selectVisibleTaskRowIndices(prioritySnap.roots, 5, {
        attachedKey: 'T5',
      });
      expect(selTop5.selectedIndices.map((i) => selTop5.flat[i]!.node.key)).toEqual([
        'T3',
        'T4',
        'T5',
        'T6',
        'T7',
      ]);

      // 2. Failed beats blocked when only 1 slot remains after done history
      const failBlockSpecs: TreeSpec[] = [
        { key: 'D1', title: 'Done 1', status: 'done' },
        { key: 'D2', title: 'Done 2', status: 'done' },
        { key: 'B1', title: 'Blocked downstream 1', status: 'blocked' },
        { key: 'B2', title: 'Blocked downstream 2', status: 'blocked' },
        { key: 'F1', title: 'Root cause failure', status: 'failed', error: 'boom' },
      ];
      const failBlockSnap = buildSnapshot(failBlockSpecs);
      const selFailFirst = selectVisibleTaskRowIndices(failBlockSnap.roots, 1);
      expect(selFailFirst.selectedIndices.map((i) => selFailFirst.flat[i]!.node.key)).toEqual(['F1']);

      // 3. Parallel active tasks: deepest leaves beat active parent containers, and orphan deep slices use `↳ `
      const parallelSpecs: TreeSpec[] = [
        {
          key: 'C1',
          title: 'Active container 1',
          status: 'in_progress',
          children: [
            {
              key: 'C1A',
              title: 'Nested active sub-container',
              status: 'in_progress',
              children: [
                { key: 'L1', title: 'Active leaf 1', status: 'in_progress' },
                { key: 'L2', title: 'Active leaf 2', status: 'in_progress' },
              ],
            },
          ],
        },
        {
          key: 'C2',
          title: 'Active container 2',
          status: 'in_progress',
          children: [
            { key: 'L3', title: 'Active leaf 3', status: 'in_progress' },
            { key: 'L4', title: 'Active leaf 4', status: 'in_progress' },
          ],
        },
      ];
      const parallelSnap = buildSnapshot(parallelSpecs);
      const selLeavesOnly = selectVisibleTaskRowIndices(parallelSnap.roots, 4);
      expect(selLeavesOnly.selectedIndices.map((i) => selLeavesOnly.flat[i]!.node.key)).toEqual([
        'L1',
        'L2',
        'L3',
        'L4',
      ]);

      // Render under tight maxHeight so only 3 orphan leaves fit -> must render with `↳ ` connector
      const tightStrip = new MissionStripComponent({
        session: makeFakeSession(),
        tasks: parallelSnap.flat,
        taskTree: parallelSnap,
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      });
      // nonTodoChromeRows = 4 + 1 footer = 5; maxHeight = 8 => 3 todo rows (L1, L2, L3, all orphans at depth >= 1)
      const tightLines = tightStrip.renderWithinHeight(100, 8);
      expect(tightLines.length).toBeLessThanOrEqual(8);
      const tightPlain = tightLines.map(stripAnsi).join('\n');
      expect(tightPlain).toContain('↳ ');
      expect(tightPlain).toContain('[L1]');
      expect(tightPlain).toContain('[L2]');
      expect(tightPlain).toContain('[L3]');
      expect(tightPlain).not.toContain('[C1]');

      // 4. Live-running task via runningSinceByTaskKey (even if status still pending) is prioritized
      const liveSpecs: TreeSpec[] = Array.from({ length: 10 }, (_, idx) => ({
        key: `K${idx + 1}`,
        title: `Task ${idx + 1}`,
        status: idx < 8 ? 'done' : 'pending',
      }));
      const liveSnap = buildSnapshot(liveSpecs);
      const selLive = selectVisibleTaskRowIndices(liveSnap.roots, 1, {
        runningSinceByTaskKey: new Map([['K10', Date.now() - 3_000]]),
      });
      expect(selLive.selectedIndices.map((i) => selLive.flat[i]!.node.key)).toEqual(['K10']);
    });
  });

  it('handles fresh all-pending and all-done 12-task trees cleanly in compact mode', () => {
    withLocale('en-US', () => {
      const session = makeFakeSession();

      // Fresh all-pending 12-task tree -> first 6 + trailing "+6 more steps"
      const pendingSpecs: TreeSpec[] = Array.from({ length: 12 }, (_, i) => ({
        key: `P${i + 1}`,
        title: `Pending step ${i + 1}`,
        status: 'pending',
      }));
      const pendingSnap = buildSnapshot(pendingSpecs);
      const pendingSel = selectVisibleTaskRowIndices(pendingSnap.roots, COMPACT_MAX_TODO_ROWS);
      expect(pendingSel.selectedIndices).toEqual([0, 1, 2, 3, 4, 5]);
      expect(pendingSel.hiddenBefore).toBe(0);
      expect(pendingSel.hiddenMiddle).toBe(0);
      expect(pendingSel.hiddenAfter).toBe(6);

      const pendingPlain = new MissionStripComponent({
        session,
        tasks: pendingSnap.flat,
        taskTree: pendingSnap,
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      })
        .render(120)
        .map(stripAnsi)
        .join('\n');
      expect(pendingPlain).toContain('[P1]');
      expect(pendingPlain).toContain('[P6]');
      expect(pendingPlain).not.toContain('[P7]');
      expect(pendingPlain).toContain('+6 more steps (Ctrl+O expand · Ctrl+B board)');

      // All-done 12-task tree -> tail 6 tasks (indices 6..11) + focused hidden footer
      const doneSpecs: TreeSpec[] = Array.from({ length: 12 }, (_, i) => ({
        key: `D${i + 1}`,
        title: `Finished step ${i + 1}`,
        status: 'done',
      }));
      const doneSnap = buildSnapshot(doneSpecs);
      const doneSel = selectVisibleTaskRowIndices(doneSnap.roots, COMPACT_MAX_TODO_ROWS);
      expect(doneSel.selectedIndices).toEqual([6, 7, 8, 9, 10, 11]);
      expect(doneSel.hiddenBefore).toBe(6);
      expect(doneSel.hiddenMiddle).toBe(0);
      expect(doneSel.hiddenAfter).toBe(0);

      const donePlain = new MissionStripComponent({
        session,
        tasks: doneSnap.flat,
        taskTree: doneSnap,
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      })
        .render(120)
        .map(stripAnsi)
        .join('\n');
      expect(donePlain).toContain('[D7]');
      expect(donePlain).toContain('[D12]');
      expect(donePlain).not.toContain('[D1]');
      expect(donePlain).toContain('6 steps hidden (active/next shown · Ctrl+O expand · Ctrl+B board)');
    });
  });

  it('clamps budgeted bottom height safely on ultra-cramped terminals with tall fixed composer rows', () => {
    withLocale('en-US', () => {
      const session = makeFakeSession();
      const snapshot = buildSnapshot(buildS15Specs());
      const strip = new MissionStripComponent({
        session,
        tasks: snapshot.flat,
        taskTree: snapshot,
        runningSinceByTaskKey: new Map([['T14', Date.now() - 2_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: true,
      });

      const tallComposer: Component = {
        invalidate() {},
        render(width: number): string[] {
          return Array.from({ length: 10 }, (_, idx) => `composer-line-${idx + 1}`.slice(0, width));
        },
      };
      const feedStub: Component = {
        invalidate() {},
        render(): string[] {
          return ['feed-1', 'feed-2', 'feed-3', 'feed-4'];
        },
      };
      const sidebar = new TaskSidebarComponent(
        {
          domainSlug: 'personal',
          sessions: [{ session, completedTasks: 13, totalTasks: 22, isActive: true }],
          activeWorkSessionId: session.id,
          currentPermissionMode: 'ask',
          busy: false,
        },
        () => {},
        () => {},
      );
      const statusLine = new StatusLineComponent({
        sidebarEnabled: false,
        sidebarFocused: false,
        hasActiveWorkSession: true,
        openSessionCount: 1,
        totalSessionCount: 1,
        busy: false,
        backgroundRunningCount: 0,
        pendingHandoffCount: 0,
      });

      // Terminal rows = 16 -> availBodyRows = 15, fixedBottomHeight = 10 -> maxSafeBudget = 5 (clamped below 6!)
      const workspace = new SplitWorkspaceComponent(
        [feedStub],
        [strip, tallComposer],
        sidebar,
        statusLine,
        () => 16,
        false,
      );
      const lines = workspace.render(90);
      expect(lines.length).toBe(16);
      const plain = lines.map(stripAnsi).join('\n');
      // Composer stays intact at bottom and active task remains prioritized inside cramped MissionStrip
      expect(plain).toContain('composer-line-10');
      expect(plain).toContain('[T14]');
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(90);
      }
    });
  });

  it('renders zh-CN strings accurately and obeys visibleWidth bounds across 84 and 130 columns', () => {
    withLocale('zh-CN', () => {
      const session = makeFakeSession({ title: '修复待办步骤展示与展开体验' });
      const snapshot = buildSnapshot(buildS15Specs());

      const compactStrip = new MissionStripComponent({
        session,
        tasks: snapshot.flat,
        taskTree: snapshot,
        runningSinceByTaskKey: new Map([['T14', Date.now() - 5_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      });
      const expandedStrip = new MissionStripComponent({
        session,
        tasks: snapshot.flat,
        taskTree: snapshot,
        runningSinceByTaskKey: new Map([['T14', Date.now() - 5_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: true,
      });

      for (const width of [84, 130]) {
        const compactLines = compactStrip.render(width);
        const expandedFullLines = expandedStrip.render(width);
        const expandedViewportLines = expandedStrip.renderWithinHeight(width, 14);

        for (const group of [compactLines, expandedFullLines, expandedViewportLines]) {
          for (const line of group) {
            expect(visibleWidth(line), `width=${width} line=${stripAnsi(line)}`).toBeLessThanOrEqual(
              width,
            );
          }
        }

        const compactPlain = compactLines.map(stripAnsi).join('\n');
        expect(compactPlain).toContain('Ctrl+O 展开');
        expect(compactPlain).toContain('优先显示进行中/待办');
        expect(compactPlain).toContain('[T14]');

        const expandedFullPlain = expandedFullLines.map(stripAnsi).join('\n');
        expect(expandedFullPlain).toContain('Ctrl+O 收起');
        expect(expandedFullPlain).not.toContain('窗口高度受限');
        expect(expandedFullPlain).toContain('[T1]');
        expect(expandedFullPlain).toContain('[T14]');

        const expandedViewportPlain = expandedViewportLines.map(stripAnsi).join('\n');
        expect(expandedViewportLines.length).toBeLessThanOrEqual(14);
        expect(expandedViewportPlain).toContain('Ctrl+O 收起');
        expect(expandedViewportPlain).toContain('窗口高度受限');
        expect(expandedViewportPlain).toContain('[T14]');
        const viewportFooter = expandedViewportLines
          .map(stripAnsi)
          .find((l) => l.includes('窗口高度受限'));
        expect(viewportFooter).toBeDefined();
        expect(viewportFooter).toContain('Ctrl+B 看板');
        expect(viewportFooter).not.toContain('Ctrl+O');
      }
    });
  });

  it('avoids zero-savings compact fold on 7-task flat list, folds 8-task and bounded maxHeight=6 lists cleanly, and uses singular wording when hiddenCount === 1', () => {
    withLocale('en-US', () => {
      const session = makeFakeSession();

      // (a) 7-task flat list (T1..T4 done, T5 active, T6..T7 pending) in compact mode:
      //     unbounded & bounded with availTodoRows >= 7 show all 7 tasks with no hidden footer
      const sevenSpecs: TreeSpec[] = [
        { key: 'T1', title: 'Explore CLI and TUI', status: 'done' },
        { key: 'T2', title: 'Update tracking issue', status: 'done' },
        { key: 'T3', title: 'Implement domain layer', status: 'done' },
        { key: 'T4', title: 'Implement storage layer', status: 'done' },
        { key: 'T5', title: 'Implement runtime failover', status: 'in_progress' },
        { key: 'T6', title: 'Wire CLI/TUI controls', status: 'pending' },
        { key: 'T7', title: 'Run verification suite', status: 'pending' },
      ];
      const sevenSnap = buildSnapshot(sevenSpecs);
      const sevenStrip = new MissionStripComponent({
        session,
        tasks: sevenSnap.flat,
        taskTree: sevenSnap,
        runningSinceByTaskKey: new Map([['T5', Date.now() - 4_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      });

      const unboundedSeven = sevenStrip.render(120).map(stripAnsi).join('\n');
      for (let i = 1; i <= 7; i += 1) {
        expect(unboundedSeven).toContain(`[T${i}]`);
      }
      expect(unboundedSeven).not.toContain('hidden');
      expect(unboundedSeven).not.toContain('more step');

      // nonTodoChromeRows = 4 (session header + todos header + hint + trailing blank) => maxHeight 11 gives availTodoRows = 7
      const boundedSevenLines = sevenStrip.renderWithinHeight(120, 11);
      expect(boundedSevenLines.length).toBeLessThanOrEqual(11);
      const boundedSeven = boundedSevenLines.map(stripAnsi).join('\n');
      for (let i = 1; i <= 7; i += 1) {
        expect(boundedSeven).toContain(`[T${i}]`);
      }
      expect(boundedSeven).not.toContain('hidden');
      expect(boundedSeven).not.toContain('more step');

      // (b) 8-task flat list folds to 6 rows + "2 steps hidden"
      const eightSpecs: TreeSpec[] = [
        ...sevenSpecs,
        { key: 'T8', title: 'Finalize release notes', status: 'pending' },
      ];
      const eightSnap = buildSnapshot(eightSpecs);
      const eightStrip = new MissionStripComponent({
        session,
        tasks: eightSnap.flat,
        taskTree: eightSnap,
        runningSinceByTaskKey: new Map([['T5', Date.now() - 4_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      });
      const eightLines = eightStrip.render(120).map(stripAnsi);
      const eightPlain = eightLines.join('\n');
      const eightTodoRows = eightLines.filter((line) => /\[T\d+\]/u.test(line));
      expect(eightTodoRows).toHaveLength(COMPACT_MAX_TODO_ROWS);
      expect(eightPlain).not.toContain('[T1]');
      expect(eightPlain).not.toContain('[T2]');
      expect(eightPlain).toContain('[T5]');
      expect(eightPlain).toContain('[T8]');
      expect(eightPlain).toContain('2 steps hidden (active/next shown · Ctrl+O expand · Ctrl+B board)');

      // (c) 7-task list with availTodoRows === 6 (maxHeight = 4 chrome + 6 = 10) folds to 5 rows + "2 steps hidden" within maxHeight
      const boundedSixLines = sevenStrip.renderWithinHeight(120, 10);
      expect(boundedSixLines.length).toBeLessThanOrEqual(10);
      const boundedSixStripped = boundedSixLines.map(stripAnsi);
      const boundedSixPlain = boundedSixStripped.join('\n');
      const boundedSixTodoRows = boundedSixStripped.filter((line) => /\[T\d+\]/u.test(line));
      expect(boundedSixTodoRows).toHaveLength(5);
      expect(boundedSixPlain).toContain('[T5]');
      expect(boundedSixPlain).toContain('2 steps hidden (active/next shown · Ctrl+O expand · Ctrl+B board)');

      // (d) Singular wording when hiddenCount === 1 (tiny viewport availTodoRows <= 1 with 2 tasks)
      const twoFocusedSnap = buildSnapshot([
        { key: 'T1', title: 'Completed setup', status: 'done' },
        { key: 'T2', title: 'Active task', status: 'in_progress' },
      ]);
      const compactFocusedOne = new MissionStripComponent({
        session,
        tasks: twoFocusedSnap.flat,
        taskTree: twoFocusedSnap,
        runningSinceByTaskKey: new Map([['T2', Date.now() - 2_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      })
        .renderWithinHeight(120, 5) // availTodoRows = 1
        .map(stripAnsi)
        .join('\n');
      expect(compactFocusedOne).toContain('[T2]');
      expect(compactFocusedOne).not.toContain('[T1]');
      expect(compactFocusedOne).toContain('1 step hidden (active/next shown · Ctrl+O expand · Ctrl+B board)');
      expect(compactFocusedOne).not.toContain('1 steps hidden');

      const twoPendingSnap = buildSnapshot([
        { key: 'T1', title: 'First pending', status: 'pending' },
        { key: 'T2', title: 'Second pending', status: 'pending' },
      ]);
      const compactTrailingOne = new MissionStripComponent({
        session,
        tasks: twoPendingSnap.flat,
        taskTree: twoPendingSnap,
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        expandDetails: false,
      })
        .renderWithinHeight(120, 5) // availTodoRows = 1
        .map(stripAnsi)
        .join('\n');
      expect(compactTrailingOne).toContain('[T1]');
      expect(compactTrailingOne).not.toContain('[T2]');
      expect(compactTrailingOne).toContain('+1 more step (Ctrl+O expand · Ctrl+B board)');
      expect(compactTrailingOne).not.toContain('more steps');

      const expandedFocusedOne = new MissionStripComponent({
        session,
        tasks: twoFocusedSnap.flat,
        taskTree: twoFocusedSnap,
        runningSinceByTaskKey: new Map([['T2', Date.now() - 2_000]]),
        activeToolByTaskKey: new Map(),
        expandDetails: true,
      })
        .renderWithinHeight(120, 5) // availTodoRows = 1
        .map(stripAnsi)
        .join('\n');
      expect(expandedFocusedOne).toContain(
        '1 step hidden (viewport height · active/next shown · Ctrl+B board)',
      );
      expect(expandedFocusedOne).not.toContain('1 steps hidden');

      const expandedTrailingOne = new MissionStripComponent({
        session,
        tasks: twoPendingSnap.flat,
        taskTree: twoPendingSnap,
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        expandDetails: true,
      })
        .renderWithinHeight(120, 5) // availTodoRows = 1
        .map(stripAnsi)
        .join('\n');
      expect(expandedTrailingOne).toContain('+1 more step (viewport height · Ctrl+B board)');
      expect(expandedTrailingOne).not.toContain('more steps');
    });
  });
});

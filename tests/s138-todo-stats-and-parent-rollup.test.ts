import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import { getRunnableSessionTasks } from '../src/domain/dag.js';
import { getActiveLocale, setActiveLocale, withLocale } from '../src/domain/i18n.js';
import type { SessionTaskTreeInput, SessionTaskTreeNode } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];
const originalLocale = getActiveLocale();

function makeTempDir(prefix = 'orc-s138-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 140, rows = 44) {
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

function createTestApp(cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s138-home-');
  const app = createOrcApp({
    orcHome,
    homeDir: orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge: new FakeBridge(async () => ({ text: 'plain non-json output' })),
    handoffDistillTimeoutMs: 50,
  });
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
  app.domains.update('personal', { defaultCwd: cwd });
  openApps.push(app);
  return app;
}

function findNodeByKey(
  roots: readonly SessionTaskTreeNode[],
  key: string,
): SessionTaskTreeNode | undefined {
  for (const node of roots) {
    if (node.key === key) return node;
    if (node.children.length > 0) {
      const found = findNodeByKey(node.children, key);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Reproduces the exact 31-node TASK#8 task tree:
 * - 20 done leaves
 * - 8 multi-level split parent containers: T6, T7B, T7B2, T7B2A, T7B2B, T7B3, T7B3B, T8
 * - 3 skipped leaves: T6A, T8A, T8B
 */
function buildTask8TreeInput(): SessionTaskTreeInput[] {
  return [
    { key: 'T1', title: 'Audit upstream API contract', status: 'done' },
    { key: 'T2', title: 'Define schema migration', status: 'done' },
    { key: 'T3', title: 'Implement repository layer', status: 'done' },
    { key: 'T4', title: 'Wire service facade', status: 'done' },
    { key: 'T5', title: 'Add validation guards', status: 'done' },
    {
      key: 'T6',
      title: 'Split parent: integration adapter',
      status: 'skipped',
      note: 'Split into: T6A, T6B, T6C',
      children: [
        { key: 'T6A', title: 'Legacy fallback adapter (skipped)', status: 'skipped' },
        { key: 'T6B', title: 'Primary HTTP adapter', status: 'done' },
        { key: 'T6C', title: 'Retry & timeout policy', status: 'done' },
      ],
    },
    { key: 'T7A', title: 'Prepare TASK#8 fixture data', status: 'done' },
    {
      key: 'T7B',
      title: 'Split parent: rollout execution',
      status: 'skipped',
      note: 'Split into: T7B1, T7B2, T7B3',
      children: [
        { key: 'T7B1', title: 'Preflight config check', status: 'done' },
        {
          key: 'T7B2',
          title: 'Split parent: batch migration',
          status: 'skipped',
          note: 'Split into: T7B2A, T7B2B',
          children: [
            {
              key: 'T7B2A',
              title: 'Split parent: shard A migration',
              status: 'skipped',
              note: 'Split into: T7B2A1, T7B2A2',
              children: [
                { key: 'T7B2A1', title: 'Migrate shard A1', status: 'done' },
                { key: 'T7B2A2', title: 'Migrate shard A2', status: 'done' },
              ],
            },
            {
              key: 'T7B2B',
              title: 'Split parent: shard B migration',
              status: 'skipped',
              note: 'Split into: T7B2B1, T7B2B2',
              children: [
                { key: 'T7B2B1', title: 'Migrate shard B1', status: 'done' },
                { key: 'T7B2B2', title: 'Migrate shard B2', status: 'done' },
              ],
            },
          ],
        },
        {
          key: 'T7B3',
          title: 'Split parent: post-migration checks',
          status: 'skipped',
          note: 'Split into: T7B3A, T7B3B',
          children: [
            { key: 'T7B3A', title: 'Verify metrics baseline', status: 'done' },
            {
              key: 'T7B3B',
              title: 'Split parent: smoke checks',
              status: 'skipped',
              note: 'Split into: T7B3B1, T7B3B2',
              children: [
                { key: 'T7B3B1', title: 'Run read-path smoke', status: 'done' },
                { key: 'T7B3B2', title: 'Run write-path smoke', status: 'done' },
              ],
            },
          ],
        },
      ],
    },
    {
      key: 'T8',
      title: 'Split parent: optional canary rollback',
      status: 'skipped',
      note: 'Split into: T8A, T8B',
      children: [
        { key: 'T8A', title: 'Canary rollback rehearsal (skipped)', status: 'skipped' },
        { key: 'T8B', title: 'Manual traffic drain (skipped)', status: 'skipped' },
      ],
    },
    { key: 'T9', title: 'Update telemetry dashboards', status: 'done' },
    { key: 'T10', title: 'Run regression test suite', status: 'done' },
    { key: 'T11', title: 'Verify audit logs', status: 'done' },
    { key: 'T12', title: 'Publish release notes', status: 'done' },
  ];
}

afterEach(async () => {
  setActiveLocale(originalLocale);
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

describe('S138 — Todo summary stats, container parent rollup, and cross-layer alignment', () => {
  it('reproduces the 31-node TASK#8 tree with aligned 20/20 + 3 skipped stats and rolled-up parent icons across TUI and services', async () => {
    const cwd = makeTempDir('orc-s138-task8-');
    const app = createTestApp(cwd);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'TASK#8 Multi-level Split Rollout',
      goal: 'Verify 31-node split hierarchy counts and rollup icons',
      cwd,
      style: 'sage',
    });

    const tree = app.sessionTasks.setTree('work_session', ws.id, buildTask8TreeInput());

    // 1. Exact node count & summary contract
    expect(tree.flat).toHaveLength(31);
    expect(tree.summary).toEqual({
      total: 20,
      done: 20,
      skipped: 3,
      pending: 0,
      inProgress: 0,
      waitingApproval: 0,
      failed: 0,
      blocked: 0,
      cancelled: 0,
    });

    // 2. Container flags & rolled-up effectiveStatus
    const doneContainerKeys = ['T6', 'T7B', 'T7B2', 'T7B2A', 'T7B2B', 'T7B3', 'T7B3B'] as const;
    for (const key of doneContainerKeys) {
      const node = findNodeByKey(tree.roots, key);
      expect(node, `missing container ${key}`).toBeDefined();
      expect(node!.status).toBe('skipped');
      expect(node!.isContainer).toBe(true);
      expect(node!.effectiveStatus).toBe('done');
    }

    const t8 = findNodeByKey(tree.roots, 'T8');
    expect(t8).toBeDefined();
    expect(t8!.status).toBe('skipped');
    expect(t8!.isContainer).toBe(true);
    expect(t8!.effectiveStatus).toBe('skipped');

    for (const key of ['T6A', 'T8A', 'T8B'] as const) {
      const leaf = findNodeByKey(tree.roots, key);
      expect(leaf, `missing skipped leaf ${key}`).toBeDefined();
      expect(leaf!.isContainer).toBe(false);
      expect(leaf!.effectiveStatus).toBe('skipped');
    }

    // 3. MissionStripComponent in en-US and zh-CN
    for (const locale of ['en-US', 'zh-CN'] as const) {
      withLocale(locale, () => {
        const strip = new MissionStripComponent({
          session: ws,
          tasks: tree.flat,
          taskTree: tree,
          runningSinceByTaskKey: new Map(),
          activeToolByTaskKey: new Map(),
          expandDetails: true,
        });
        const plain = strip.render(120).map(stripAnsi).join('\n');
        expect(plain).toContain(locale === 'en-US' ? '20/20 · 3 skipped' : '20/20 · 3 跳过');
        expect(plain).not.toContain('20/31');
        expect(plain).not.toContain('31/31');

        for (const key of doneContainerKeys) {
          expect(plain, `MissionStrip (${locale}) icon for ${key}`).toContain(`✓ [${key}]`);
        }
        expect(plain).toContain('↷ [T8]');
        expect(plain).toContain('↷ [T6A]');
        expect(plain).toContain('↷ [T8A]');
        expect(plain).toContain('↷ [T8B]');
      });
    }

    // 4. OrcTuiController real session + TaskSidebarComponent + BoardOverlayComponent alignment
    setActiveLocale('en-US');
    const term = new MemoryTerminal(150, 44);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    let capturedBoard: BoardOverlayComponent | undefined;
    const origShowOverlay = ctrl.tui.showOverlay.bind(ctrl.tui);
    ctrl.tui.showOverlay = ((comp, opts) => {
      if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
      return origShowOverlay(comp, opts);
    }) as typeof ctrl.tui.showOverlay;
    openControllers.push(ctrl);
    ctrl.tui.start();
    await ctrl.handleSubmit(`$session use ${ws.code}`);

    const screenPlain = ctrl.tui.render(150).map(stripAnsi).join('\n');
    expect(screenPlain).toContain('20/20 · 3 skipped');
    expect(screenPlain).not.toContain('31/31');
    expect(screenPlain).not.toContain('20/31');

    // Sidebar session row shows 20/20 (never 31/31 or 20/31) and expanded task rows render ✓ for T6/T7B* and ↷ for T8
    const sidebarCompactPlain = ctrl.taskSidebar.render(52, 42).map(stripAnsi).join('\n');
    expect(sidebarCompactPlain).toContain(`${ws.code}`);
    expect(sidebarCompactPlain).toContain('20/20');
    expect(sidebarCompactPlain).not.toContain('31/31');
    expect(sidebarCompactPlain).not.toContain('20/31');

    ctrl.taskSidebar.focused = true;
    // Cycle active session from compact -> expanded to inspect all 31 rows
    ctrl.taskSidebar.handleInput(' ');
    expect(ctrl.taskSidebar.getSessionFoldMode(ws.id)).toBe('expanded');
    const sidebarExpandedPlain = ctrl.taskSidebar.render(56, 46).map(stripAnsi).join('\n');
    for (const key of doneContainerKeys) {
      expect(sidebarExpandedPlain, `Sidebar expanded icon for ${key}`).toContain(`✓ ${key} `);
    }
    expect(sidebarExpandedPlain).toContain('↷ T8 ');

    // BoardOverlay via controller ($board sessions & $board tasks)
    await ctrl.handleSubmit('$board sessions');
    expect(capturedBoard).toBeDefined();
    const boardSessionsPlain = capturedBoard!.render(120).map(stripAnsi).join('\n');
    expect(boardSessionsPlain).toContain('tasks:20/20 · 3↷');
    expect(boardSessionsPlain).not.toContain('31/31');

    await ctrl.handleSubmit('$board tasks');
    expect(capturedBoard).toBeDefined();
    capturedBoard!.setMaxHeightProvider(() => 48);
    const boardTasksPlain = capturedBoard!.render(120).map(stripAnsi).join('\n');
    expect(boardTasksPlain).toContain('20/20 · 3 skipped');
    expect(boardTasksPlain).not.toContain('31/31');
    expect(boardTasksPlain).not.toContain('20/31');
    for (const key of doneContainerKeys) {
      expect(boardTasksPlain, `Controller BoardOverlay icon for ${key}`).toContain(`✓ [${key}]`);
    }
    expect(boardTasksPlain).toContain('↷ [T8]');

    // Direct BoardOverlayComponent with tall viewport to verify all container icons + zh-CN header
    const boardRows = [
      {
        session: ws,
        completedTasks: tree.summary.done,
        totalTasks: tree.summary.total,
        skippedTasks: tree.summary.skipped,
        taskTree: tree.roots,
        isActive: true,
      },
    ];
    for (const locale of ['en-US', 'zh-CN'] as const) {
      withLocale(locale, () => {
        const board = new BoardOverlayComponent(
          'tasks',
          {
            domainSlug: 'personal',
            sessions: boardRows,
            taskScopes: [
              {
                id: ws.id,
                sessionCode: ws.code,
                label: `${ws.code} Tasks`,
                snapshot: tree,
              },
            ],
            workers: [],
            runningSinceByTaskKey: new Map(),
            activeToolByTaskKey: new Map(),
          },
          () => {},
          () => {},
        );
        board.setMaxHeightProvider(() => 48);
        const boardPlain = board.render(120).map(stripAnsi).join('\n');
        expect(boardPlain).toContain(locale === 'en-US' ? '20/20 · 3 skipped' : '20/20 · 3 跳过');
        for (const key of doneContainerKeys) {
          expect(boardPlain, `BoardOverlay (${locale}) icon for ${key}`).toContain(`✓ [${key}]`);
        }
        expect(boardPlain).toContain('↷ [T8]');
      });
    }

    // 5. CheckpointService.buildResumeSnapshot() alignment
    const resumeSnap = app.checkpoints.buildResumeSnapshot(ws.id);
    expect(resumeSnap.tree.summary).toEqual(tree.summary);
    expect(resumeSnap.completedTasks).toHaveLength(20);
    expect(resumeSnap.remainingTasks).toHaveLength(0);
    expect(resumeSnap.resumePrompt).toContain('## Executable Tasks (20/20 done · 3 skipped');
    expect(resumeSnap.resumePrompt).toContain('## Session Task Tree (20/20 done · 3 skipped)');
    expect(resumeSnap.resumePrompt).not.toContain('31/31');
    expect(resumeSnap.resumePrompt).not.toContain('20/31');

    // 6. SessionHandoffService alignment
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
    });
    expect(handoff).toBeDefined();
    expect(handoff!.headline).toContain('20/20');
    expect(handoff!.headline).toContain('跳过 3 个');
    expect(handoff!.summaryMarkdown).toContain('已完成 20/20 个子任务（跳过 3 个）');
    expect(handoff!.summaryMarkdown).not.toContain('31/31');
    expect(handoff!.summaryMarkdown).not.toContain('20/31');

    // 7. IssueLogService.recordIssue() alignment
    const issue = app.issueLog.recordIssue({
      description: 'Verify TASK#8 task counts in issue snapshot',
      workSessionId: ws.id,
    });
    expect(issue.snapshot.workSession?.taskCounts).toEqual({
      total: 20,
      done: 20,
      inProgress: 0,
      failed: 0,
      pending: 0,
    });
  });

  it('tracks full splitDynamicTask() lifecycle rollup without ever re-running the skipped parent in getRunnableSessionTasks', () => {
    const cwd = makeTempDir('orc-s138-split-lifecycle-');
    const app = createTestApp(cwd);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Split Lifecycle Session',
      goal: 'Verify dynamic split parent status rollup and DAG scheduling',
      cwd,
      style: 'sage',
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'T1', title: 'Implement core module', status: 'pending' },
      { key: 'T2', title: 'Final integration check', status: 'pending', dependsOn: ['T1'] },
    ]);

    const splitRes = app.sessionTasks.splitDynamicTask(ws.id, 'T1', [
      { key: 'T1A', title: 'Implement parser' },
      { key: 'T1B', title: 'Implement serializer' },
    ]);
    expect(splitRes.originalTask.status).toBe('skipped');
    expect(splitRes.subTasks.map((t) => t.key)).toEqual(['T1A', 'T1B']);

    // Stage 1: subtasks pending -> parent effectiveStatus = 'pending', DB raw status = 'skipped'
    let tree = app.sessionTasks.getTree('work_session', ws.id);
    let t1Node = findNodeByKey(tree.roots, 'T1')!;
    expect(t1Node.status).toBe('skipped');
    expect(t1Node.isContainer).toBe(true);
    expect(t1Node.effectiveStatus).toBe('pending');
    expect(tree.summary).toMatchObject({
      total: 3,
      pending: 3,
      done: 0,
      skipped: 0,
    });

    // Default splitDynamicTask chains subtasks (T1B depends on T1A), so only T1A is runnable and T1 is never re-run
    expect(splitRes.subTasks[1]!.dependsOn).toContain('T1A');
    let runnableKeys = getRunnableSessionTasks(app.sessionTasks.listTasks(ws.id)).map((t) => t.key);
    expect(runnableKeys).toEqual(['T1A']);
    expect(runnableKeys).not.toContain('T1');

    // Stage 2: child in_progress -> parent effectiveStatus = 'in_progress'
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1A', status: 'in_progress' });
    tree = app.sessionTasks.getTree('work_session', ws.id);
    t1Node = findNodeByKey(tree.roots, 'T1')!;
    expect(t1Node.status).toBe('skipped');
    expect(t1Node.isContainer).toBe(true);
    expect(t1Node.effectiveStatus).toBe('in_progress');
    expect(tree.summary).toMatchObject({ total: 3, inProgress: 1, pending: 2, skipped: 0 });

    // Stage 3: child failed -> parent effectiveStatus = 'failed' (overrides in_progress/pending sibling)
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1B', status: 'in_progress' });
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1A', status: 'failed' });
    tree = app.sessionTasks.getTree('work_session', ws.id);
    t1Node = findNodeByKey(tree.roots, 'T1')!;
    expect(t1Node.status).toBe('skipped');
    expect(t1Node.isContainer).toBe(true);
    expect(t1Node.effectiveStatus).toBe('failed');
    expect(tree.summary).toMatchObject({
      total: 3,
      failed: 1,
      inProgress: 1,
      pending: 1,
      skipped: 0,
    });

    // Stage 4: all children done -> parent effectiveStatus = 'done', DB raw status stays 'skipped', T2 becomes runnable
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1A', status: 'done' });
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1B', status: 'done' });
    tree = app.sessionTasks.getTree('work_session', ws.id);
    t1Node = findNodeByKey(tree.roots, 'T1')!;
    expect(t1Node.status).toBe('skipped');
    expect(t1Node.isContainer).toBe(true);
    expect(t1Node.effectiveStatus).toBe('done');
    expect(tree.summary).toMatchObject({ total: 3, done: 2, pending: 1, skipped: 0 });

    // Raw DB row remains 'skipped' and getRunnableSessionTasks only unlocks T2 (never re-runs T1)
    const rawT1 = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(rawT1.status).toBe('skipped');
    runnableKeys = getRunnableSessionTasks(app.sessionTasks.listTasks(ws.id)).map((t) => t.key);
    expect(runnableKeys).toEqual(['T2']);
    expect(runnableKeys).not.toContain('T1');
  });

  it('keeps executed parent T1 non-container and counted in total before and after adopting a worker proposal', () => {
    const cwd = makeTempDir('orc-s138-proposal-');
    const app = createTestApp(cwd);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Proposal Parent Guard',
      goal: 'Ensure real executed parent with proposal stays countable',
      cwd,
      style: 'sage',
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'T1', title: 'Audit auth module', status: 'done' },
    ]);

    const proposal = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Harden token expiry edge case',
      objective: 'Add guard for clock skew',
      proposedByTaskRef: 'T1',
      rationale: 'Discovered while auditing auth module',
    });
    expect(proposal.taskKind).toBe('proposal');
    expect(proposal.status).toBe('waiting_approval');

    // Before adoption: T1 has a proposal child, MUST remain isContainer=false and counted in total
    let tree = app.sessionTasks.getTree('work_session', ws.id);
    let t1Node = findNodeByKey(tree.roots, 'T1')!;
    expect(t1Node.children).toHaveLength(1);
    expect(t1Node.isContainer).toBe(false);
    expect(t1Node.effectiveStatus).toBe('done');
    expect(tree.summary).toMatchObject({
      total: 2,
      done: 1,
      waitingApproval: 1,
      skipped: 0,
    });

    // After adoption: proposal becomes keyed task T2 under T1, T1 STILL remains isContainer=false and counted in total
    const adopted = app.sessionTasks.adoptTaskProposal(ws.id, proposal.id, {
      action: 'adopt',
      key: 'T2',
      afterTaskKeys: ['T1'],
    });
    expect(adopted.task.key).toBe('T2');
    expect(adopted.task.parentId).toBe(t1Node.id);
    expect(adopted.task.taskKind).toBe('task');

    tree = app.sessionTasks.getTree('work_session', ws.id);
    t1Node = findNodeByKey(tree.roots, 'T1')!;
    expect(t1Node.children).toHaveLength(1);
    expect(t1Node.children[0]!.key).toBe('T2');
    expect(t1Node.isContainer).toBe(false);
    expect(t1Node.effectiveStatus).toBe('done');
    expect(tree.summary).toMatchObject({
      total: 2,
      done: 1,
      pending: 1,
      waitingApproval: 0,
      skipped: 0,
    });
  });

  it('treats unkeyed unexecuted WorkSession grouping parents with keyed children as containers excluded from total', () => {
    const cwd = makeTempDir('orc-s138-unkeyed-group-');
    const app = createTestApp(cwd);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Unkeyed Grouping Session',
      goal: 'Verify unkeyed group parent container rollup',
      cwd,
      style: 'sage',
    });

    let tree = app.sessionTasks.setTree('work_session', ws.id, [
      {
        title: 'Phase 1: Backend',
        status: 'pending',
        children: [
          {
            title: 'Subgroup 1.1: Data Layer',
            status: 'pending',
            children: [
              { key: 'T1', title: 'Add DB index', status: 'done' },
              { key: 'T2', title: 'Update query builder', status: 'in_progress' },
            ],
          },
          { key: 'T3', title: 'Expose API endpoint', status: 'pending' },
        ],
      },
    ]);

    let phaseNode = tree.roots[0]!;
    let subGroupNode = phaseNode.children[0]!;
    expect(phaseNode.key).toBeUndefined();
    expect(phaseNode.isContainer).toBe(true);
    expect(phaseNode.effectiveStatus).toBe('in_progress');
    expect(subGroupNode.key).toBeUndefined();
    expect(subGroupNode.isContainer).toBe(true);
    expect(subGroupNode.effectiveStatus).toBe('in_progress');
    expect(tree.summary).toEqual({
      total: 3,
      done: 1,
      inProgress: 1,
      pending: 1,
      waitingApproval: 0,
      blocked: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    });

    // When all keyed descendants complete, both unkeyed grouping parents roll up to 'done'
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T2', status: 'done' });
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T3', status: 'done' });
    tree = app.sessionTasks.getTree('work_session', ws.id);
    phaseNode = tree.roots[0]!;
    subGroupNode = phaseNode.children[0]!;
    expect(phaseNode.isContainer).toBe(true);
    expect(phaseNode.effectiveStatus).toBe('done');
    expect(subGroupNode.isContainer).toBe(true);
    expect(subGroupNode.effectiveStatus).toBe('done');
    expect(tree.summary).toMatchObject({ total: 3, done: 3, pending: 0, inProgress: 0 });
  });

  it('preserves original counting behavior for unkeyed lightweight Main checklist trees', () => {
    const cwd = makeTempDir('orc-s138-main-checklist-');
    const app = createTestApp(cwd);
    const domain = app.domains.resolve('personal');
    const mainSession = app.chat.getOrCreateMainSession(domain, cwd);

    const tree = app.sessionTasks.setTree('main', mainSession.id, [
      {
        title: 'Release checklist',
        status: 'pending',
        children: [
          { title: 'Verify changelog', status: 'done' },
          { title: 'Tag version', status: 'pending' },
        ],
      },
    ]);

    const root = tree.roots[0]!;
    expect(root.scopeType).toBe('main');
    expect(root.isContainer).toBe(false);
    expect(root.effectiveStatus).toBe('pending');
    expect(tree.summary).toEqual({
      total: 3,
      done: 1,
      pending: 2,
      inProgress: 0,
      waitingApproval: 0,
      blocked: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    });
  });

  it('renders all-skipped leaf trees (0/0 · 2 skipped) cleanly in MissionStrip, Sidebar, and BoardOverlay', async () => {
    const cwd = makeTempDir('orc-s138-all-skipped-');
    const app = createTestApp(cwd);

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'All Skipped Session',
      goal: 'Verify 0/0 with skipped badge renders cleanly',
      cwd,
      style: 'sage',
    });

    const tree = app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'S1', title: 'Optional step 1', status: 'skipped' },
      { key: 'S2', title: 'Optional step 2', status: 'skipped' },
    ]);

    expect(tree.summary).toEqual({
      total: 0,
      done: 0,
      skipped: 2,
      pending: 0,
      inProgress: 0,
      waitingApproval: 0,
      blocked: 0,
      failed: 0,
      cancelled: 0,
    });

    // 1. MissionStripComponent in en-US & zh-CN
    for (const locale of ['en-US', 'zh-CN'] as const) {
      withLocale(locale, () => {
        const strip = new MissionStripComponent({
          session: ws,
          tasks: tree.flat,
          taskTree: tree,
          runningSinceByTaskKey: new Map(),
          activeToolByTaskKey: new Map(),
          expandDetails: false,
        });
        const plain = strip.render(120).map(stripAnsi).join('\n');
        expect(plain).toContain(locale === 'en-US' ? '0/0 · 2 skipped' : '0/0 · 2 跳过');
        expect(plain).toContain('↷ [S1]');
        expect(plain).toContain('↷ [S2]');
      });
    }

    // 2. Standalone TaskSidebarComponent renders 0/0 progress badge when totalTasks=0 and skippedTasks=2
    setActiveLocale('en-US');
    const standaloneSidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        main: { running: false, isActive: false },
        sessions: [
          {
            session: ws,
            completedTasks: tree.summary.done,
            totalTasks: tree.summary.total,
            skippedTasks: tree.summary.skipped,
            taskTree: tree.roots,
            isActive: true,
          },
        ],
        activeWorkSessionId: ws.id,
        currentPermissionMode: 'auto',
        busy: false,
      },
      () => {},
      () => {},
    );
    const standaloneSidebarPlain = standaloneSidebar.render(48, 20).map(stripAnsi).join('\n');
    expect(standaloneSidebarPlain).toContain('0/0');
    expect(standaloneSidebarPlain).toContain('↷ S1');
    expect(standaloneSidebarPlain).toContain('↷ S2');

    // 3. End-to-end OrcTuiController (MissionStrip + Sidebar + Board Sessions/Tasks tabs)
    const term = new MemoryTerminal(140, 34);
    const ctrl = new OrcTuiController(app, {
      cwd,
      terminal: term,
      language: 'en-US',
      autoSummaryOnFinish: false,
    });
    let capturedBoard: BoardOverlayComponent | undefined;
    const origShowOverlay = ctrl.tui.showOverlay.bind(ctrl.tui);
    ctrl.tui.showOverlay = ((comp, opts) => {
      if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
      return origShowOverlay(comp, opts);
    }) as typeof ctrl.tui.showOverlay;
    openControllers.push(ctrl);
    ctrl.tui.start();
    await ctrl.handleSubmit(`$session use ${ws.code}`);

    const screenPlain = ctrl.tui.render(140).map(stripAnsi).join('\n');
    expect(screenPlain).toContain('0/0 · 2 skipped');
    const ctrlSidebarPlain = ctrl.taskSidebar.render(48, 20).map(stripAnsi).join('\n');
    expect(ctrlSidebarPlain).toContain('0/0');

    await ctrl.handleSubmit('$board sessions');
    expect(capturedBoard).toBeDefined();
    const boardSessionsPlain = capturedBoard!.render(120).map(stripAnsi).join('\n');
    expect(boardSessionsPlain).toContain('tasks:0/0 · 2↷');

    await ctrl.handleSubmit('$board tasks');
    expect(capturedBoard).toBeDefined();
    const boardTasksPlain = capturedBoard!.render(120).map(stripAnsi).join('\n');
    expect(boardTasksPlain).toContain('0/0 · 2 skipped');
    expect(boardTasksPlain).toContain('↷ [S1]');
    expect(boardTasksPlain).toContain('↷ [S2]');
  });
});

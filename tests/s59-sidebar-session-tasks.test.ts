import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessRunResult } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { computeSplitWidths } from '../src/cli/tui/components/split-workspace.js';
import {
  computeCompactTaskWindow,
  resolveCurrentTaskAnchorIndex,
  TaskSidebarComponent,
} from '../src/cli/tui/components/task-sidebar.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];
const originalLocale = getActiveLocale();

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

function makeTempDir(prefix = 'orc-s59-'): string {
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

  constructor(columns = 140, rows = 34) {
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

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason?: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

class FakeBridge implements AgentExecutionPort {
  constructor(
    private readonly handler: (req: ExecuteAgentRequest) => Promise<ExecuteAgentResponse>,
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    return this.handler(request);
  }

  async probeHarness() {
    return { kind: 'native' as const, ok: true, message: 'ok' };
  }

  async discoverLocalAgents() {
    return [];
  }

  async listAcpAgentModels() {
    return undefined;
  }

  async closeSession() {}
  async closeAll() {}
}

function makeOkResponse(text: string): ExecuteAgentResponse {
  const result: HarnessRunResult = {
    text,
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 12, totalTokens: 22, turns: 1 },
  };
  return { result, warnings: [] };
}

function createTestApp(bridge: AgentExecutionPort, cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s59-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge,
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
  app.domains.update('default', { defaultCwd: cwd });
  openApps.push(app);
  return app;
}

function flushRender(ctrl: OrcTuiController): void {
  (ctrl.tui as unknown as { doRender: () => void }).doRender();
}

function sendSgrLeftClick(term: MemoryTerminal, col: number, row: number): void {
  term.sendInput(`\x1b[<0;${col};${row}M`);
  term.sendInput(`\x1b[<0;${col};${row}m`);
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

describe('S59 — Sessions Sidebar Indented Session Tasks & Live Status', () => {
  it('renders hierarchical session tasks indented directly beneath each session with all status icons and localized tags', () => {
    const cwd = makeTempDir('orc-s59-render-');
    const app = createTestApp(new FakeBridge(async () => makeOkResponse('ok')), cwd);

    const s1 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Sidebar tasks feature',
      goal: 'Display tasks under session',
      cwd,
      style: 'sage',
    });
    const s2 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Secondary session',
      goal: 'Second work session',
      cwd,
      style: 'orchestrator',
    });

    app.sessionTasks.setTree('work_session', s1.id, [
      {
        key: 'T1',
        title: 'Inspect sidebar',
        status: 'done',
        children: [
          { key: 'T1A', title: 'Check width', status: 'in_progress' },
          { key: 'T1B', title: 'Wait approval', status: 'waiting_approval' },
        ],
      },
      { key: 'T2', title: 'Blocked step', status: 'blocked' },
      { key: 'T3', title: 'Failed step', status: 'failed' },
      { key: 'T4', title: 'Skipped step', status: 'skipped' },
      { key: 'T5', title: 'Cancelled step', status: 'cancelled' },
      { key: 'T6', title: '中文边界🚀\n控制\x1b[2J', status: 'pending' },
    ]);
    app.sessionTasks.setTree('work_session', s2.id, [
      { key: 'B1', title: 'Second session task', status: 'in_progress' },
    ]);

    const tree1 = app.sessionTasks.getTree('work_session', s1.id);
    const tree2 = app.sessionTasks.getTree('work_session', s2.id);

    const makeSidebar = (spinnerTick: number) =>
      new TaskSidebarComponent(
        {
          domainSlug: 'default',
          main: { running: false, isActive: false },
          sessions: [
            {
              session: s1,
              completedTasks: 2,
              totalTasks: tree1.flat.length,
              taskTree: tree1.roots,
              hasWaitingApprovalTask: true,
              isActive: true,
            },
            {
              session: s2,
              completedTasks: 0,
              totalTasks: tree2.flat.length,
              taskTree: tree2.roots,
              isActive: false,
            },
          ],
          activeWorkSessionId: s1.id,
          currentPermissionMode: 'auto',
          busy: false,
          spinnerTick,
        },
        () => {},
        () => {},
      );

    for (const locale of ['en-US', 'zh-CN'] as const) {
      setActiveLocale(locale);
      const sidebar = makeSidebar(0);
      sidebar.focused = true;

      // Default open session mode is compact (±2 around active task T1A: shows T1, T1A, T1B, T2 + below ellipsis)
      expect(sidebar.getSessionFoldMode(s1.id)).toBe('compact');
      const compactLines = sidebar.render(44, 24);
      expect(compactLines.length).toBe(24);
      for (const line of compactLines) {
        expect(line).not.toMatch(/[\r\n\t]/u);
        expect(visibleWidth(line)).toBeLessThanOrEqual(44);
      }
      const compactPlain = compactLines.map(stripAnsi).join('\n');
      expect(compactPlain).toContain('  ├─ ✓ T1 ');
      expect(compactPlain).toContain('  │  ├─ ⠋ T1A ');
      expect(compactPlain).toContain('  │  └─ ▲ T1B ');
      expect(compactPlain).toContain('  ├─ ! T2 ');
      expect(compactPlain).not.toContain('T3 Failed');
      expect(compactPlain).not.toContain('T6 ');
      expect(compactPlain).toContain(locale === 'en-US' ? '… ↓4 more' : '… 下方 4 项');

      // Press Space once on focused session -> expands all 8 tasks
      sidebar.handleInput(' ');
      expect(sidebar.getSessionFoldMode(s1.id)).toBe('expanded');
      const lines = sidebar.render(44, 24);
      expect(lines.length).toBe(24);
      for (const line of lines) {
        expect(line).not.toMatch(/[\r\n\t]/u);
        expect(visibleWidth(line)).toBeLessThanOrEqual(44);
      }

      const plainLines = lines.map(stripAnsi);
      const s1Row = plainLines.findIndex((l) => l.includes(s1.code));
      const t1Row = plainLines.findIndex((l) => l.includes('T1 '));
      const t1aRow = plainLines.findIndex((l) => l.includes('T1A'));
      const t1bRow = plainLines.findIndex((l) => l.includes('T1B'));
      const t6Row = plainLines.findIndex((l) => l.includes('T6'));
      const s2Row = plainLines.findIndex((l) => l.includes(s2.code));
      const b1Row = plainLines.findIndex((l) => l.includes('B1'));

      // S-1 tasks appear indented directly below S-1 and above S-2; S-2 task appears below S-2
      expect(s1Row).toBeGreaterThan(0);
      expect(t1Row).toBe(s1Row + 1);
      expect(t1aRow).toBe(t1Row + 1);
      expect(t1bRow).toBe(t1aRow + 1);
      expect(t6Row).toBeGreaterThan(t1bRow);
      expect(s2Row).toBe(t6Row + 1);
      expect(b1Row).toBe(s2Row + 1);

      // Verify tree connectors & status icons + localized status labels
      expect(plainLines[t1Row]).toContain('  ├─ ✓ T1 ');
      expect(plainLines[t1Row]).toContain(locale === 'en-US' ? 'done' : '完成');
      expect(plainLines[t1aRow]).toContain('  │  ├─ ⠋ T1A ');
      expect(plainLines[t1aRow]).toContain(locale === 'en-US' ? 'run' : '运行');
      expect(plainLines[t1bRow]).toContain('  │  └─ ▲ T1B ');
      expect(plainLines[t1bRow]).toContain(locale === 'en-US' ? 'approval' : '待批');
      expect(plainLines[t6Row]).toContain('  └─ ○ T6 ');
      expect(plainLines[t6Row]).toContain(locale === 'en-US' ? 'todo' : '待办');
      expect(plainLines[b1Row]).toContain('  └─ ⠋ B1 ');

      const joined = plainLines.join('\n');
      expect(joined).toContain('├─ ! T2 ');
      expect(joined).toContain('├─ ✗ T3 ');
      expect(joined).toContain('├─ ↷ T4 ');
      expect(joined).toContain('├─ ⊘ T5 ');
    }

    // Animated spinner advances across ticks
    const tick1 = makeSidebar(2).render(44, 24).map(stripAnsi).join('\n');
    expect(tick1).toContain('⠹ T1A');

    // Narrow sidebar width (28 cols) stays strictly within bounds without throwing or wrapping
    const narrowLines = makeSidebar(0).render(28, 22);
    expect(narrowLines.length).toBe(22);
    for (const line of narrowLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(28);
    }
    const narrowJoined = narrowLines.map(stripAnsi).join('\n');
    expect(narrowJoined).toContain('├─ ✓ T1');
    expect(narrowJoined).toContain('└─ ⠋ B1');
  });

  it('defaults long task lists to compact ±2 around the current task and cycles compact -> expanded -> collapsed with Space', () => {
    const cwd = makeTempDir('orc-s59-compact-3state-');
    const app = createTestApp(new FakeBridge(async () => makeOkResponse('ok')), cwd);

    // Pure windowing & anchor priority checks
    expect(computeCompactTaskWindow(10, 4)).toEqual({
      anchorIndex: 4,
      start: 2,
      end: 6,
      hiddenAbove: 2,
      hiddenBelow: 3,
    });
    expect(computeCompactTaskWindow(10, 0)).toEqual({
      anchorIndex: 0,
      start: 0,
      end: 2,
      hiddenAbove: 0,
      hiddenBelow: 7,
    });
    expect(computeCompactTaskWindow(10, 9)).toEqual({
      anchorIndex: 9,
      start: 7,
      end: 9,
      hiddenAbove: 7,
      hiddenBelow: 0,
    });
    // Never replace a single hidden task with a 1-line ellipsis
    expect(computeCompactTaskWindow(10, 3)).toEqual({
      anchorIndex: 3,
      start: 0,
      end: 5,
      hiddenAbove: 0,
      hiddenBelow: 4,
    });
    expect(computeCompactTaskWindow(4, 0)).toEqual({
      anchorIndex: 0,
      start: 0,
      end: 3,
      hiddenAbove: 0,
      hiddenBelow: 0,
    });

    const sOpen = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Long running session',
      goal: '10-step rollout',
      cwd,
    });
    const sDone = app.workSessions.transitionWorkSession(
      app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Long completed session',
        goal: '10 completed steps',
        cwd,
      }).id,
      'done',
      { actor: 'user', reason: 'finished' },
    ).session;

    const makeTenSteps = (activeIdx: number, allDone = false) =>
      Array.from({ length: 10 }, (_, idx) => ({
        key: `T${idx + 1}`,
        title: `Step ${idx + 1} work`,
        status: allDone
          ? ('done' as const)
          : idx < activeIdx
            ? ('done' as const)
            : idx === activeIdx
              ? ('in_progress' as const)
              : ('pending' as const),
      }));

    app.sessionTasks.setTree('work_session', sOpen.id, makeTenSteps(4)); // T5 in_progress
    app.sessionTasks.setTree('work_session', sDone.id, makeTenSteps(9, true));

    // Anchor prefers active leaf over active parent, and falls back to attached > active > blocked/failed > pending > last
    const sParentChild = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Parent-child anchor fixture',
      goal: 'Anchor check',
      cwd,
    });
    const parentChildTree = app.sessionTasks.setTree('work_session', sParentChild.id, [
      {
        key: 'P1',
        title: 'Parent phase',
        status: 'in_progress',
        children: [
          { key: 'C1', title: 'Child 1', status: 'done' },
          { key: 'C2', title: 'Child 2', status: 'in_progress' },
        ],
      },
      { key: 'P2', title: 'Next phase', status: 'pending' },
    ]);
    const flatParentChild = [
      { node: parentChildTree.roots[0]! },
      { node: parentChildTree.roots[0]!.children[0]! },
      { node: parentChildTree.roots[0]!.children[1]! },
      { node: parentChildTree.roots[1]! },
    ];
    expect(resolveCurrentTaskAnchorIndex(flatParentChild)).toBe(2); // C2 leaf over P1 parent
    expect(resolveCurrentTaskAnchorIndex(flatParentChild, { attachedTaskKey: 'P2' })).toBe(3);

    const buildState = () => {
      const openTree = app.sessionTasks.getTree('work_session', sOpen.id);
      const doneTree = app.sessionTasks.getTree('work_session', sDone.id);
      return {
        domainSlug: 'default',
        main: { running: false, isActive: false },
        sessions: [
          {
            session: sOpen,
            completedTasks: openTree.summary.done,
            totalTasks: openTree.flat.length,
            taskTree: openTree.roots,
            isActive: true,
          },
          {
            session: sDone,
            completedTasks: doneTree.summary.done,
            totalTasks: doneTree.flat.length,
            taskTree: doneTree.roots,
            isActive: false,
          },
        ],
        activeWorkSessionId: sOpen.id,
        currentPermissionMode: 'auto' as const,
        busy: false,
      };
    };

    const sidebar = new TaskSidebarComponent(buildState(), () => {}, () => {});
    sidebar.focused = true;

    // 1. Default state: open session is compact (T3..T7 + above 2 + below 3); done session is collapsed
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('compact');
    expect(sidebar.isSessionCollapsed(sOpen.id)).toBe(false);
    expect(sidebar.getSessionFoldMode(sDone.id)).toBe('collapsed');
    expect(sidebar.isSessionCollapsed(sDone.id)).toBe(true);

    for (const locale of ['en-US', 'zh-CN'] as const) {
      setActiveLocale(locale);
      const rendered = sidebar.render(44, 24);
      expect(rendered.length).toBe(24);
      for (const line of rendered) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(44);
      }
      const plain = rendered.map(stripAnsi).join('\n');
      expect(plain).toContain(locale === 'en-US' ? '… ↑2 earlier' : '… 上方 2 项');
      expect(plain).toContain(locale === 'en-US' ? '… ↓3 more' : '… 下方 3 项');
      expect(plain).not.toContain('T1 Step');
      expect(plain).not.toContain('T2 Step');
      expect(plain).toContain('T3 Step');
      expect(plain).toContain('T4 Step');
      expect(plain).toContain('T5 Step');
      expect(plain).toContain('T6 Step');
      expect(plain).toContain('T7 Step');
      expect(plain).not.toContain('T8 Step');
      expect(plain).not.toContain('T10 Step');
      expect(plain).toContain(locale === 'en-US' ? 'space fold' : 'space 折展');
    }
    setActiveLocale('en-US');

    // Keyboard navigation skips ellipsis rows and visits T3..T7 directly
    sidebar.handleInput('j');
    expect(sidebar.getSelectedTask()?.key).toBe('T3');
    sidebar.handleInput('j');
    expect(sidebar.getSelectedTask()?.key).toBe('T4');

    // 2. Space cycle while task row inside sOpen is selected: compact -> expanded -> collapsed -> compact
    sidebar.handleInput(' ');
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('expanded');
    expect(sidebar.getSelectedTask()?.key).toBe('T4'); // preserved because T4 stays visible
    let plain = sidebar.render(44, 26).map(stripAnsi).join('\n');
    expect(plain).toContain('T1 Step');
    expect(plain).toContain('T10 Step');
    expect(plain).not.toContain('… ↑');
    expect(plain).not.toContain('… ↓');

    sidebar.handleInput(' ');
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('collapsed');
    expect(sidebar.isSessionCollapsed(sOpen.id)).toBe(true);
    expect(sidebar.getSelectedTask()).toBeUndefined(); // fell back cleanly to parent session
    expect(sidebar.getSelectedSession()?.session.id).toBe(sOpen.id);
    plain = sidebar.render(44, 24).map(stripAnsi).join('\n');
    expect(plain).toContain('▸4/10');
    expect(plain).not.toContain('T5 Step');

    sidebar.handleInput(' ');
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('compact');
    plain = sidebar.render(44, 24).map(stripAnsi).join('\n');
    expect(plain).toContain('… ↑2 earlier');
    expect(plain).toContain('T5 Step');
    expect(plain).toContain('… ↓3 more');

    // 3. Right / Left step smoothly across collapsed <-> compact <-> expanded
    sidebar.handleInput('\x1b[C'); // right: compact -> expanded
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('expanded');
    sidebar.handleInput('\x1b[D'); // left: expanded -> compact
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('compact');
    sidebar.handleInput('\x1b[D'); // left: compact -> collapsed
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('collapsed');
    sidebar.handleInput('\x1b[C'); // right: collapsed -> compact
    expect(sidebar.getSessionFoldMode(sOpen.id)).toBe('compact');

    // 4. Compact window slides automatically when current task advances to T9 (index 8)
    for (const k of ['T5', 'T6', 'T7', 'T8']) {
      app.sessionTasks.upsertTask('work_session', sOpen.id, { key: k, status: 'done' });
    }
    app.sessionTasks.upsertTask('work_session', sOpen.id, { key: 'T9', status: 'in_progress' });
    sidebar.update(buildState());
    plain = sidebar.render(44, 24).map(stripAnsi).join('\n');
    expect(plain).toContain('… ↑6 earlier');
    expect(plain).not.toContain('T6 Step');
    expect(plain).toContain('T7 Step');
    expect(plain).toContain('T8 Step');
    expect(plain).toContain('T9 Step');
    expect(plain).toContain('T10 Step');
    expect(plain).not.toContain('… ↓');

    // 5. Done long session cycles collapsed -> compact (last 3 tasks) -> expanded -> collapsed
    sidebar.handleInput('\x1b[D'); // collapse sOpen first so next 'j' lands on sDone
    sidebar.handleInput('j');
    expect(sidebar.getSelectedSession()?.session.id).toBe(sDone.id);
    sidebar.handleInput(' ');
    expect(sidebar.getSessionFoldMode(sDone.id)).toBe('compact');
    plain = sidebar.render(44, 24).map(stripAnsi).join('\n');
    expect(plain).toContain('… ↑7 earlier');
    expect(plain).toContain('T8 Step');
    expect(plain).toContain('T10 Step');
    expect(plain).not.toContain('T7 Step');

    sidebar.handleInput(' ');
    expect(sidebar.getSessionFoldMode(sDone.id)).toBe('expanded');
    plain = sidebar.render(44, 26).map(stripAnsi).join('\n');
    expect(plain).toContain('T1 Step');
    expect(plain).toContain('T10 Step');

    sidebar.handleInput(' ');
    expect(sidebar.getSessionFoldMode(sDone.id)).toBe('collapsed');

    // 6. Search matching a hidden task auto-expands the session and restores compact on Esc
    const sSearch = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Searchable session',
      goal: 'Search test',
      cwd,
    });
    app.sessionTasks.setTree('work_session', sSearch.id, [
      ...makeTenSteps(0).slice(0, 9),
      { key: 'T10', title: 'Unique needle task', status: 'pending' },
    ]);
    const searchTree = app.sessionTasks.getTree('work_session', sSearch.id);
    const searchSidebar = new TaskSidebarComponent(
      {
        domainSlug: 'default',
        main: { running: false, isActive: false },
        sessions: [
          {
            session: sSearch,
            completedTasks: 0,
            totalTasks: searchTree.flat.length,
            taskTree: searchTree.roots,
            isActive: true,
          },
        ],
        activeWorkSessionId: sSearch.id,
        currentPermissionMode: 'auto',
        busy: false,
      },
      () => {},
      () => {},
    );
    searchSidebar.focused = true;
    expect(searchSidebar.render(44, 24).map(stripAnsi).join('\n')).not.toContain('Unique needle');
    searchSidebar.handleInput('/');
    for (const ch of 'needle') searchSidebar.handleInput(ch);
    expect(searchSidebar.getSessionFoldMode(sSearch.id)).toBe('expanded');
    expect(searchSidebar.render(44, 24).map(stripAnsi).join('\n')).toContain('Unique needle');
    searchSidebar.handleInput('\x1b');
    expect(searchSidebar.getSessionFoldMode(sSearch.id)).toBe('compact');
  });

  it('supports collapsing/expanding session tasks via left/right/z/Z and scrolls smoothly across display rows', () => {
    const cwd = makeTempDir('orc-s59-fold-');
    const app = createTestApp(new FakeBridge(async () => makeOkResponse('ok')), cwd);

    const s1 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Session Alpha',
      goal: 'Alpha',
      cwd,
    });
    const s2 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Session Beta',
      goal: 'Beta',
      cwd,
    });

    app.sessionTasks.setTree('work_session', s1.id, [
      { key: 'T1', title: 'Alpha step 1', status: 'done' },
      { key: 'T2', title: 'Alpha step 2', status: 'in_progress' },
      { key: 'T3', title: 'Alpha step 3', status: 'pending' },
    ]);
    app.sessionTasks.setTree('work_session', s2.id, [
      { key: 'B1', title: 'Beta step 1', status: 'pending' },
      { key: 'B2', title: 'Beta step 2', status: 'pending' },
    ]);

    const t1 = app.sessionTasks.getTree('work_session', s1.id);
    const t2 = app.sessionTasks.getTree('work_session', s2.id);

    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'default',
        main: { running: false, isActive: false },
        sessions: [
          { session: s1, completedTasks: 1, totalTasks: 3, taskTree: t1.roots, isActive: true },
          { session: s2, completedTasks: 0, totalTasks: 2, taskTree: t2.roots, isActive: false },
        ],
        activeWorkSessionId: s1.id,
        currentPermissionMode: 'auto',
        busy: false,
      },
      () => {},
      () => {},
    );
    sidebar.focused = true;

    // Expanded by default
    let plain = sidebar.render(42, 16).map(stripAnsi).join('\n');
    expect(plain).toContain('Alpha step 1');
    expect(plain).toContain('Beta step 1');

    // Left arrow collapses selected session (s1) and shows ▸ fold indicator
    sidebar.handleInput('\x1b[D');
    expect(sidebar.isSessionCollapsed(s1.id)).toBe(true);
    plain = sidebar.render(42, 16).map(stripAnsi).join('\n');
    expect(plain).not.toContain('Alpha step 1');
    expect(plain).toContain('▸1/3');
    expect(plain).toContain('Beta step 1');

    // Right arrow re-expands s1
    sidebar.handleInput('\x1b[C');
    expect(sidebar.isSessionCollapsed(s1.id)).toBe(false);
    plain = sidebar.render(42, 16).map(stripAnsi).join('\n');
    expect(plain).toContain('Alpha step 1');

    // Shift+Z collapses all sessions with tasks, second Shift+Z expands all
    sidebar.handleInput('Z');
    expect(sidebar.isSessionCollapsed(s1.id)).toBe(true);
    expect(sidebar.isSessionCollapsed(s2.id)).toBe(true);
    sidebar.handleInput('Z');
    expect(sidebar.isSessionCollapsed(s1.id)).toBe(false);
    expect(sidebar.isSessionCollapsed(s2.id)).toBe(false);

    // Constrained viewport (height=11 -> listCapacity=4) scrolls smoothly across flattened display rows
    const tightBefore = sidebar.render(42, 11);
    expect(tightBefore.length).toBe(11);
    expect(sidebar.getWindowStart()).toBe(0);
    expect(sidebar.scrollBy(2)).toBe(true);
    expect(sidebar.getWindowStart()).toBe(2);
    const tightAfter = sidebar.render(42, 11).map(stripAnsi).join('\n');
    expect(tightAfter).toContain('Alpha step 2');
    expect(tightAfter).toContain(s2.code);
  });

  it('defaults closed sessions to folded, open sessions to expanded, and toggles fold with Space', () => {
    const cwd = makeTempDir('orc-s59-space-fold-');
    const app = createTestApp(new FakeBridge(async () => makeOkResponse('ok')), cwd);

    const sRun = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Running session',
      goal: 'Running',
      cwd,
    });
    const sDone = app.workSessions.transitionWorkSession(
      app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Done session',
        goal: 'Done',
        cwd,
      }).id,
      'done',
      { actor: 'user', reason: 'finished' },
    ).session;

    app.sessionTasks.setTree('work_session', sRun.id, [
      { key: 'R1', title: 'Running task', status: 'in_progress' },
    ]);
    app.sessionTasks.setTree('work_session', sDone.id, [
      { key: 'D1', title: 'Completed task', status: 'done' },
    ]);
    const runTree = app.sessionTasks.getTree('work_session', sRun.id);
    const doneTree = app.sessionTasks.getTree('work_session', sDone.id);

    const actions: string[] = [];
    const makeState = (
      runSession = sRun,
      doneSession = sDone,
    ) => ({
      domainSlug: 'default',
      main: { running: false, isActive: true },
      sessions: [
        {
          session: runSession,
          completedTasks: 0,
          totalTasks: 1,
          taskTree: runTree.roots,
          isActive: true,
        },
        {
          session: doneSession,
          completedTasks: 1,
          totalTasks: 1,
          taskTree: doneTree.roots,
          isActive: false,
        },
      ],
      activeWorkSessionId: runSession.id,
      currentPermissionMode: 'auto' as const,
      busy: false,
    });

    const sidebar = new TaskSidebarComponent(
      makeState(),
      (action) => {
        if (action.type === 'select_session') actions.push(`open:${action.sessionCode}`);
        if (action.type === 'select_main') actions.push('open:main');
      },
      () => {},
    );
    sidebar.focused = true;

    // Closed session folded by default, running session expanded by default
    expect(sidebar.isSessionCollapsed(sRun.id)).toBe(false);
    expect(sidebar.isSessionCollapsed(sDone.id)).toBe(true);
    let plain = sidebar.render(42, 20).map(stripAnsi).join('\n');
    expect(plain).toContain('Running task');
    expect(plain).not.toContain('Completed task');
    expect(plain).toContain('▸1/1');

    // Space toggles fold on selected session without opening it
    sidebar.handleInput('j');
    expect(sidebar.getSelectedTask()?.key).toBe('R1');
    sidebar.handleInput('j');
    expect(sidebar.getSelectedSession()?.session.id).toBe(sDone.id);
    expect(sidebar.getSelectedTask()).toBeUndefined();
    sidebar.handleInput(' ');
    expect(sidebar.isSessionCollapsed(sDone.id)).toBe(false);
    plain = sidebar.render(42, 20).map(stripAnsi).join('\n');
    expect(plain).toContain('Completed task');
    expect(actions).toEqual([]);

    // Space on collapsed session folds it again; Enter still opens the session
    sidebar.handleInput(' ');
    expect(sidebar.isSessionCollapsed(sDone.id)).toBe(true);
    sidebar.handleInput('\r');
    expect(actions).toEqual([`open:${sDone.code}`]);

    // Space on MAIN row keeps select_main behavior
    sidebar.handleInput('u');
    const beforeMainSpace = actions.length;
    sidebar.handleInput(' ');
    expect(actions.slice(beforeMainSpace)).toEqual(['open:main']);

    // Untouched running session auto-folds when it transitions to done
    const sRunDone = { ...sRun, status: 'done' as const };
    sidebar.update(makeState(sRunDone, sDone));
    expect(sidebar.isSessionCollapsed(sRun.id)).toBe(true);

    // Explicit user override survives update and status transitions
    sidebar.handleInput('j');
    sidebar.handleInput(' ');
    expect(sidebar.isSessionCollapsed(sRun.id)).toBe(false);
    sidebar.update(makeState(sRunDone, sDone));
    expect(sidebar.isSessionCollapsed(sRun.id)).toBe(false);
  });

  it('selects a task row via keyboard and click, and views task detail on Enter or double-click without switching session', async () => {
    const cwd = makeTempDir('orc-s59-click-');
    const app = createTestApp(new FakeBridge(async () => makeOkResponse('ok')), cwd);

    const s1 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Click Target One',
      goal: 'One',
      cwd,
    });
    const s2 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Click Target Two',
      goal: 'Two',
      cwd,
    });
    app.sessionTasks.setTree('work_session', s1.id, [
      { key: 'A1', title: 'Alpha child task', status: 'in_progress', objective: 'Inspect alpha module' },
    ]);
    app.sessionTasks.setTree('work_session', s2.id, [
      { key: 'B1', title: 'Beta child task', status: 'pending', objective: 'Inspect beta module' },
    ]);
    const s1TaskId = app.sessionTasks.listTasks(s1.id)[0]!.id;
    const s2TaskId = app.sessionTasks.listTasks(s2.id)[0]!.id;

    const term = new MemoryTerminal(136, 30);
    const ctrl = new OrcTuiController(app, { cwd, terminal: term, autoSummaryOnFinish: false });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    // Keyboard: Ctrl+R focuses sidebar on s1 (active session if selected, else navigate from MAIN)
    ctrl.taskSidebar.focused = true;
    ctrl.taskSidebar.handleInput('u');
    for (let i = 0; i < 10 && ctrl.taskSidebar.getSelectedTask()?.key !== 'A1'; i += 1) {
      ctrl.taskSidebar.handleInput('j');
    }
    expect(ctrl.taskSidebar.getSelectedTask()?.key).toBe('A1');
    expect(ctrl.taskSidebar.getSelectedSession()?.session.code).toBe(s1.code);

    const selectedFrame = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
    expect(selectedFrame).toMatch(/▸ [^\n]*A1 Alpha child task/u);

    ctrl.taskSidebar.handleInput('\r'); // Enter views A1 detail
    expect(ctrl.taskSidebar.getSelectedTask()?.id).toBe(s1TaskId);
    let detailNotices = ctrl.feed
      .getItems()
      .filter((i) => i.kind === 'notice' && i.title.includes('A1: Alpha child task'));
    expect(detailNotices).toHaveLength(1);
    expect(detailNotices[0]!.body).toContain('Inspect alpha module');
    expect(ctrl.getActiveWorkSession()).toBeUndefined();

    // Repeated Enter refreshes the same detail notice instead of stacking duplicates
    ctrl.taskSidebar.handleInput('\r');
    detailNotices = ctrl.feed
      .getItems()
      .filter((i) => i.kind === 'notice' && i.title.includes('A1: Alpha child task'));
    expect(detailNotices).toHaveLength(1);

    // Reset to MAIN and navigate down across session rows and task rows to reach B1
    ctrl.taskSidebar.handleInput('u');
    for (let i = 0; i < 10 && ctrl.taskSidebar.getSelectedTask()?.key !== 'B1'; i += 1) {
      ctrl.taskSidebar.handleInput('j');
    }
    expect(ctrl.taskSidebar.getSelectedTask()?.key).toBe('B1');
    expect(ctrl.taskSidebar.getSelectedTask()?.id).toBe(s2TaskId);
    expect(ctrl.taskSidebar.getSelectedSession()?.session.code).toBe(s2.code);

    // Clicking another task row selects that task (not its parent session) without moving scroll
    const startBefore = ctrl.taskSidebar.getWindowStart();
    flushRender(ctrl);
    const geom = computeSplitWidths(136, true);
    const sidebarCol = geom.mainWidth + geom.gapWidth + 4;
    const frame = ctrl.tui.render(136).map(stripAnsi);
    const a1RowIdx = frame.findIndex((line) => line.slice(geom.mainWidth).includes('Alpha child task'));
    expect(a1RowIdx).toBeGreaterThan(4);
    const a1ScreenRow = a1RowIdx + 1;

    sendSgrLeftClick(term, sidebarCol, a1ScreenRow);
    flushRender(ctrl);
    expect(ctrl.getActiveWorkSession()).toBeUndefined();
    expect(ctrl.taskSidebar.getSelectedTask()?.key).toBe('A1');
    expect(ctrl.taskSidebar.getWindowStart()).toBe(startBefore);

    // Double-click on indented task A1 views task detail rather than entering parent session s1
    sendSgrLeftClick(term, sidebarCol, a1ScreenRow);
    flushRender(ctrl);
    expect(ctrl.getActiveWorkSession()).toBeUndefined();
    detailNotices = ctrl.feed
      .getItems()
      .filter((i) => i.kind === 'notice' && i.title.includes('A1: Alpha child task'));
    expect(detailNotices).toHaveLength(1);
  });

  it('live-updates indented task statuses in the sidebar for $task commands, Main tasks, and background DAG runs', async () => {
    const cwd = makeTempDir('orc-s59-live-');
    const taskStarted = new Deferred<void>();
    const releaseTask = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Build sidebar widget')) {
        taskStarted.resolve();
        await releaseTask.promise;
        return makeOkResponse('## Summary\nBuilt sidebar widget\n## Artifacts\n- task-sidebar.ts');
      }
      return makeOkResponse('ok');
    });

    const app = createTestApp(bridge, cwd);
    const term = new MemoryTerminal(136, 30);
    const ctrl = new OrcTuiController(app, { cwd, terminal: term, autoSummaryOnFinish: false });
    openControllers.push(ctrl);

    // 1. Lightweight task in Main renders indented under MAIN
    await ctrl.handleSubmit('$task add Review architecture');
    const mainSidebar = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
    expect(mainSidebar).toContain('MAIN');
    expect(mainSidebar).toContain('└─ ○ Review architecture');

    // 2. WorkSession tasks via $task add / $task done refresh immediately in sidebar
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'DAG live session',
      goal: 'Run background DAG task',
      cwd,
    });
    await ctrl.handleSubmit(`$session use ${ws.code}`);
    await ctrl.handleSubmit('$task add --checklist Verify checklist step');
    let wsSidebar = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
    expect(wsSidebar).toContain('└─ ○ Verify checklist step');

    const checklistTask = app.sessionTasks.listTasks(ws.id)[0]!;
    await ctrl.handleSubmit(`$task done ${checklistTask.id}`);
    wsSidebar = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
    expect(wsSidebar).toContain('└─ ✓ Verify checklist step');

    app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T1',
      title: 'Build sidebar widget',
      objective: 'Build sidebar widget',
    });
    ctrl.refreshUi({ dirtySessions: true });
    wsSidebar = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
    expect(wsSidebar).toContain('└─ ○ T1 Build sidebar');

    // 3. Background WorkSessionRunner DAG run emits tasks_updated -> flips T1 live from ○ to ⠋ to ✓
    const handle = app.workSessionRunner.dispatchRunTasks({
      sessionRef: ws.code,
      concurrency: 1,
      permissionMode: 'auto',
      emitHandoff: false,
    });
    await taskStarted.promise;
    await waitFor(() => {
      const rendered = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
      return /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] T1 Build sidebar/u.test(rendered);
    });

    releaseTask.resolve();
    await handle.promise;
    await waitFor(() => ctrl.taskSidebar.isSessionCollapsed(ws.id));

    // Session defaults to folded once done; Space unfolds to inspect ✓ tasks
    ctrl.taskSidebar.focused = true;
    const foldedSidebar = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
    expect(foldedSidebar).not.toContain('T1 Build sidebar');
    expect(foldedSidebar).toContain('▸2/2');

    ctrl.taskSidebar.handleInput('u');
    ctrl.taskSidebar.handleInput('j');
    ctrl.taskSidebar.handleInput(' ');
    expect(ctrl.taskSidebar.isSessionCollapsed(ws.id)).toBe(false);
    wsSidebar = ctrl.taskSidebar.render(42, 24).map(stripAnsi).join('\n');
    expect(wsSidebar).toContain('✓ T1 Build sidebar');
  });
});

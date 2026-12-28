import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import type { BoardSessionRow } from '../src/cli/tui/components/board-overlay.js';
import {
  TaskSidebarComponent,
  type SessionSidebarLiveMeta,
  type TaskSidebarAction,
} from '../src/cli/tui/components/task-sidebar.js';
import { parseBindingSpec, type SessionTaskTreeNode, type WorkSession } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

function makeTempDir(prefix = 'orc-s113-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  constructor(columns = 132, rows = 30) {
    this.columns = columns;
    this.rows = rows;
  }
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

function makeSession(overrides: Partial<WorkSession> = {}): WorkSession {
  const now = new Date().toISOString();
  return {
    id: 'wses_s113_1',
    domainId: 'dom_personal',
    code: 'S-113',
    title: '优化前后端查询性能与缓存结构',
    goal: '优化性能',
    status: 'active',
    policy: {
      style: 'sage',
      preset: 'epic',
      phaseGate: 'none',
      verificationMode: 'strict',
    },
    autoCreated: false,
    cwd: '/tmp/demo',
    transcriptSessionId: 'ses_s113_1',
    activePlanVersion: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTaskNode(overrides: Partial<SessionTaskTreeNode> = {}): SessionTaskTreeNode {
  const now = new Date().toISOString();
  return {
    id: 'tsk_s113_1',
    scopeType: 'work_session',
    scopeId: 'wses_s113_1',
    key: 'T1',
    position: 0,
    title: '后端批量查询优化',
    objective: '消除 N+1',
    acceptance: '单测通过',
    dependsOn: [],
    roleId: 'fixer',
    status: 'in_progress',
    artifacts: [],
    attempts: 1,
    createdAt: now,
    updatedAt: now,
    depth: 0,
    children: [],
    ...overrides,
  };
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-s113',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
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

describe('S-113: Session sidebar active working role visibility', () => {
  it('renders dedicated indented working role rows beneath running sessions without truncation at standard/narrow widths', () => {
    const ws1 = makeSession({ id: 'ws_1', code: 'S-101', title: '重构支付网关与幂等逻辑' });
    const ws2 = makeSession({ id: 'ws_2', code: 'S-102', title: '常规等待中会话', status: 'waiting' });
    const rows: BoardSessionRow[] = [
      { session: ws1, completedTasks: 0, totalTasks: 0, isActive: true },
      { session: ws2, completedTasks: 0, totalTasks: 0, isActive: false },
    ];
    const now = Date.now();
    const liveMap = new Map<string, SessionSidebarLiveMeta>([
      [
        ws1.id,
        {
          startedAt: now - 25_000,
          activeRoleLabel: '@oracle+1',
          activeRoles: [
            {
              roleId: 'oracle',
              label: '@oracle',
              detail: 'codex@gpt-6.3',
              startedAt: now - 14_000,
              source: 'delegation',
            },
            {
              roleId: 'explorer',
              label: '@explorer',
              detail: 'antigravity',
              startedAt: now - 8_000,
              source: 'delegation',
            },
          ],
          waitingApproval: false,
          queuedCount: 0,
        },
      ],
    ]);

    const actions: TaskSidebarAction[] = [];
    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        main: {
          running: false,
          isActive: false,
          activeRoleLabel: '@council:arch',
          activeRoles: [
            {
              roleId: 'council',
              label: '@council:arch',
              detail: '2 seats',
              startedAt: now - 11_000,
              source: 'delegation',
            },
          ],
        },
        sessions: rows,
        activeWorkSessionId: ws1.id,
        currentPermissionMode: 'auto',
        busy: false,
        liveByWorkSessionId: liveMap,
        spinnerTick: 0,
      },
      (action) => actions.push(action),
      () => {},
    );

    // Works cleanly at narrow (28), standard 130-col split (33), and wide (48) sidebar widths
    for (const width of [28, 33, 48]) {
      const rendered = sidebar.render(width, 22);
      for (const line of rendered) {
        expect(visibleWidth(line), `width=${width}`).toBeLessThanOrEqual(width);
      }
      const plainLines = rendered.map(stripAnsi);
      const joined = plainLines.join('\n');
      expect(joined, `width=${width}`).toContain('└─ ⠋ @council:arch');
      expect(joined, `width=${width}`).toContain('├─ ⠋ @oracle');
      expect(joined, `width=${width}`).toContain('└─ ⠋ @explorer');
    }

    // Wide sidebar also surfaces the compact model/seat detail
    const widePlain = sidebar.render(48, 22).map(stripAnsi).join('\n');
    expect(widePlain).toContain('codex@gpt-6.3');
    expect(widePlain).toContain('2 seats');

    // Keyboard navigation skips non-focusable active_role rows cleanly (S-101 -> S-102 in one 'j')
    sidebar.focused = true;
    expect(sidebar.getSelectedSession()?.session.code).toBe('S-101');
    sidebar.handleInput('j');
    expect(sidebar.getSelectedSession()?.session.code).toBe('S-102');
    sidebar.handleInput('k');
    expect(sidebar.getSelectedSession()?.session.code).toBe('S-101');

    // Double-clicking an active_role row activates its parent WorkSession
    const lines = sidebar.render(36, 22);
    const oracleLineIdx = lines.findIndex((l) => stripAnsi(l).includes('@oracle'));
    expect(oracleLineIdx).toBeGreaterThan(0);
    const panelRow = oracleLineIdx + 1; // 1-indexed screen row
    expect(sidebar.handleRowClick(panelRow, 1000)).toBe('selected');
    expect(sidebar.handleRowClick(panelRow, 1100)).toBe('activated');
    expect(actions).toContainEqual({ type: 'select_session', sessionCode: 'S-101' });
  });

  it('shows @role on active task rows even at narrow widths (32 cols) and keeps working role visible when tasks are collapsed', () => {
    const ws = makeSession({ id: 'ws_tasks', code: 'S-105', title: '多任务协同' });
    const t1 = makeTaskNode({
      id: 't1',
      scopeId: ws.id,
      key: 'T1',
      title: '后端批量查询优化',
      roleId: 'fixer',
      status: 'in_progress',
    });
    const t2 = makeTaskNode({
      id: 't2',
      scopeId: ws.id,
      key: 'T2',
      title: '前端骨架屏渲染',
      roleId: 'designer',
      status: 'pending',
    });
    const row: BoardSessionRow = {
      session: ws,
      completedTasks: 0,
      totalTasks: 2,
      taskTree: [t1, t2],
      isActive: true,
    };
    const now = Date.now();
    const liveMap = new Map<string, SessionSidebarLiveMeta>([
      [
        ws.id,
        {
          startedAt: now - 10_000,
          activeRoleLabel: '@fixer',
          activeRoles: [
            {
              roleId: 'fixer',
              label: '@fixer',
              detail: 'T1',
              startedAt: now - 10_000,
              source: 'task',
            },
          ],
          waitingApproval: false,
          queuedCount: 0,
        },
      ],
    ]);

    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        sessions: [row],
        activeWorkSessionId: ws.id,
        currentPermissionMode: 'auto',
        busy: false,
        liveByWorkSessionId: liveMap,
        spinnerTick: 0,
      },
      () => {},
      () => {},
    );
    sidebar.focused = true;

    // Expanded at standard narrow sidebar width (32 cols): T1 shows @fixer directly on task row (not duplicated)
    const expandedLines = sidebar.render(32, 18);
    for (const line of expandedLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(32);
    }
    const expandedPlain = expandedLines.map(stripAnsi);
    const fixerMatches = expandedPlain.filter((l) => l.includes('@fixer'));
    expect(fixerMatches).toHaveLength(1);
    expect(fixerMatches[0]).toContain('T1');

    // Collapsed (press left arrow): task rows fold into ▸0/2, but active @fixer worker remains visible underneath
    sidebar.handleInput('\x1b[D');
    expect(sidebar.isSessionCollapsed(ws.id)).toBe(true);
    const collapsedLines = sidebar.render(32, 18);
    for (const line of collapsedLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(32);
    }
    const collapsedPlain = collapsedLines.map(stripAnsi).join('\n');
    expect(collapsedPlain).toContain('▸0/2');
    expect(collapsedPlain).toContain('└─ ⠋ @fixer');
  });

  it('tracks live delegations, active code reviews, and running task roles end-to-end in OrcTuiController sidebar', async () => {
    const dir = makeTempDir('orc-s113-e2e-');
    // Initialize a minimal git repo with one uncommitted file so ReviewService.runReview can execute
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'demo.ts'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', 'demo.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'demo.ts'), 'export const a = 2;\n', 'utf8');

    const consultStarted = new Deferred<void>();
    const releaseConsult = new Deferred<void>();
    const reviewStarted = new Deferred<void>();
    const releaseReview = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('check cache architecture')) {
        consultStarted.resolve();
        await releaseConsult.promise;
        return { text: 'Oracle architecture advice' };
      }
      if (req.sessionId.startsWith('review_')) {
        reviewStarted.resolve();
        await releaseReview.promise;
        return { text: JSON.stringify({ status: 'ok', findings: [], summary: 'Looks clean' }) };
      }
      return { text: 'ok' };
    });

    const orcHome = makeTempDir('orc-s113-home-');
    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      handoffDistillTimeoutMs: 50,
    });
    openApps.push(app);
    seedProvider(app);
    app.roles.setRoleBinding('oracle', parseBindingSpec('native:openai@gpt-4o'));
    app.roles.setRoleBinding('reviewer', parseBindingSpec('native:openai@gpt-4o'));
    app.domains.update('personal', { defaultCwd: dir });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: '评审与架构检查',
      goal: '测试侧边栏显示工作中的角色',
      cwd: dir,
    });

    const ctrl = new OrcTuiController(app, {
      domainSlug: 'personal',
      cwd: dir,
      workSessionRef: ws.code,
      terminal: new MemoryTerminal(132, 30),
    });
    openControllers.push(ctrl);

    const renderSidebarPlain = () =>
      (ctrl as unknown as { taskSidebar: TaskSidebarComponent }).taskSidebar
        .render(36, 22)
        .map(stripAnsi)
        .join('\n');

    // 1. Running specialist delegation (@oracle) linked to ws appears live in sidebar
    const consultPromise = app.delegations.runSpecialist('oracle', 'check cache architecture', {
      domainSlug: 'personal',
      cwd: dir,
      parentSessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      onStateChanged: () => ctrl.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false }),
    });
    await consultStarted.promise;
    expect(renderSidebarPlain()).toContain('@oracle');
    releaseConsult.resolve();
    await consultPromise;
    expect(renderSidebarPlain()).not.toContain('@oracle');

    // 2. Running code review (@reviewer) linked to ws appears live in sidebar and clears on finish
    const reviewPromise = app.review.runReview({
      domainSlug: 'personal',
      cwd: dir,
      workSessionId: ws.id,
      mode: 'uncommitted',
      onStateChanged: () => ctrl.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false }),
    });
    await reviewStarted.promise;
    expect(renderSidebarPlain()).toContain('@reviewer');
    releaseReview.resolve();
    await reviewPromise;
    expect(renderSidebarPlain()).not.toContain('@reviewer');

    // 3. Running task worker with roleId appears live in sidebar
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'T1', title: '修复缓存失效', roleId: 'fixer', status: 'in_progress' },
    ]);
    ctrl.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
    expect(renderSidebarPlain()).toContain('@fixer');
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CURSOR_MARKER, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeRunRequest } from '../src/adapters/harnix/bridge.js';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  StatusLineComponent,
  fitPrioritySegments,
} from '../src/cli/tui/components/status-line.js';
import { MIN_SPLIT_WIDTH, computeSplitWidths } from '../src/cli/tui/components/split-workspace.js';
import { parseBindingSpec } from '../src/domain/types.js';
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
  readonly writes: string[] = [];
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
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;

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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-5', 'gpt-5-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('Slice 22: Right Task Sidebar, Adaptive Statusline & Task Permission Inheritance', () => {
  it('renders right Task Sidebar side-by-side on wide screens, auto-folds on narrow screens, keeps CJK alignment & IME cursor offset intact during scrollback', async () => {
    const projectDir = await makeTempDir('orc-s22-layout-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      app.planner.createTask({
        title: '重构支付网关🚀\n多行控制\x1b[2J',
        problem: '清理历史逻辑',
        tier: 'complex',
      });
      app.planner.createTask({
        title: '修复中文搜索排序边界',
        problem: '边界 case',
        tier: 'simple',
      });

      const term = new MemoryTerminal(130, 28);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      ctrl.tui.setFocus(ctrl.composer);

      // 1. Wide layout (130 cols): fills full terminal height (28 rows), composer pinned to bottom
      //    right above statusline, and right Task Sidebar spans full body height (rows 0..26).
      const wideLines = ctrl.tui.render(130);
      const geom130 = computeSplitWidths(130, true);
      expect(geom130.splitActive).toBe(true);
      expect(geom130.sidebarWidth).toBe(33);
      expect(geom130.mainWidth).toBe(96);
      expect(computeSplitWidths(MIN_SPLIT_WIDTH, true).sidebarWidth).toBe(28);
      expect(computeSplitWidths(124, true)).toEqual({
        splitActive: true,
        mainWidth: 86,
        sidebarWidth: 37,
        gapWidth: 1,
      });
      expect(computeSplitWidths(125, true)).toEqual({
        splitActive: true,
        mainWidth: 96,
        sidebarWidth: 28,
        gapWidth: 1,
      });
      expect(computeSplitWidths(140, true)).toEqual({
        splitActive: true,
        mainWidth: 97,
        sidebarWidth: 42,
        gapWidth: 1,
      });
      expect(computeSplitWidths(180, true).sidebarWidth).toBe(52);
      expect(wideLines.length).toBe(28);

      for (const line of wideLines) {
        expect(line).not.toMatch(/[\r\n\t]/u);
        expect(visibleWidth(line)).toBeLessThanOrEqual(130);
      }
      const widePlainLines = wideLines.map(stripAnsi);
      const widePlain = widePlainLines.join('\n');
      expect(widePlain).toContain('◆ Tasks 2/2');
      expect(widePlain).toContain('P-1');
      expect(widePlain).toContain('P-2');
      expect(widePlain).toContain('Ctrl+T hide tasks');
      expect(widePlain).toContain('Ctrl+R focus tasks');

      // Row 0 has both LaunchDeck top border and right Tasks sidebar top border
      expect(widePlainLines[0]).toContain('◆ orc');
      expect(widePlainLines[0]).toContain('◆ Tasks 2/2');
      // Row 26 (bottom of body) has both ComposerDock bottom border and right sidebar bottom border
      expect(widePlainLines[26]).toContain('ctx');
      expect(widePlainLines[26]).toContain('Ctrl+T hide');
      // Row 25 has ComposerDock prompt anchored at the bottom (not floating near the top)
      expect(widePlainLines[25]).toContain('›');
      // Row 27 (last row) is full-width StatusLine
      expect(widePlainLines[27]).toContain('Ctrl+T hide tasks');

      // Sidebar hidden still fills full terminal height with composer anchored at bottom
      ctrl.toggleTaskSidebar(false);
      const hiddenFullLines = ctrl.tui.render(130);
      expect(hiddenFullLines.length).toBe(28);
      expect(stripAnsi(hiddenFullLines[25]!)).toContain('›');
      expect(stripAnsi(hiddenFullLines[27]!)).toContain('Ctrl+T show tasks');
      ctrl.toggleTaskSidebar(true);

      // 2. Long conversation (> term.rows): fixed-viewport rendering keeps total height at term.rows
      //    with the right Task Sidebar permanently pinned while the left main feed scrolls independently,
      //    and CURSOR_MARKER stays inside left column.
      for (let i = 0; i < 20; i += 1) {
        ctrl.feed.addNotice('info', `History entry #${i + 1}`, `Line body ${i + 1} 中文内容测试`);
      }
      ctrl.composer.editor.setText('hello');
      const longLines = ctrl.tui.render(130);
      expect(longLines.length).toBe(term.rows);
      expect(ctrl.workspaceLayout.hasScrolledAboveTop()).toBe(true);
      expect(ctrl.workspaceLayout.getMaxScrollOffset()).toBeGreaterThan(10);

      for (const line of longLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(130);
      }

      // Bottom viewport lines MUST contain the right sidebar header & footer
      const viewportLines = longLines;
      const viewportPlain = viewportLines.map(stripAnsi).join('\n');
      expect(viewportPlain).toContain('◆ Tasks 2/2');
      expect(viewportPlain).toContain('Ctrl+T hide');
      expect(viewportPlain).toContain('History entry #20');

      // Scrolling up reveals older main history while keeping the right Task Sidebar pinned at row 0..26
      expect(ctrl.workspaceLayout.scrollToTop()).toBe(true);
      const scrolledLines = ctrl.tui.render(130);
      expect(scrolledLines.length).toBe(term.rows);
      const scrolledPlainLines = scrolledLines.map(stripAnsi);
      expect(scrolledPlainLines[0]).toContain('◆ orc');
      expect(scrolledPlainLines[0]).toContain('◆ Tasks 2/2');
      expect(scrolledPlainLines[26]).toContain('Ctrl+T hide');
      expect(scrolledPlainLines.join('\n')).toContain(
        t('tui.split.moreBelowFull', { count: ctrl.workspaceLayout.getScrollOffset() }),
      );
      ctrl.workspaceLayout.scrollToBottom();

      // Hardware IME CURSOR_MARKER must remain in the left column (col < mainWidth)
      const cursorLine = viewportLines.find((l) => l.includes(CURSOR_MARKER));
      expect(cursorLine).toBeDefined();
      const colBeforeCursor = visibleWidth(
        cursorLine!.slice(0, cursorLine!.indexOf(CURSOR_MARKER)),
      );
      expect(colBeforeCursor).toBeGreaterThan(0);
      expect(colBeforeCursor).toBeLessThan(geom130.mainWidth);

      // 3. Narrow layout (< MIN_SPLIT_WIDTH = 96): sidebar auto-folds cleanly while still filling full viewport
      term.resize(84, 24);
      const narrowLines = ctrl.tui.render(84);
      for (const line of narrowLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(84);
      }
      const narrowPlain = narrowLines.map(stripAnsi).join('\n');
      expect(narrowPlain).not.toContain('◆ Tasks 2/2');
      expect(narrowPlain).toContain('tasks(narrow)');

      // 4. Detail strip deduplicates identical status & checkpoint stage (no "completed · completed")
      const doneTask = app.planner.createTask({
        title: 'Done task dedupe',
        problem: 'verify dedupe',
        tier: 'simple',
      });
      app.planner.transitionTask(doneTask.id, 'running');
      app.planner.completeTask(doneTask.id, { verificationSummary: 'ok' });
      app.checkpoints.saveCheckpoint(doneTask.id, {
        stage: 'completed',
        nextAction: 'done',
        contextSummary: 'done',
      });
      ctrl.refreshUi();
      ctrl.setSidebarFocused(true);
      const doneIdx = ctrl.taskSidebar
        .getOrderedTasks()
        .findIndex((r) => r.task.code === doneTask.code);
      for (let i = 0; i < doneIdx; i += 1) {
        ctrl.taskSidebar.handleInput('\x1b[B');
      }
      const sidebarPlain = ctrl.taskSidebar.render(32, 20).map(stripAnsi).join('\n');
      expect(sidebarPlain).toContain('completed');
      expect(sidebarPlain).not.toContain('completed · completed');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('toggles sidebar via Ctrl+T (persisted) & /sidebar, switches tasks via Ctrl+R + arrows/Enter/1-9, and blocks switching while busy', async () => {
    const projectDir = await makeTempDir('orc-s22-interact-');
    const gate = new Deferred<string>();
    let turnStarted = false;
    const bridge = new FakeBridge(async (req: BridgeRunRequest) => {
      if (req.input.includes('HOLD_BUSY')) {
        turnStarted = true;
        const text = await gate.promise;
        return { text };
      }
      return { text: `ok: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      seedProvider(app);
      const t1 = app.planner.createTask({
        title: 'First Task',
        problem: 'Solve alpha',
        tier: 'simple',
      });
      const t2 = app.planner.createTask({
        title: 'Second Task',
        problem: 'Solve beta',
        tier: 'medium',
      });
      // Seed distinct message history on t1 so we verify history loads on switch
      app.store.appendMessage({
        sessionId: t1.orchestratorSessionId,
        role: 'assistant',
        content: 'Historical note inside First Task',
      });

      const term = new MemoryTerminal(130, 32);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      expect(ctrl.isTaskSidebarVisible()).toBe(true);
      expect(app.getUiPreferences().showTaskSidebar).toBe(true);

      // Ctrl+T (\x14) hides sidebar and persists preference
      term.sendInput('\x14');
      expect(ctrl.isTaskSidebarVisible()).toBe(false);
      expect(app.getUiPreferences().showTaskSidebar).toBe(false);
      const hiddenPlain = ctrl.tui.render(130).map(stripAnsi).join('\n');
      expect(hiddenPlain).not.toContain('◆ Tasks 2/2');
      expect(hiddenPlain).toContain('Ctrl+T show tasks');

      // Restarting controller respects persisted hidden state
      ctrl.stop();
      const term2 = new MemoryTerminal(130, 32);
      const ctrl2 = new OrcTuiController(app, { cwd: projectDir, terminal: term2 });
      void ctrl2.run();
      expect(ctrl2.isTaskSidebarVisible()).toBe(false);

      // Ctrl+R (\x12) auto-expands sidebar on wide terminal and focuses it
      term2.sendInput('\x12');
      expect(ctrl2.isTaskSidebarVisible()).toBe(true);
      expect(ctrl2.isTaskSidebarFocused()).toBe(true);

      // Move down & press Enter to switch to the second item in ordered list
      const ordered = ctrl2.taskSidebar.getOrderedTasks();
      expect(ordered.length).toBe(2);
      const secondTarget = ordered[1]!.task;
      term2.sendInput('\x1b[B'); // Down arrow
      term2.sendInput('\r'); // Enter
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);
      expect(ctrl2.getActiveTask()?.code).toBe(secondTarget.code);
      expect(ctrl2.getConversationMode()).toBe('orchestrator');

      // Focus again and use quick numeric shortcut '1' to jump directly to first task
      term2.sendInput('\x12');
      expect(ctrl2.isTaskSidebarFocused()).toBe(true);
      term2.sendInput('1');
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);
      const firstTarget = ordered[0]!.task;
      expect(ctrl2.getActiveTask()?.code).toBe(firstTarget.code);

      // Switch specifically to t1 via sidebar to confirm its history loads
      if (ctrl2.getActiveTask()?.code !== t1.code) {
        term2.sendInput('\x12');
        const t1Index = ctrl2.taskSidebar.getOrderedTasks().findIndex((r) => r.task.code === t1.code);
        term2.sendInput(String(t1Index + 1));
      }
      expect(ctrl2.getActiveTask()?.code).toBe(t1.code);
      expect(stripAnsi(ctrl2.feed.render(90).join('\n'))).toContain('Historical note inside First Task');

      // Pause active task via 'p' in focused sidebar
      term2.sendInput('\x12');
      term2.sendInput('p');
      expect(app.planner.getTask(t1.code).status).toBe('paused');

      // Clear focus via 'u' in focused sidebar
      term2.sendInput('u');
      expect(ctrl2.getActiveTask()).toBeUndefined();
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);

      // Narrow screen fallback: Ctrl+R opens FuzzyPickerModal instead of dead-ending
      term2.resize(MIN_SPLIT_WIDTH - 10, 28);
      term2.sendInput('\x12');
      expect(ctrl2.tui.hasOverlay()).toBe(true);
      term2.sendInput('\x1b'); // Esc closes modal
      expect(ctrl2.tui.hasOverlay()).toBe(false);

      // Restore wide screen and test busy-state guard
      term2.resize(130, 32);
      const busyTurn = ctrl2.handleSubmit('HOLD_BUSY');
      await waitFor(() => turnStarted);

      // Ctrl+T still toggles sidebar smoothly while busy
      term2.sendInput('\x14');
      expect(ctrl2.isTaskSidebarVisible()).toBe(false);
      term2.sendInput('\x14');
      expect(ctrl2.isTaskSidebarVisible()).toBe(true);

      // Ctrl+R focuses sidebar while a session is running, and numeric jump '1' switches tasks non-blockingly!
      term2.sendInput('\x12');
      expect(ctrl2.isTaskSidebarFocused()).toBe(true);
      term2.sendInput('1');
      expect(ctrl2.getActiveTask()).toBeDefined();
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);
      // Ctrl+X returns cleanly to the running session
      term2.sendInput('\x18');
      expect(ctrl2.getActiveTask()).toBeUndefined();

      gate.resolve('done');
      await busyTurn;
      expect(app.planner.getTask(t2.code).code).toBe(t2.code);
      ctrl2.stop();
    } finally {
      await app.close();
    }
  });

  it('adaptively hides lower-priority shortcuts in StatusLine across widths from 160 down to 24 columns without wrapping or overflow', () => {
    const status = new StatusLineComponent({
      sidebarEnabled: true,
      sidebarFocused: false,
      hasActiveTask: true,
      openTaskCount: 2,
      totalTaskCount: 5,
      busy: false,
    });

    const widths = [160, 120, 96, 72, 52, 36, 24];
    const renderedByWidth = new Map<number, string>();

    for (const w of widths) {
      const lines = status.render(w, { splitActive: w >= MIN_SPLIT_WIDTH, narrowFolded: w < MIN_SPLIT_WIDTH });
      expect(lines.length).toBe(1);
      expect(visibleWidth(lines[0]!)).toBeLessThanOrEqual(w);
      expect(lines[0]!).not.toMatch(/[\r\n\t]/u);
      renderedByWidth.set(w, stripAnsi(lines[0]!));
    }

    // Wide terminal displays full shortcut roster + task counter
    const wide = renderedByWidth.get(160)!;
    expect(wide).toContain('Ctrl+T hide tasks');
    expect(wide).toContain('Ctrl+R focus tasks');
    expect(wide).toContain('Ctrl+K mode');
    expect(wide).toContain('Ctrl+B board');
    expect(wide).toContain('Ctrl+P plan');
    expect(wide).toMatch(/Shift\+Tab preset|S-Tab preset/);
    expect(wide).toContain('tasks 2/5');

    // Constrained widths progressively drop low-priority items while keeping primary sidebar shortcut
    const mid = renderedByWidth.get(52)!;
    expect(mid).toMatch(/Ctrl\+T|\^T/);
    expect(mid).not.toContain('Shift+Tab preset');
    expect(mid).not.toContain('Ctrl+P plan');

    // Ultra-narrow width still renders primary shortcut cleanly without throwing or overflowing
    const tiny = renderedByWidth.get(24)!;
    expect(tiny).toMatch(/Ctrl\+T|\^T/);
    expect(visibleWidth(tiny)).toBeLessThanOrEqual(24);

    // Direct unit check on fitPrioritySegments priority ordering
    const fitted = fitPrioritySegments(
      [
        { id: 'low', priority: 10, full: 'LOW_ITEM_LONG' },
        { id: 'high', priority: 0, full: 'HIGH' },
        { id: 'mid', priority: 5, full: 'MID_ITEM' },
      ],
      16,
      '  ',
    );
    expect(fitted.includedIds).toEqual(['high', 'mid']);
    expect(visibleWidth(fitted.text)).toBeLessThanOrEqual(16);
  });

  it('migrates legacy SQLite v4 DB to v5 and propagates active permissionMode across task creation, auto-tracking, switching, roles, subtasks & CLI', async () => {
    const projectDir = await makeTempDir('orc-s22-perm-');
    const dbPath = path.join(projectDir, 'orc.db');

    // 1. Seed a genuine SQLite v4 database (without permission_mode column on tasks)
    const initialStore = new SqliteStore({ dbPath });
    const legacyDomain = initialStore.getActiveDomain()!;
    const legacyTask = initialStore.createTask({
      domainId: legacyDomain.id,
      domainSlug: legacyDomain.slug,
      title: 'Legacy v4 task',
      problem: 'Migrated from v4',
      cwd: projectDir,
    });
    // Roll back v5 column to simulate a genuine pre-v5 (v4) database on disk
    initialStore.db.exec(`
      ALTER TABLE tasks DROP COLUMN permission_mode;
      DELETE FROM schema_migrations WHERE version >= 5;
    `);
    initialStore.close();

    // Verify column is absent before re-opening
    const rawDb = new DatabaseSync(dbPath);
    const colsBefore = rawDb.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
    expect(colsBefore.some((c) => c.name === 'permission_mode')).toBe(false);
    rawDb.close();

    // Re-open via OrcApp -> triggers v5 migration cleanly and preserves legacy task
    const bridge = new FakeBridge(async (req) => ({
      text: `## Summary\nRan with perm=${req.binding.permissionMode}\nARTIFACTS: src/a.ts`,
    }));
    const app = createOrcApp({ dbPath, homeDir: projectDir, bridge });
    try {
      seedProvider(app);
      const migratedLegacy = app.planner.getTask(legacyTask.code);
      expect(migratedLegacy.title).toBe('Legacy v4 task');
      expect(migratedLegacy.permissionMode).toBeUndefined();

      // 2. In TUI, switch to /perm auto -> create tasks via /task new, /promote & auto-tracking
      const term = new MemoryTerminal(130, 32);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      await ctrl.handleSubmit('$permission auto');
      expect(ctrl.getPermissionMode()).toBe('auto');
      expect(app.getUiPreferences().permissionMode).toBe('auto');

      // Manual /task new inherits 'auto'
      await ctrl.handleSubmit('$task new --tier simple Auto Task :: Execute with auto');
      const autoTask = ctrl.getActiveTask()!;
      expect(autoTask.permissionMode).toBe('auto');

      // /promote inherits 'auto'
      await ctrl.handleSubmit('$switch chat');
      await ctrl.handleSubmit('$promote Promoted Auto Task');
      const promotedTask = ctrl.getActiveTask()!;
      expect(promotedTask.permissionMode).toBe('auto');

      // Auto-created long-horizon task in Orchestrator (opt-in via `$task auto on`) dispatches in background and inherits 'auto'
      await ctrl.handleSubmit('$task exit');
      await ctrl.handleSubmit('$task auto on');
      await ctrl.handleSubmit(
        '请帮我分步骤重构整个订单结算模块：先调研现有表结构，再设计状态机与并发控制方案，最后补齐回归测试并验证。',
      );
      expect(ctrl.getActiveTask()).toBeUndefined();
      const autoTracked = app.planner
        .listTasks('personal')
        .find((t) => t.autoCreated && t.title.includes('订单结算'));
      expect(autoTracked).toBeDefined();
      expect(autoTracked!.autoCreated).toBe(true);
      expect(autoTracked!.permissionMode).toBe('auto');
      await app.backgroundTasks.waitForTasks([autoTracked!.code]);

      // 3. Switch to /perm ask, create Ask Task, then switch back to Auto Task via sidebar:
      //    per D-1, TUI keeps current 'ask' permission mode (does not silently escalate to 'auto').
      await ctrl.handleSubmit('$permission ask');
      expect(ctrl.getPermissionMode()).toBe('ask');
      await ctrl.handleSubmit('$task new --tier simple Ask Task :: Execute with ask');
      const askTask = ctrl.getActiveTask()!;
      expect(askTask.permissionMode).toBe('ask');

      // Switch to autoTask via sidebar focus + numeric jump
      ctrl.setSidebarFocused(true);
      const autoIdx = ctrl.taskSidebar
        .getOrderedTasks()
        .findIndex((r) => r.task.code === autoTask.code);
      expect(autoIdx).toBeGreaterThanOrEqual(0);
      ctrl.taskSidebar.handleInput(String(autoIdx + 1));
      expect(ctrl.getActiveTask()?.code).toBe(autoTask.code);
      expect(ctrl.getPermissionMode()).toBe('ask');

      bridge.calls.length = 0;
      await ctrl.handleSubmit('check current mode');
      await app.backgroundTasks.waitForTasks([autoTask.code]);
      expect(bridge.calls[0]?.binding.permissionMode).toBe('ask');

      // 4. Stale binding.permissionMode on @fixer or subtask MUST NOT block /perm auto
      app.roles.setRoleBinding(
        'fixer',
        parseBindingSpec('native:openai@gpt-5', { permissionMode: 'ask' }),
      );
      app.roles.setRoleBinding(
        'explorer',
        parseBindingSpec('native:openai@gpt-5-mini', { permissionMode: 'auto' }),
      );

      // Assign subtasks while currently in 'ask' mode
      app.orchestrator.addSubtask(autoTask.code, {
        key: 'S1',
        title: 'Direct worker',
        objective: 'Implement change',
      });
      app.orchestrator.addSubtask(autoTask.code, {
        key: 'S2',
        title: 'Fixer role worker',
        objective: 'Fix edge case',
        dependsOn: ['S1'],
      });
      app.orchestrator.addSubtask(autoTask.code, {
        key: 'S3',
        title: 'Explorer readonly worker',
        objective: 'Inspect code',
        dependsOn: ['S2'],
      });
      await ctrl.handleSubmit('$assign S1 native:openai@gpt-4o');
      await ctrl.handleSubmit('$assign S2 role:fixer');
      await ctrl.handleSubmit('$assign S3 role:explorer');

      // S1 binding must NOT freeze permissionMode='ask'
      const s1AfterAssign = app.orchestrator.listSubtasks(autoTask.code).find((s) => s.key === 'S1')!;
      expect(s1AfterAssign.binding?.permissionMode).toBeUndefined();

      // Now switch to $permission auto and run DAG -> S1 and S2 inherit 'auto', S3 stays hard 'readonly'
      await ctrl.handleSubmit('$permission auto');
      expect(app.planner.getTask(autoTask.code).permissionMode).toBe('auto');

      bridge.calls.length = 0;
      await ctrl.handleSubmit('$run');
      const perms = bridge.calls.map((c) => c.binding.permissionMode);
      expect(perms).toEqual(['auto', 'auto', 'readonly']);

      ctrl.stop();
    } finally {
      await app.close();
    }

    // 5. CLI without -p must preserve persisted 'auto' preference & task's inherited permissionMode
    const cliBridge = new FakeBridge(async (req) => ({
      text: `## Summary\ncli-perm=${req.binding.permissionMode}`,
    }));
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: projectDir, bridge: cliBridge }));
      cli.exitOverride();

      // Create a fresh direct task via CLI without --permission -> inherits persisted 'auto'
      await cli.parseAsync([
        'node',
        'orc',
        'task',
        'new',
        'CLI Auto Task',
        '--tier',
        'simple',
        '--json',
      ]);
      const createdJson = JSON.parse(stdoutChunks.join('')) as { code: string; permissionMode: string };
      expect(createdJson.permissionMode).toBe('auto');

      // Run that task via CLI without -p -> inherits task's 'auto' instead of defaulting to 'ask'
      stdoutChunks.length = 0;
      cliBridge.calls.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'run', createdJson.code, '--json']);
      expect(cliBridge.calls[0]?.binding.permissionMode).toBe('auto');

      // Explicit -p readonly overrides cleanly
      stdoutChunks.length = 0;
      cliBridge.calls.length = 0;
      await cli.parseAsync(['node', 'orc', 'chat', 'hello', '-p', 'readonly', '--json']);
      expect(cliBridge.calls[0]?.binding.permissionMode).toBe('readonly');

      // One-shot chat without -p still inherits persisted 'auto'
      stdoutChunks.length = 0;
      cliBridge.calls.length = 0;
      await cli.parseAsync(['node', 'orc', 'chat', 'hello again', '--json']);
      expect(cliBridge.calls[0]?.binding.permissionMode).toBe('auto');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('ignores Kitty keyboard protocol key-release and key-repeat events on global shortcuts and overlay toggles without breaking normal key repeat', async () => {
    const projectDir = await makeTempDir('orc-s22-kitty-events-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const t1 = app.planner.createTask({
        title: 'Task Alpha',
        problem: 'Verify Kitty press/repeat/release handling',
        tier: 'simple',
      });
      app.planner.createTask({
        title: 'Task Beta',
        problem: 'Second task for arrow navigation repeat',
        tier: 'simple',
      });
      const plan = app.store.createTaskPlan({
        taskId: t1.id,
        markdown: '# Plan\n\n## Analysis\nok\n\n## Steps\n1. step\n\n## Risks\nnone\n\n## Acceptance\npass',
        sections: { analysis: 'ok', steps: '1. step', risks: 'none', acceptance: 'pass' },
      });
      app.store.updateTask(t1.id, { status: 'plan_ready', activePlanVersion: plan.version });

      const term = new MemoryTerminal(130, 32);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      // Start from hidden sidebar to reproduce exact Ctrl+T flash-open-then-hide symptom
      ctrl.toggleTaskSidebar(false);
      expect(ctrl.isTaskSidebarVisible()).toBe(false);

      // Ctrl+T press -> single release -> repeat -> alternate-key release must keep sidebar open
      term.sendInput('\x1b[116;5u');
      expect(ctrl.isTaskSidebarVisible()).toBe(true);
      term.sendInput('\x1b[116;5:3u');
      expect(ctrl.isTaskSidebarVisible()).toBe(true);
      term.sendInput('\x1b[116;5:2u');
      expect(ctrl.isTaskSidebarVisible()).toBe(true);
      term.sendInput('\x1b[116::116;5:3u');
      expect(ctrl.isTaskSidebarVisible()).toBe(true);

      // Second Ctrl+T press (:1u) -> release (:3u) hides cleanly and stays hidden
      term.sendInput('\x1b[116;5:1u');
      expect(ctrl.isTaskSidebarVisible()).toBe(false);
      term.sendInput('\x1b[116;5:3u');
      expect(ctrl.isTaskSidebarVisible()).toBe(false);

      // Ctrl+R from hidden sidebar expands & focuses, and release/repeat must NOT unfocus
      term.sendInput('\x1b[114;5u');
      expect(ctrl.isTaskSidebarVisible()).toBe(true);
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('\x1b[114;5:3u');
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('\x1b[114;5:2u');
      expect(ctrl.isTaskSidebarFocused()).toBe(true);

      // Arrow key repeat inside focused sidebar MUST still work
      const beforeSelected = ctrl.taskSidebar.getSelectedTask()?.task.code;
      term.sendInput('\x1b[1;1:2B');
      expect(ctrl.taskSidebar.getSelectedTask()?.task.code).not.toBe(beforeSelected);

      // Second Ctrl+R press -> release -> repeat unfocuses cleanly and stays unfocused
      term.sendInput('\x1b[114;5u');
      expect(ctrl.isTaskSidebarFocused()).toBe(false);
      term.sendInput('\x1b[114;5:3u');
      expect(ctrl.isTaskSidebarFocused()).toBe(false);
      term.sendInput('\x1b[114;5:2u');
      expect(ctrl.isTaskSidebarFocused()).toBe(false);

      // Ctrl+O (expand details) toggles once across press + release + repeat
      const initialExpand = app.getUiPreferences().expandDetails;
      term.sendInput('\x1b[111;5u');
      expect(app.getUiPreferences().expandDetails).toBe(!initialExpand);
      term.sendInput('\x1b[111;5:3u');
      expect(app.getUiPreferences().expandDetails).toBe(!initialExpand);
      term.sendInput('\x1b[111;5:2u');
      expect(app.getUiPreferences().expandDetails).toBe(!initialExpand);

      // Shift+Tab cycles saved presets by exactly one step across press + release + repeat
      app.agents.saveAgentPreset({
        id: 'p-high',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
        reasoningEffort: 'high',
      });
      app.agents.saveAgentPreset({
        id: 'p-low',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
        reasoningEffort: 'low',
      });
      term.sendInput('\x1b[9;2u');
      expect(app.agents.getActiveAgentPresetId()).toBe('p-high');
      expect(app.getUiPreferences().reasoningEffort).toBe('high');
      term.sendInput('\x1b[9;2:3u');
      expect(app.agents.getActiveAgentPresetId()).toBe('p-high');
      expect(app.getUiPreferences().reasoningEffort).toBe('high');
      term.sendInput('\x1b[9;2:2u');
      expect(app.agents.getActiveAgentPresetId()).toBe('p-high');
      expect(app.getUiPreferences().reasoningEffort).toBe('high');

      // Ctrl+B opens Board; repeat/release keep it open; second Ctrl+B closes and release does NOT reopen
      term.sendInput('\x1b[98;5u');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b[98;5:2u');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b[98;5:3u');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b[98;5u');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      term.sendInput('\x1b[98;5:3u');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Ctrl+N opens Inbox; repeat/release keep it open; second Ctrl+N closes and release does NOT reopen
      term.sendInput('\x1b[110;5u');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      term.sendInput('\x1b[110;5:2u');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      term.sendInput('\x1b[110;5:3u');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      term.sendInput('\x1b[110;5u');
      expect(ctrl.isInboxOverlayOpen()).toBe(false);
      term.sendInput('\x1b[110;5:3u');
      expect(ctrl.isInboxOverlayOpen()).toBe(false);

      // Ctrl+P opens Plan Viewer when task has a plan; repeat/release keep it open; close + release stays closed
      await ctrl.handleSubmit(`$task use ${t1.code}`);
      term.sendInput('\x1b[112;5u');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b[112;5:2u');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b[112;5:3u');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b[112;5u');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      term.sendInput('\x1b[112;5:3u');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Single Ctrl+C tap (press + release + repeat) on idle empty composer must NOT immediately quit
      term.sendInput('\x1b[99;5u');
      term.sendInput('\x1b[99;5:3u');
      term.sendInput('\x1b[99;5:2u');
      // Composer still accepts edits & Backspace repeat still works
      ctrl.composer.editor.setText('abc');
      term.sendInput('\x1b[127;1:2u');
      expect(ctrl.composer.editor.getText()).toBe('ab');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});

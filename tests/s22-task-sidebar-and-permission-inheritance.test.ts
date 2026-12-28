import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CURSOR_MARKER, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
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

function seedLegacyV4Database(dbPath: string, projectDir: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES (1,'2026-12-01'),(2,'2026-12-01'),(3,'2026-12-01'),(4,'2026-12-01');

    CREATE TABLE domains (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', default_cwd TEXT, system_prompt TEXT,
      default_binding_json TEXT, allowed_providers_json TEXT, env_passthrough_json TEXT,
      is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
      api_key_env TEXT, secret_ref TEXT, default_model TEXT NOT NULL, models_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'orchestrator', 'task_orchestrator', 'subtask')),
      task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT, acp_session_id TEXT,
      cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, thinking TEXT, tool_calls_json TEXT, usage_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, problem TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('draft','exploring','planning','plan_ready','approved','running','verifying','paused','blocked','completed','failed','cancelled')),
      tier TEXT NOT NULL DEFAULT 'medium' CHECK (tier IN ('simple','medium','complex')),
      policy_json TEXT NOT NULL DEFAULT '{"planMode":"light","executionMode":"direct","verificationMode":"strict"}',
      auto_created INTEGER NOT NULL DEFAULT 0, route_reason TEXT, verification_summary TEXT,
      cwd TEXT NOT NULL, origin_session_id TEXT, orchestrator_session_id TEXT NOT NULL,
      active_plan_version INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE task_plans (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, markdown TEXT NOT NULL, sections_json TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id, version)
    );
    CREATE TABLE subtasks (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      key TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, acceptance TEXT NOT NULL DEFAULT '',
      depends_on_json TEXT NOT NULL DEFAULT '[]', role_id TEXT, binding_json TEXT, status TEXT NOT NULL,
      session_id TEXT NOT NULL, summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]',
      error TEXT, attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_id, key)
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      task_id TEXT, subtask_id TEXT, harness_kind TEXT NOT NULL, agent_ref TEXT NOT NULL,
      model TEXT, status TEXT NOT NULL, usage_json TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE TABLE run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE task_todos (
      id TEXT PRIMARY KEY, scope_type TEXT NOT NULL CHECK (scope_type IN ('task', 'session')),
      scope_id TEXT NOT NULL, parent_id TEXT REFERENCES task_todos(id) ON DELETE CASCADE,
      position INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'blocked', 'cancelled')),
      note TEXT, owner_subtask_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE task_checkpoints (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, stage TEXT NOT NULL, confirmed_intent TEXT, criterion TEXT,
      decisions_json TEXT NOT NULL DEFAULT '[]', blockers_json TEXT NOT NULL DEFAULT '[]',
      next_action TEXT NOT NULL DEFAULT '', context_summary TEXT NOT NULL DEFAULT '',
      active_subtask_keys_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL,
      UNIQUE(task_id, version)
    );
    CREATE TABLE role_delegations (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      parent_session_id TEXT, task_id TEXT,
      role_id TEXT NOT NULL CHECK (role_id IN ('orchestrator','explorer','oracle','council','designer','fixer')),
      mode TEXT NOT NULL CHECK (mode IN ('sync','background','direct','council')),
      prompt TEXT NOT NULL, binding_label TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
      result_summary TEXT, result_content TEXT, council_payload_json TEXT, error TEXT,
      duration_ms INTEGER, started_at TEXT NOT NULL, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE task_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_status TEXT NOT NULL, to_status TEXT NOT NULL, from_tier TEXT NOT NULL, to_tier TEXT NOT NULL,
      reason TEXT, actor TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL
    );
  `);
  db.prepare(
    "INSERT INTO domains VALUES ('dom_1', 'personal', 'Personal', '', ?, NULL, NULL, NULL, NULL, 1, '2026-12-01', '2026-12-01')",
  ).run(projectDir);
  db.prepare(
    "INSERT INTO sessions VALUES ('ses_legacy1', 'dom_1', 'task_orchestrator', 'tsk_legacy1', NULL, 'Legacy v4 task', NULL, NULL, ?, '2026-12-01', '2026-12-01')",
  ).run(projectDir);
  db.prepare(
    `INSERT INTO tasks VALUES (
      'tsk_legacy1', 'dom_1', 'P-1', 'Legacy v4 task', 'Migrated from v4', 'draft', 'medium',
      '{"planMode":"light","executionMode":"direct","verificationMode":"strict"}',
      0, NULL, NULL, ?, NULL, 'ses_legacy1', NULL, '2026-12-01', '2026-12-01'
    )`,
  ).run(projectDir);
  db.close();
}

describe('Slice 22: Right Sessions Sidebar, Adaptive Statusline & WorkSession Permission Inheritance', () => {
  it('renders right Sessions Sidebar side-by-side on wide screens, auto-folds on narrow screens, keeps CJK alignment & IME cursor offset intact during scrollback', async () => {
    const projectDir = await makeTempDir('orc-s22-layout-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      app.workSessions.createWorkSession({
        title: '重构支付网关🚀\n多行控制\x1b[2J',
        goal: '清理历史逻辑',
        preset: 'epic',
      });
      app.workSessions.createWorkSession({
        title: '修复中文搜索排序边界',
        goal: '边界 case',
        preset: 'ship',
      });

      const term = new MemoryTerminal(130, 28);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      ctrl.tui.setFocus(ctrl.composer);

      // 1. Wide layout (130 cols): fills full terminal height (28 rows), composer pinned to bottom
      //    right above statusline, and right Sessions Sidebar pinned in right column.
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
      expect(widePlain).toContain('◆ Sessions 2/2');
      expect(widePlain).toContain('MAIN');
      expect(widePlain).toContain('S-1');
      expect(widePlain).toContain('S-2');
      expect(widePlain).toContain('Ctrl+T hide sessions');
      expect(widePlain).toContain('Ctrl+R focus sessions');
      expect(widePlain).toContain('Ctrl+T hide');

      // Row 0 has both LaunchDeck top border and right Sessions sidebar top border
      expect(widePlainLines[0]).toContain('◆ orc');
      expect(widePlainLines[0]).toContain('◆ Sessions 2/2');
      // Row 26 (bottom of body) has ComposerDock bottom border
      expect(widePlainLines[26]).toContain('ctx');
      // Row 25 has ComposerDock prompt anchored at the bottom (not floating near the top)
      expect(widePlainLines[25]).toContain('›');
      // Row 27 (last row) is full-width StatusLine
      expect(widePlainLines[27]).toContain('Ctrl+T hide sessions');

      // Sidebar hidden still fills full terminal height with composer anchored at bottom
      ctrl.toggleTaskSidebar(false);
      const hiddenFullLines = ctrl.tui.render(130);
      expect(hiddenFullLines.length).toBe(28);
      expect(stripAnsi(hiddenFullLines[25]!)).toContain('›');
      expect(stripAnsi(hiddenFullLines[27]!)).toContain('Ctrl+T show sessions');
      ctrl.toggleTaskSidebar(true);

      // 2. Long conversation (> term.rows): fixed-viewport rendering keeps total height at term.rows
      //    with the right Sessions Sidebar permanently pinned while the left main feed scrolls independently,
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

      // Viewport lines MUST contain the right sidebar header & footer
      const viewportPlain = longLines.map(stripAnsi).join('\n');
      expect(viewportPlain).toContain('◆ Sessions 2/2');
      expect(viewportPlain).toContain('Ctrl+T hide');
      expect(viewportPlain).toContain('History entry #20');

      // Scrolling up reveals older main history while keeping the right Sessions Sidebar pinned
      expect(ctrl.workspaceLayout.scrollToTop()).toBe(true);
      const scrolledLines = ctrl.tui.render(130);
      expect(scrolledLines.length).toBe(term.rows);
      const scrolledPlainLines = scrolledLines.map(stripAnsi);
      expect(scrolledPlainLines[0]).toContain('◆ orc');
      expect(scrolledPlainLines[0]).toContain('◆ Sessions 2/2');
      expect(scrolledPlainLines.join('\n')).toContain('Ctrl+T hide');
      expect(scrolledPlainLines.join('\n')).toContain(
        t('tui.split.moreBelowFull', { count: ctrl.workspaceLayout.getScrollOffset() }),
      );
      ctrl.workspaceLayout.scrollToBottom();

      // Hardware IME CURSOR_MARKER must remain in the left column (col < mainWidth)
      const cursorLine = longLines.find((l) => l.includes(CURSOR_MARKER));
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
      expect(narrowPlain).not.toContain('◆ Sessions 2/2');
      expect(narrowPlain).toContain('sessions(narrow)');

      // 4. Closed (done) WorkSession sorts after open sessions and renders ✓ icon cleanly
      const doneWs = app.workSessions.createWorkSession({
        title: 'Done session order check',
        goal: 'verify ordering',
        preset: 'ship',
      });
      app.workSessions.completeWorkSession(doneWs.id, { verificationSummary: 'ok' });
      app.checkpoints.saveCheckpoint(doneWs.id, {
        stage: 'done',
        nextAction: 'done',
        contextSummary: 'done',
      });
      ctrl.refreshUi({ dirtySessions: true });
      const orderedAfterDone = ctrl.taskSidebar.getOrderedSessions();
      expect(orderedAfterDone[orderedAfterDone.length - 1]?.session.code).toBe(doneWs.code);
      const sidebarPlain = ctrl.taskSidebar.render(32, 20).map(stripAnsi).join('\n');
      expect(sidebarPlain).toContain(`✓ ${doneWs.code}`);
      expect(sidebarPlain).not.toContain('done · done');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('toggles sidebar via Ctrl+T (persisted), switches sessions via Ctrl+R + arrows/Enter/u, and switches non-blockingly while Main is running', async () => {
    const projectDir = await makeTempDir('orc-s22-interact-');
    const gate = new Deferred<string>();
    let turnStarted = false;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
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
      const s1 = app.workSessions.createWorkSession({
        title: 'First Session',
        goal: 'Solve alpha',
        preset: 'ship',
      });
      const s2 = app.workSessions.createWorkSession({
        title: 'Second Session',
        goal: 'Solve beta',
        preset: 'fix',
      });
      // Seed distinct message history on s1 so we verify history loads on switch
      app.store.appendMessage({
        sessionId: s1.transcriptSessionId,
        role: 'assistant',
        content: 'Historical note inside First Session',
      });

      const term = new MemoryTerminal(130, 32);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      expect(ctrl.isTaskSidebarVisible()).toBe(true);
      expect(app.getUiPreferences().showSessionSidebar).toBe(true);

      // Ctrl+T (\x14) hides sidebar and persists preference
      term.sendInput('\x14');
      expect(ctrl.isTaskSidebarVisible()).toBe(false);
      expect(app.getUiPreferences().showSessionSidebar).toBe(false);
      const hiddenPlain = ctrl.tui.render(130).map(stripAnsi).join('\n');
      expect(hiddenPlain).not.toContain('◆ Sessions 2/2');
      expect(hiddenPlain).toContain('Ctrl+T show sessions');

      // Restarting controller respects persisted hidden state
      ctrl.stop();
      const term2 = new MemoryTerminal(130, 32);
      const ctrl2 = new OrcTuiController(app, { cwd: projectDir, terminal: term2 });
      void ctrl2.run();
      expect(ctrl2.isTaskSidebarVisible()).toBe(false);

      // Ctrl+R (\x12) auto-expands sidebar on wide terminal and focuses it (starts on pinned MAIN row)
      term2.sendInput('\x12');
      expect(ctrl2.isTaskSidebarVisible()).toBe(true);
      expect(ctrl2.isTaskSidebarFocused()).toBe(true);

      // Move down twice (MAIN -> ordered[0] -> ordered[1]) & press Enter to switch to second session
      const ordered = ctrl2.taskSidebar.getOrderedSessions();
      expect(ordered.length).toBe(2);
      const secondTarget = ordered[1]!.session;
      term2.sendInput('\x1b[B'); // Down arrow -> index 0
      term2.sendInput('\x1b[B'); // Down arrow -> index 1
      term2.sendInput('\r'); // Enter
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);
      expect(ctrl2.getActiveWorkSession()?.code).toBe(secondTarget.code);

      // Focus again (starts at index 1) and move up to ordered[0] + Enter
      term2.sendInput('\x12');
      expect(ctrl2.isTaskSidebarFocused()).toBe(true);
      term2.sendInput('\x1b[A'); // Up arrow -> index 0
      term2.sendInput('\r');
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);
      const firstTarget = ordered[0]!.session;
      expect(ctrl2.getActiveWorkSession()?.code).toBe(firstTarget.code);

      // Switch specifically to s1 via sidebar to confirm its history loads
      if (ctrl2.getActiveWorkSession()?.code !== s1.code) {
        term2.sendInput('\x12');
        for (
          let step = 0;
          step < 4 && ctrl2.taskSidebar.getSelectedSession()?.session.code !== s1.code;
          step += 1
        ) {
          term2.sendInput('\x1b[B');
        }
        term2.sendInput('\r');
      }
      expect(ctrl2.getActiveWorkSession()?.code).toBe(s1.code);
      expect(stripAnsi(ctrl2.feed.render(90).join('\n'))).toContain(
        'Historical note inside First Session',
      );

      // Pause active session via 'p' in focused sidebar
      term2.sendInput('\x12');
      term2.sendInput('p');
      expect(app.workSessions.getWorkSession(s1.code).status).toBe('paused');

      // Return to pinned Main via 'u' in focused sidebar
      term2.sendInput('u');
      expect(ctrl2.getActiveWorkSession()).toBeUndefined();
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);

      // Narrow screen fallback: Ctrl+R opens FuzzyPickerModal instead of dead-ending
      term2.resize(MIN_SPLIT_WIDTH - 10, 28);
      term2.sendInput('\x12');
      expect(ctrl2.tui.hasOverlay()).toBe(true);
      term2.sendInput('\x1b'); // Esc closes modal
      expect(ctrl2.tui.hasOverlay()).toBe(false);

      // Restore wide screen and test non-blocking switching while Main is running
      term2.resize(130, 32);
      const busyTurn = ctrl2.handleSubmit('$orc HOLD_BUSY');
      await waitFor(() => turnStarted);

      // Ctrl+T still toggles sidebar smoothly while Main is running
      term2.sendInput('\x14');
      expect(ctrl2.isTaskSidebarVisible()).toBe(false);
      term2.sendInput('\x14');
      expect(ctrl2.isTaskSidebarVisible()).toBe(true);

      // Ctrl+R focuses sidebar while Main is running, and Down + Enter switches sessions non-blockingly!
      term2.sendInput('\x12');
      expect(ctrl2.isTaskSidebarFocused()).toBe(true);
      term2.sendInput('\x1b[B');
      term2.sendInput('\r');
      expect(ctrl2.getActiveWorkSession()).toBeDefined();
      expect(ctrl2.isTaskSidebarFocused()).toBe(false);
      // Ctrl+X returns cleanly to Main
      term2.sendInput('\x18');
      expect(ctrl2.getActiveWorkSession()).toBeUndefined();

      gate.resolve('done');
      await busyTurn;
      expect(app.workSessions.getWorkSession(s2.code).code).toBe(s2.code);
      ctrl2.stop();
    } finally {
      await app.close();
    }
  });

  it('adaptively hides lower-priority shortcuts in StatusLine across widths from 160 down to 24 columns without wrapping or overflow', () => {
    const status = new StatusLineComponent({
      sidebarEnabled: true,
      sidebarFocused: false,
      hasActiveWorkSession: true,
      openSessionCount: 2,
      totalSessionCount: 5,
      busy: false,
    });

    const widths = [160, 120, 96, 72, 52, 36, 24];
    const renderedByWidth = new Map<number, string>();

    for (const w of widths) {
      const lines = status.render(w, {
        splitActive: w >= MIN_SPLIT_WIDTH,
        narrowFolded: w < MIN_SPLIT_WIDTH,
      });
      expect(lines.length).toBe(1);
      expect(visibleWidth(lines[0]!)).toBeLessThanOrEqual(w);
      expect(lines[0]!).not.toMatch(/[\r\n\t]/u);
      renderedByWidth.set(w, stripAnsi(lines[0]!));
    }

    // Wide terminal displays full shortcut roster + session counter
    const wide = renderedByWidth.get(160)!;
    expect(wide).toContain('Ctrl+T hide sessions');
    expect(wide).toContain('Ctrl+R focus sessions');
    expect(wide).toContain('Ctrl+K style');
    expect(wide).toContain('Ctrl+B board');
    expect(wide).toContain('Ctrl+P plan');
    expect(wide).toMatch(/Shift\+Tab preset|S-Tab preset/);
    expect(wide).toContain('sessions 2/5');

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

  it('migrates legacy SQLite v4 DB to v12 and propagates active permissionMode across session creation, background dispatch, switching, roles, tasks & CLI', async () => {
    const projectDir = await makeTempDir('orc-s22-perm-');
    const dbPath = path.join(projectDir, 'orc.db');

    // 1. Seed a genuine pre-v5 (v4) SQLite database without permission_mode column on tasks
    seedLegacyV4Database(dbPath, projectDir);

    // Verify column is absent before re-opening
    const rawDb = new DatabaseSync(dbPath);
    const colsBefore = rawDb.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
    expect(colsBefore.some((c) => c.name === 'permission_mode')).toBe(false);
    rawDb.close();

    // Re-open via OrcApp -> triggers v5..v12 migration cleanly and preserves legacy task P-1 as WorkSession
    const bridge = new FakeBridge(async (req) => ({
      text: `## Summary\nRan with perm=${req.binding.permissionMode}\n## Artifacts\n- src/a.ts`,
    }));
    const app = createOrcApp({ dbPath, homeDir: projectDir, bridge });
    try {
      seedProvider(app);
      const migratedLegacy = app.workSessions.getWorkSession('P-1');
      expect(migratedLegacy.title).toBe('Legacy v4 task');
      expect(migratedLegacy.permissionMode).toBeUndefined();

      // 2. In TUI, switch to $permission auto -> create sessions via $session new, promote & $ship / plain default bg
      const term = new MemoryTerminal(130, 32);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      await ctrl.handleSubmit('$permission auto');
      expect(ctrl.getPermissionMode()).toBe('auto');
      expect(app.getUiPreferences().permissionMode).toBe('auto');

      // Manual $session new inherits 'auto'
      await ctrl.handleSubmit('$session new --preset ship Auto Session :: Execute with auto');
      const autoSession = ctrl.getActiveWorkSession()!;
      expect(autoSession.permissionMode).toBe('auto');

      // Promoting Main inherits persisted 'auto'
      const mainSes = app.chat.listMainSessions('personal')[0]!;
      const promotedSession = app.workSessions.promoteMainToWorkSession(mainSes.id, {
        title: 'Promoted Auto Session',
      });
      expect(promotedSession.permissionMode).toBe('auto');

      // $ship dispatches in background without hijacking focus and inherits 'auto'
      await ctrl.handleSubmit('$session exit');
      await ctrl.handleSubmit(
        '$ship 订单结算重构 :: 请帮我分步骤重构整个订单结算模块并补齐回归测试',
      );
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      const bgSession = app.workSessions
        .listWorkSessions('personal')
        .find((s) => s.title.includes('订单结算'));
      expect(bgSession).toBeDefined();
      expect(bgSession!.permissionMode).toBe('auto');
      await app.workSessionRunner.waitForSessions([bgSession!.code]);

      // 3. Switch to $permission ask, create Ask Session, then switch back to Auto Session via sidebar:
      //    per D-1, TUI keeps current 'ask' permission mode (does not silently escalate to 'auto').
      await ctrl.handleSubmit('$permission ask');
      expect(ctrl.getPermissionMode()).toBe('ask');
      await ctrl.handleSubmit('$session new --preset ship Ask Session :: Execute with ask');
      const askSession = ctrl.getActiveWorkSession()!;
      expect(askSession.permissionMode).toBe('ask');

      // Switch to autoSession via sidebar focus + arrow navigation + Enter
      ctrl.setSidebarFocused(true);
      const ordered = ctrl.taskSidebar.getOrderedSessions();
      const autoIdx = ordered.findIndex((r) => r.session.code === autoSession.code);
      expect(autoIdx).toBeGreaterThanOrEqual(0);
      while (ctrl.taskSidebar.getSelectedSession()?.session.code !== autoSession.code) {
        const curIdx = ctrl.taskSidebar
          .getOrderedSessions()
          .findIndex((r) => r.session.id === ctrl.taskSidebar.getSelectedSession()?.session.id);
        ctrl.taskSidebar.handleInput(curIdx < autoIdx ? '\x1b[B' : '\x1b[A');
      }
      ctrl.taskSidebar.handleInput('\r');
      expect(ctrl.getActiveWorkSession()?.code).toBe(autoSession.code);
      expect(ctrl.getPermissionMode()).toBe('ask');

      bridge.calls.length = 0;
      await ctrl.handleSubmit('check current mode');
      await app.workSessionRunner.waitForSessions([autoSession.code]);
      expect(bridge.calls[0]?.binding.permissionMode).toBe('ask');

      // 4. Stale binding.permissionMode on @fixer or task MUST NOT block $permission auto
      app.roles.setRoleBinding(
        'fixer',
        parseBindingSpec('native:openai@gpt-5', { permissionMode: 'ask' }),
      );
      app.roles.setRoleBinding(
        'explorer',
        parseBindingSpec('native:openai@gpt-5-mini', { permissionMode: 'auto' }),
      );

      // Assign tasks while currently in 'ask' mode
      app.sessionTasks.addExecutableTask(autoSession.code, {
        key: 'T1',
        title: 'Direct worker',
        objective: 'Implement change',
      });
      app.sessionTasks.addExecutableTask(autoSession.code, {
        key: 'T2',
        title: 'Fixer role worker',
        objective: 'Fix edge case',
        dependsOn: ['T1'],
      });
      app.sessionTasks.addExecutableTask(autoSession.code, {
        key: 'T3',
        title: 'Explorer readonly worker',
        objective: 'Inspect code',
        dependsOn: ['T2'],
      });
      await ctrl.handleSubmit('$assign T1 native:openai@gpt-4o');
      await ctrl.handleSubmit('$assign T2 role:fixer');
      await ctrl.handleSubmit('$assign T3 role:explorer');

      // T1 binding must NOT freeze permissionMode='ask'
      const t1AfterAssign = app.sessionTasks
        .listTasks(autoSession.code)
        .find((s) => s.key === 'T1')!;
      expect(t1AfterAssign.binding?.permissionMode).toBeUndefined();

      // Now switch to $permission auto and run DAG -> T1 and T2 inherit 'auto', T3 stays hard 'readonly'
      await ctrl.handleSubmit('$permission auto');
      expect(app.workSessions.getWorkSession(autoSession.code).permissionMode).toBe('auto');

      bridge.calls.length = 0;
      await ctrl.handleSubmit('$run');
      const perms = bridge.calls.map((c) => c.binding.permissionMode);
      expect(perms).toEqual(['auto', 'auto', 'readonly']);

      ctrl.stop();
    } finally {
      await app.close();
    }

    // 5. CLI without -p must preserve persisted 'auto' preference & session's inherited permissionMode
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

      // Create a fresh direct session via CLI without --permission -> inherits persisted 'auto'
      await cli.parseAsync([
        'node',
        'orc',
        'session',
        'new',
        'CLI Auto Session',
        '--preset',
        'ship',
        '--json',
      ]);
      const createdJson = JSON.parse(stdoutChunks.join('')) as {
        code: string;
        permissionMode: string;
      };
      expect(createdJson.permissionMode).toBe('auto');

      // Run that session via CLI without -p -> inherits session's 'auto' instead of defaulting to 'ask'
      stdoutChunks.length = 0;
      cliBridge.calls.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'run', createdJson.code, '--json']);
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
      const s1 = app.workSessions.createWorkSession({
        title: 'Session Alpha',
        goal: 'Verify Kitty press/repeat/release handling',
        preset: 'ship',
      });
      app.workSessions.createWorkSession({
        title: 'Session Beta',
        goal: 'Second session for arrow navigation repeat',
        preset: 'ship',
      });
      const plan = app.store.createSessionPlan({
        workSessionId: s1.id,
        markdown:
          '# Plan\n\n## 问题分析\nok\n\n## 实施步骤\n1. step\n\n## 风险与应对\nnone\n\n## 验收标准\npass',
        sections: { analysis: 'ok', steps: '1. step', risks: 'none', acceptance: 'pass' },
      });
      app.store.updateWorkSession(s1.id, { status: 'waiting', activePlanVersion: plan.version });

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

      // Arrow key repeat inside focused sidebar MUST still work (moves off pinned MAIN onto sessions)
      const beforeSelected = ctrl.taskSidebar.getSelectedSession()?.session.code;
      term.sendInput('\x1b[1;1:2B');
      expect(ctrl.taskSidebar.getSelectedSession()?.session.code).not.toBe(beforeSelected);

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

      // Ctrl+P opens Plan Viewer when session has a plan; repeat/release keep it open; close + release stays closed
      await ctrl.handleSubmit(`$session use ${s1.code}`);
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

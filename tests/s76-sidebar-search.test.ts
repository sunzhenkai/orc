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
  TaskSidebarComponent,
  type TaskSidebarAction,
} from '../src/cli/tui/components/task-sidebar.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];
const originalLocale = getActiveLocale();

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

function makeTempDir(prefix = 'orc-s76-'): string {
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

class FakeBridge implements AgentExecutionPort {
  async execute(_request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const result: HarnessRunResult = {
      text: 'ok',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18, turns: 1 },
    };
    return { result, warnings: [] };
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

function createTestApp(cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s76-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge: new FakeBridge(),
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

describe('S76 — Right Sessions Sidebar Search', () => {
  it('filters sessions by code, title (English & CJK), goal, style, and subtask title with strict width/height bounds', () => {
    const cwd = makeTempDir('orc-s76-unit-');
    const app = createTestApp(cwd);

    const s1 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Auth token refresh',
      goal: 'Fix OAuth2 refresh loop',
      cwd,
      style: 'sage',
    });
    const s2 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: '右侧会话栏支持搜索',
      goal: 'Add fuzzy filter to sidebar',
      cwd,
      style: 'orchestrator',
    });
    const s3 = app.workSessions.transitionWorkSession(
      app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Legacy billing migration',
        goal: 'Migrate invoices',
        cwd,
        style: 'sage',
      }).id,
      'done',
      { actor: 'user', reason: 'done' },
    ).session;

    app.sessionTasks.setTree('work_session', s3.id, [
      { key: 'B1', title: 'Audit webhook retry queue', status: 'done' },
    ]);
    const tree3 = app.sessionTasks.getTree('work_session', s3.id);

    const actions: TaskSidebarAction[] = [];
    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        main: { running: false, isActive: true },
        sessions: [
          { session: s1, completedTasks: 0, totalTasks: 0, isActive: false },
          { session: s2, completedTasks: 0, totalTasks: 0, isActive: false },
          {
            session: s3,
            completedTasks: 1,
            totalTasks: 1,
            taskTree: tree3.roots,
            isActive: false,
          },
        ],
        currentPermissionMode: 'ask',
        busy: false,
      },
      (action) => actions.push(action),
      () => {},
    );
    sidebar.focused = true;

    // Enter search with '/'
    sidebar.handleInput('/');
    expect(sidebar.isSearchActive()).toBe(true);
    expect(sidebar.getSearchQuery()).toBe('');

    // Typing 'r', 'j', 'p', 'a', 'd', 'u' appends to query rather than firing sidebar hotkeys
    for (const ch of 'auth') {
      sidebar.handleInput(ch);
    }
    expect(sidebar.getSearchQuery()).toBe('auth');
    expect(sidebar.getFilteredSessions().map((r) => r.session.code)).toEqual([s1.code]);
    expect(sidebar.getSelectedSession()?.session.code).toBe(s1.code);
    expect(actions.filter((a) => a.type !== 'search_state_changed')).toEqual([]);

    // Ctrl+U clears query while remaining in search typing mode
    sidebar.handleInput('\x15');
    expect(sidebar.isSearchActive()).toBe(true);
    expect(sidebar.getSearchQuery()).toBe('');
    expect(sidebar.getFilteredSessions()).toHaveLength(3);

    // Chinese query matches CJK session title
    sidebar.handleInput('搜索');
    expect(sidebar.getFilteredSessions().map((r) => r.session.code)).toEqual([s2.code]);

    // Compact code match ('s1' -> 'S-1')
    sidebar.handleInput('\x15');
    sidebar.handleInput(s1.code.replace('-', '').toLowerCase());
    expect(sidebar.getFilteredSessions()[0]?.session.code).toBe(s1.code);

    // Subtask title match auto-expands a normally-collapsed done session while searching
    expect(sidebar.isSessionCollapsed(s3.id)).toBe(true);
    sidebar.handleInput('\x15');
    sidebar.handleInput('webhook');
    expect(sidebar.getFilteredSessions().map((r) => r.session.code)).toEqual([s3.code]);
    expect(sidebar.isSessionCollapsed(s3.id)).toBe(false);
    const expandedPlain = sidebar.render(42, 18).map(stripAnsi).join('\n');
    expect(expandedPlain).toContain('B1 Audit webhook retry');

    // Long query renders strictly within narrow 28-col width & exact height in both en-US and zh-CN
    sidebar.handleInput(' extra very long query 带有中文字符');
    for (const locale of ['en-US', 'zh-CN'] as const) {
      setActiveLocale(locale);
      for (const width of [28, 42]) {
        const rendered = sidebar.render(width, 16);
        expect(rendered.length).toBe(16);
        for (const line of rendered) {
          expect(line).not.toMatch(/[\r\n\t]/u);
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }
      const noMatchPlain = sidebar.render(38, 16).map(stripAnsi).join('\n');
      expect(noMatchPlain).toContain(locale === 'en-US' ? 'No matching sessions' : '无匹配工作会话');
    }

    // Enter with 0 matches is a safe no-op (does not open MAIN or clear search)
    const actionsBeforeNoMatchEnter = actions.length;
    sidebar.handleInput('\r');
    expect(actions.slice(actionsBeforeNoMatchEnter)).toEqual([]);
    expect(sidebar.isSearchActive()).toBe(true);

    // Ctrl+W deletes last word, Backspace deletes last char
    sidebar.handleInput('\x15');
    sidebar.handleInput('auth token');
    sidebar.handleInput('\x17'); // Ctrl+W -> removes 'token'
    expect(sidebar.getSearchQuery()).toBe('auth');
    sidebar.handleInput('\x7f'); // Backspace -> 'aut'
    expect(sidebar.getSearchQuery()).toBe('aut');
    expect(sidebar.getFilteredSessions().map((r) => r.session.code)).toEqual([s1.code]);

    // Esc clears search and exits search mode, restoring collapsed default on done session
    sidebar.handleInput('\x1b');
    expect(sidebar.isSearchActive()).toBe(false);
    expect(sidebar.getSearchQuery()).toBe('');
    expect(sidebar.getFilteredSessions()).toHaveLength(3);
    expect(sidebar.isSessionCollapsed(s3.id)).toBe(true);
  });

  it('supports Tab to lock filter for sidebar hotkeys, arrow+Enter to jump directly, and f / Ctrl+F triggers', () => {
    const cwd = makeTempDir('orc-s76-keys-');
    const app = createTestApp(cwd);

    const s1 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Deploy worker alpha',
      goal: 'alpha',
      cwd,
    });
    const s2 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Deploy worker beta',
      goal: 'beta',
      cwd,
    });
    const s3 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Unrelated docs',
      goal: 'docs',
      cwd,
    });

    const actions: TaskSidebarAction[] = [];
    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        main: { running: false, isActive: true },
        sessions: [
          { session: s1, completedTasks: 0, totalTasks: 0, isActive: false },
          { session: s2, completedTasks: 0, totalTasks: 0, isActive: false },
          { session: s3, completedTasks: 0, totalTasks: 0, isActive: false },
        ],
        currentPermissionMode: 'ask',
        busy: false,
      },
      (action) => actions.push(action),
      () => {},
    );
    sidebar.focused = true;

    // Trigger with 'f', type 'worker', Down to second match, Enter opens it & clears search
    sidebar.handleInput('f');
    expect(sidebar.isSearchActive()).toBe(true);
    sidebar.handleInput('worker');
    expect(sidebar.getFilteredSessions().map((r) => r.session.code)).toEqual([s1.code, s2.code]);
    expect(sidebar.getSelectedSession()?.session.code).toBe(s1.code);

    sidebar.handleInput('\x1b[B'); // Down arrow
    expect(sidebar.getSelectedSession()?.session.code).toBe(s2.code);
    sidebar.handleInput('\r'); // Enter
    expect(actions.some((a) => a.type === 'select_session' && a.sessionCode === s2.code)).toBe(true);
    expect(sidebar.isSearchActive()).toBe(false);
    expect(sidebar.getSearchQuery()).toBe('');

    // Trigger with Ctrl+F, type 'worker', press Tab to lock filter and run sidebar hotkey 'a' (archive)
    sidebar.handleInput('\x06'); // Ctrl+F
    expect(sidebar.isSearchActive()).toBe(true);
    sidebar.handleInput('worker');
    sidebar.handleInput('\t'); // Tab -> lock filter, leave typing mode
    expect(sidebar.isSearchActive()).toBe(false);
    expect(sidebar.getSearchQuery()).toBe('worker');
    expect(sidebar.getFilteredSessions()).toHaveLength(2);

    sidebar.handleInput('j'); // Navigate down in locked filter mode
    expect(sidebar.getSelectedSession()?.session.code).toBe(s2.code);
    sidebar.handleInput('a'); // Archive selected filtered session
    expect(actions.some((a) => a.type === 'archive_session' && a.sessionCode === s2.code)).toBe(true);

    // First Esc clears locked filter; second Esc unfocuses sidebar
    sidebar.handleInput('\x1b');
    expect(sidebar.getSearchQuery()).toBe('');
    expect(actions.some((a) => a.type === 'unfocus')).toBe(false);
    sidebar.handleInput('\x1b');
    expect(actions.some((a) => a.type === 'unfocus')).toBe(true);
  });

  it('integrates end-to-end with OrcTuiController (Ctrl+R -> / -> Esc/Enter, click search row, $sidebar search & clear)', async () => {
    const cwd = makeTempDir('orc-s76-e2e-');
    const app = createTestApp(cwd);

    const s1 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Frontend layout polish',
      goal: 'CSS improvements',
      cwd,
    });
    const s2 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Database index tuning',
      goal: 'SQLite query speed',
      cwd,
    });

    const term = new MemoryTerminal(136, 30);
    const ctrl = new OrcTuiController(app, { cwd, terminal: term, autoSummaryOnFinish: false });
    openControllers.push(ctrl);
    ctrl.tui.start();
    flushRender(ctrl);

    // 1. Ctrl+R focuses sidebar, '/' enters search mode, type 'sqlite'
    term.sendInput('\x12'); // Ctrl+R
    expect(ctrl.taskSidebar.focused).toBe(true);
    term.sendInput('/');
    expect(ctrl.taskSidebar.isSearchActive()).toBe(true);
    term.sendInput('sqlite');
    flushRender(ctrl);
    expect(ctrl.taskSidebar.getFilteredSessions().map((r) => r.session.code)).toEqual([s2.code]);

    // Status line reflects search mode
    const statusPlain = stripAnsi(ctrl.statusLine.render(136).join('\n'));
    expect(statusPlain).toContain('Tab');
    expect(statusPlain).toContain('Esc');

    // First Esc clears search while staying focused in sidebar; second Esc returns to composer
    term.sendInput('\x1b');
    expect(ctrl.taskSidebar.isSearchActive()).toBe(false);
    expect(ctrl.taskSidebar.getSearchQuery()).toBe('');
    expect(ctrl.taskSidebar.focused).toBe(true);
    term.sendInput('\x1b');
    expect(ctrl.taskSidebar.focused).toBe(false);

    // 2. $sidebar search <query> focuses sidebar & filters immediately; Enter switches to matched session
    await ctrl.handleSubmit('$sidebar search database');
    expect(ctrl.taskSidebar.focused).toBe(true);
    expect(ctrl.taskSidebar.isSearchActive()).toBe(true);
    expect(ctrl.taskSidebar.getSearchQuery()).toBe('database');
    expect(ctrl.taskSidebar.getFilteredSessions().map((r) => r.session.code)).toEqual([s2.code]);

    term.sendInput('\r');
    expect(ctrl.getActiveWorkSession()?.code).toBe(s2.code);
    expect(ctrl.taskSidebar.focused).toBe(false);
    expect(ctrl.taskSidebar.getSearchQuery()).toBe('');

    // 3. Locked filter persists when unfocusing, clicking the search bar re-focuses & enters edit mode, $sidebar clear resets it
    await ctrl.handleSubmit('$sidebar search frontend');
    term.sendInput('\t'); // Lock filter
    term.sendInput('\x12'); // Ctrl+R unfocuses sidebar while filter stays visible
    expect(ctrl.taskSidebar.focused).toBe(false);
    expect(ctrl.taskSidebar.getSearchQuery()).toBe('frontend');
    expect(ctrl.taskSidebar.isSearchActive()).toBe(false);
    flushRender(ctrl);

    const geom = computeSplitWidths(136, true);
    const frame = ctrl.tui.render(136).map(stripAnsi);
    const searchRowIdx = frame.findIndex((line) => line.slice(geom.mainWidth).includes('/ frontend'));
    expect(searchRowIdx).toBeGreaterThan(2);
    sendSgrLeftClick(term, geom.mainWidth + geom.gapWidth + 4, searchRowIdx + 1);
    expect(ctrl.taskSidebar.focused).toBe(true);
    expect(ctrl.taskSidebar.isSearchActive()).toBe(true);

    // $sidebar clear clears filter cleanly
    term.sendInput('\x12'); // Unfocus
    await ctrl.handleSubmit('$sidebar clear');
    expect(ctrl.taskSidebar.getSearchQuery()).toBe('');
    expect(ctrl.taskSidebar.getFilteredSessions().map((r) => r.session.code)).toContain(s1.code);
    expect(ctrl.taskSidebar.getFilteredSessions().map((r) => r.session.code)).toContain(s2.code);

    // 4. Narrow screen fallback: $sidebar search <query> opens FuzzyPickerModal with query prefilled
    term.resize(84, 28);
    await ctrl.handleSubmit('$sidebar search frontend');
    expect(ctrl.tui.hasOverlay()).toBe(true);
    flushRender(ctrl);
    const renderedOutput = stripAnsi(term.writes.join(''));
    expect(renderedOutput).toContain('frontend');
    term.sendInput('\r');
    expect(ctrl.tui.hasOverlay()).toBe(false);
    expect(ctrl.getActiveWorkSession()?.code).toBe(s1.code);
  });
});

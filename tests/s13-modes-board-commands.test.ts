import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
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

  constructor(columns = 124, rows = 36) {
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

describe('Slice 4: $main style switcher, command/picker convergence, live SessionTasks strip & 3-tab Mission Board', () => {
  it('removes Ctrl+K global shortcut while style switcher only lists Sage / Orchestrator, validates $main style, and remembers defaultSessionStyle across restarts', async () => {
    const dir = await makeTempDir('orc-mode-switch-');
    const dbPath = path.join(dir, 'orc.db');

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      // Seed main session & work session that must NOT flood style switcher
      app1.chat.createMainSession({ domainSlug: 'default', title: 'commit & push' });
      const seededWs = app1.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Seeded Session',
        goal: 'Testing',
      });

      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app1, { cwd: dir, terminal: term });
      // First launch defaults to Sage session style on single-active Main
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      expect(app1.getUiPreferences().defaultSessionStyle).toBe('sage');

      let capturedModal: FuzzyPickerModal<unknown> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<unknown>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      // Ctrl+K global shortcut is removed and must not open the style switcher overlay
      term.sendInput('\x0b'); // Ctrl+K
      expect(capturedModal).toBeUndefined();
      expect(ctrl.tui.hasOverlay()).toBe(false);

      (ctrl as unknown as { openStyleSwitcher(): void }).openStyleSwitcher();
      expect(capturedModal).toBeDefined();
      const switcherText = stripAnsi(capturedModal!.render(96).join('\n'));
      expect(switcherText).toContain('Switch Default Session Style');
      expect(switcherText).toContain('Sage');
      expect(switcherText).toContain('Orchestrator');
      expect(switcherText).not.toContain('Board');
      // Must NOT mix in domains, chat sessions, work sessions, or tasks
      expect(switcherText).not.toContain('DOMAIN');
      expect(switcherText).not.toContain('commit & push');
      expect(switcherText).not.toContain('ses_');
      expect(switcherText).not.toContain('Seeded Session');

      ctrl.tui.hideOverlay();

      // Invalid $main style board does not change style and prints usage guidance
      await ctrl.handleSubmit('$main style board');
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      const warnFeed = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(warnFeed).toContain('$main style <sage|orchestrator>');

      // $main style orchestrator switches defaultSessionStyle and persists
      await ctrl.handleSubmit('$main style orchestrator');
      expect(ctrl.getDefaultSessionStyle()).toBe('orchestrator');
      expect(app1.getEffectiveUiPreferences().defaultSessionStyle).toBe('orchestrator');

      // Opening an explicit WorkSession focuses it while preserving global defaultSessionStyle
      const termWsResume = new MemoryTerminal(124, 36);
      const ctrlWsResume = new OrcTuiController(app1, {
        cwd: dir,
        workSessionRef: seededWs.code,
        terminal: termWsResume,
      });
      expect(ctrlWsResume.getActiveWorkSession()?.code).toBe(seededWs.code);
      expect(ctrlWsResume.getDefaultSessionStyle()).toBe('orchestrator');
      ctrlWsResume.stop();

      ctrl.stop();
    } finally {
      await app1.close();
    }

    // Restarting orc remembers last defaultSessionStyle ('orchestrator')
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const term2 = new MemoryTerminal(124, 36);
      const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
      expect(ctrl2.getDefaultSessionStyle()).toBe('orchestrator');
      ctrl2.stop();
    } finally {
      await app2.close();
    }
  });

  it('converges slash commands & keeps $model pure without cross-layer $provider or $agent entries', async () => {
    const dir = await makeTempDir('orc-cmd-conv-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        models: ['gpt-4o', 'gpt-4o-mini'],
        apiKey: 'unit-key',
      });
      app.agents.setDefaultHarnessKind('native');

      // Verify mode-aware autocomplete: Main mode omits redundant & WorkSession-only commands
      const acMain = new OrcAutocompleteProvider({
        cwd: dir,
        activeMode: 'main',
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['default'],
        sessionCodes: [],
        taskKeys: [],
        providerIds: ['openai'],
      });
      const mainSuggestions = await acMain.getSuggestions(['$'], 0, 1, {
        signal: new AbortController().signal,
      });
      const mainNames = (mainSuggestions?.items ?? []).map((i) => i.value);
      expect(mainNames).toContain('setting');
      expect(mainNames).not.toContain('main');
      expect(mainNames).toContain('orc');
      expect(mainNames).not.toContain('bg');
      expect(mainNames).toContain('board');
      expect(mainNames).toContain('session');
      expect(mainNames).toContain('task');
      expect(mainNames).toContain('agent');
      expect(mainNames).toContain('model');
      // Converged / removed clutter
      expect(mainNames).not.toContain('switch');
      expect(mainNames).not.toContain('use');
      expect(mainNames).not.toContain('sessions');
      expect(mainNames).not.toContain('engine');
      expect(mainNames).not.toContain('agents');
      expect(mainNames).not.toContain('discover');
      expect(mainNames).not.toContain('probe');
      // WorkSession-only commands hidden in Main mode
      expect(mainNames).not.toContain('plan');
      expect(mainNames).not.toContain('split');
      expect(mainNames).not.toContain('assign');
      expect(mainNames).not.toContain('run');

      // WorkSession mode surfaces plan/DAG commands
      acMain.update({
        cwd: dir,
        activeMode: 'work_session',
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['default'],
        sessionCodes: ['S-1'],
        taskKeys: ['T1'],
        providerIds: ['openai'],
      });
      const wsSuggestions = await acMain.getSuggestions(['$'], 0, 1, {
        signal: new AbortController().signal,
      });
      const wsNames = (wsSuggestions?.items ?? []).map((i) => i.value);
      expect(wsNames).toContain('plan');
      expect(wsNames).toContain('split');
      expect(wsNames).toContain('assign');
      expect(wsNames).toContain('run');

      // $board argument autocomplete offers sessions / tasks / archive
      const boardArgSugg = await acMain.getSuggestions(['$board '], 0, 7, {
        signal: new AbortController().signal,
      });
      const boardArgValues = (boardArgSugg?.items ?? []).map((i) => i.value);
      expect(boardArgValues).toEqual(['sessions', 'tasks', 'archive']);

      // $main argument autocomplete offers style sage / orchestrator and think options
      const mainArgSugg = await acMain.getSuggestions(['$main '], 0, 6, {
        signal: new AbortController().signal,
      });
      const mainArgValues = (mainArgSugg?.items ?? []).map((i) => i.value);
      expect(mainArgValues).toContain('style sage');
      expect(mainArgValues).toContain('style orchestrator');
      expect(mainArgValues).toContain('think low');

      // Verify $model picker is pure (no cross-layer $provider or $agent jump items)
      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedModal: FuzzyPickerModal<string> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<string>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      await ctrl.handleSubmit('$model');
      expect(capturedModal).toBeDefined();
      const modelText = stripAnsi(capturedModal!.render(96).join('\n'));
      expect(modelText).toContain('gpt-4o');
      expect(modelText).toContain('gpt-4o-mini');
      expect(modelText).not.toContain('Manage / switch provider');
      expect(modelText).not.toContain('Switch agent');
      ctrl.tui.hideOverlay();

      // Legacy compatibility aliases & session listing still execute cleanly
      await ctrl.handleSubmit('$agents');
      await ctrl.handleSubmit('$session list');
      const feedText = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(feedText).toContain('Configured Harnesses & Agents');
      expect(feedText).toContain("WorkSessions in 'default'");

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('renders live multi-level SessionTasks in MissionStrip when Main agent calls session-tasks & orc-control plugins, and drives interactive 3-tab Board (Sessions/Tasks & Workers/Archive)', async () => {
    const dir = await makeTempDir('orc-board-live-');
    const bridge = new FakeBridge(async (req) => {
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ac = new AbortController();
      const ctx = { runId: 'r_live', sessionId: req.sessionId, signal: ac.signal };

      await tools.get('task_set_tree')!.execute(
        {
          tasks: [
            {
              id: 'p1',
              title: 'Audit commands',
              status: 'done',
              children: [
                { id: 'p1.1', title: 'Inspect $main', status: 'done' },
                { id: 'p1.2', title: 'Inspect $model', status: 'in_progress' },
              ],
            },
            { id: 'p2', title: 'Verify Board UI', status: 'pending' },
          ],
        },
        ctx,
      );
      await tools.get('orc_exec_command')!.execute({ command: '$think high' }, ctx);
      return { text: 'Done auditing.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Build Mission Board',
        goal: 'Provide Sessions, Tasks & Archive tabs',
      });
      app.sessionTasks.setTree('work_session', ws.id, [
        {
          id: 't1',
          title: 'Board tabs',
          status: 'in_progress',
          children: [
            { id: 't1.1', title: 'Sessions tab', status: 'done' },
            {
              id: 't1.2',
              key: 'T1',
              title: 'Implement Board component',
              objective: 'Render 3 tabs cleanly',
              status: 'in_progress',
              binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
            },
          ],
        },
      ]);
      app.checkpoints.saveCheckpoint(ws.code, {
        stage: 'active',
        nextAction: 'Verify keyboard navigation on Tasks tab',
        contextSummary: 'Board component ready for verification.',
      });

      const archivedWs = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Archived Legacy Work',
        goal: 'Verify Archive tab',
      });
      app.workSessions.completeWorkSession(archivedWs.id);
      app.workSessions.archiveWorkSession(archivedWs.id);

      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) {
          capturedBoard = comp;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();

      // 1. Main agent ($orc) executes task_set_tree + orc_exec_command('$think high') -> live UI updates immediately
      await ctrl.handleSubmit('$orc Audit commands and set thinking high');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');
      const liveRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(liveRender).toContain('Todos');
      expect(liveRender).toContain('Audit commands');
      expect(liveRender).toContain('Inspect $model');

      // 2. Ctrl+B no longer opens Board; open via $board -> inspect all 3 tabs across narrow (84) & wide (124) widths
      term.sendInput('\x02');
      expect(capturedBoard).toBeUndefined();
      await ctrl.handleSubmit('$board');
      expect(capturedBoard).toBeDefined();
      expect(capturedBoard!.getActiveTab()).toBe('sessions');

      for (const width of [84, 124]) {
        const lines = capturedBoard!.render(width);
        for (const l of lines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }
      const sessionsTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(sessionsTabText).toContain('Mission Board');
      expect(sessionsTabText).toContain(ws.code);
      expect(sessionsTabText).toContain('Build Mission Board');

      // Switch to Tab 2 (Tasks & Workers) -> verify multi-level tree, folding with Enter, scope switching, and worker attach
      capturedBoard!.handleInput('2');
      expect(capturedBoard!.getActiveTab()).toBe('tasks');
      let tasksTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(tasksTabText).toContain('Audit commands');
      expect(tasksTabText).toContain('Inspect $main');
      expect(tasksTabText).toContain(`${ws.code}:T1`);
      expect(tasksTabText).toContain('native:openai@gpt-4o');

      // Fold root 'Audit commands'
      capturedBoard!.handleInput('\r');
      tasksTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(tasksTabText).toContain('[+2]');
      expect(tasksTabText).not.toContain('Inspect $main');

      // Switch scope with ']' to inspect WorkSession S-1's task tree
      capturedBoard!.handleInput(']');
      tasksTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(tasksTabText).toContain('Board tabs');
      expect(tasksTabText).toContain('Implement Board component');

      // Navigate to T1 leaf row and press Enter -> closes Board & attaches to T1 worker!
      capturedBoard!.handleInput('\x1b[B'); // Sessions tab
      capturedBoard!.handleInput('\x1b[B'); // [T1] Implement Board component
      capturedBoard!.handleInput('\r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      const attachedRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(attachedRender).toContain(`${ws.code}/T1 [attach]`);

      // Switch to Tab 3 (Archive) -> verify archived WorkSession is visible
      await ctrl.handleSubmit('$board archive');
      expect(capturedBoard).toBeDefined();
      expect(capturedBoard!.getActiveTab()).toBe('archive');
      const archiveTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(archiveTabText).toContain(archivedWs.code);
      expect(archiveTabText).toContain('Archived Legacy Work');
      ctrl.tui.hideOverlay();

      // Also test Board Sessions tab 'Enter' (select/inspect) and 'r' (resume & run) flow
      await ctrl.handleSubmit('$board sessions');
      expect(capturedBoard).toBeDefined();
      capturedBoard!.handleInput('\r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      expect(ctrl.getActiveWorkSession()?.code).toBe(ws.code);
      const enteredRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(enteredRender).toContain(ws.code);
      expect(enteredRender).not.toContain(`Entered session ${ws.code}`);

      await ctrl.handleSubmit('$board sessions');
      expect(capturedBoard).toBeDefined();
      capturedBoard!.handleInput('r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(ctrl.getActiveWorkSession()?.code).toBe(ws.code);
      const resumedRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(resumedRender).toContain(`Resumed ${ws.code}`);
      await app.workSessionRunner.waitForSessions([ws.id]);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('dispatches @orchestrator <prompt> as a single orchestrator WorkSession without mutating global defaultSessionStyle, and warns on bare @orchestrator', async () => {
    const dir = await makeTempDir('orc-at-orchestrator-');
    const bridge = new FakeBridge(async () => ({ text: 'orchestrator turn done' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      expect(app.getUiPreferences().defaultSessionStyle).toBe('sage');

      // Bare @orchestrator emits a Usage warning and leaves defaultSessionStyle untouched
      await ctrl.handleSubmit('@orchestrator');
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      expect(app.getUiPreferences().defaultSessionStyle).toBe('sage');
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(0);
      const bareRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(bareRender).toContain('Usage: @orchestrator <prompt>');

      // @orchestrator <prompt> dispatches one orchestrator WorkSession without mutating defaultSessionStyle
      await ctrl.handleSubmit('@orchestrator Split auth migration into DAG tasks');
      const sessions = app.workSessions.listWorkSessions('default');
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.policy.style).toBe('orchestrator');
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      expect(app.getUiPreferences().defaultSessionStyle).toBe('sage');

      await app.workSessionRunner.waitForSessions([sessions[0]!.id]);
      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});

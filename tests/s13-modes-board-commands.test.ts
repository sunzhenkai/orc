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

describe('Slice 4: /switch mode switcher, command/picker convergence, live Todo strip & 3-tab Mission Board', () => {
  it('/switch (Ctrl+K) only lists Chat / Orchestrator / Sage modes (without Board), guides $switch board to Ctrl+B/$board, and remembers mode across restarts', async () => {
    const dir = await makeTempDir('orc-mode-switch-');
    const dbPath = path.join(dir, 'orc.db');

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      // Seed multiple domains, chat sessions & tasks that USED to flood Quick Switcher
      const chatSession = app1.chat.createChatSession({ domainSlug: 'personal', title: 'commit & push' });
      app1.planner.createTask({ domainSlug: 'personal', title: 'Seeded Task', problem: 'Testing' });

      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app1, { cwd: dir, terminal: term });
      // First launch defaults to Orchestrator mode
      expect(ctrl.getConversationMode()).toBe('orchestrator');
      expect(app1.getUiPreferences().workMode).toBe('orchestrator');

      let capturedModal: FuzzyPickerModal<unknown> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<unknown>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      await ctrl.handleSubmit('$switch');
      expect(capturedModal).toBeDefined();
      const switcherText = stripAnsi(capturedModal!.render(96).join('\n'));
      expect(switcherText).toContain('Switch Mode');
      expect(switcherText).toContain('Chat');
      expect(switcherText).toContain('Orchestrator');
      expect(switcherText).toContain('Sage');
      expect(switcherText).not.toContain('Board');
      // Must NOT mix in domains, chat sessions, tasks, or subtasks
      expect(switcherText).not.toContain('DOMAIN');
      expect(switcherText).not.toContain('commit & push');
      expect(switcherText).not.toContain('ses_');
      expect(switcherText).not.toContain('Seeded Task');

      ctrl.tui.hideOverlay();

      // $switch board does not switch mode and clearly directs user to Ctrl+B / $board
      await ctrl.handleSubmit('$switch board');
      expect(ctrl.getConversationMode()).toBe('orchestrator');
      const boardWarnFeed = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(boardWarnFeed).toContain('Ctrl+B');
      expect(boardWarnFeed).toContain('$board');

      // $switch sage switches to Sage mode and persists
      await ctrl.handleSubmit('$switch sage');
      expect(ctrl.getConversationMode()).toBe('sage');
      expect(app1.getUiPreferences().workMode).toBe('sage');

      // Resuming an explicit chat session enters Chat mode even while default workMode is Sage
      const termChatResume = new MemoryTerminal(124, 36);
      const ctrlChatResume = new OrcTuiController(app1, {
        cwd: dir,
        sessionId: chatSession.id,
        terminal: termChatResume,
      });
      expect(ctrlChatResume.getConversationMode()).toBe('chat');
      ctrlChatResume.stop();

      await ctrl.handleSubmit('$switch chat');
      expect(ctrl.getConversationMode()).toBe('chat');
      expect(app1.getUiPreferences().workMode).toBe('chat');
      ctrl.stop();
    } finally {
      await app1.close();
    }

    // Restarting orc remembers last mode ('chat')
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const term2 = new MemoryTerminal(124, 36);
      const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
      expect(ctrl2.getConversationMode()).toBe('chat');
      ctrl2.stop();
    } finally {
      await app2.close();
    }
  });

  it('converges slash commands & keeps /model pure without cross-layer /provider or /agent entries', async () => {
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

      // Verify mode-aware autocomplete: Chat mode omits redundant & DAG-only commands
      const acChat = new OrcAutocompleteProvider({
        cwd: dir,
        activeMode: 'chat',
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['personal'],
        taskCodes: [],
        subtaskKeys: [],
        providerIds: ['openai'],
      });
      const chatSuggestions = await acChat.getSuggestions(['$'], 0, 1, {
        signal: new AbortController().signal,
      });
      const chatNames = (chatSuggestions?.items ?? []).map((i) => i.value);
      expect(chatNames).toContain('switch');
      expect(chatNames).toContain('board');
      expect(chatNames).toContain('session');
      expect(chatNames).toContain('agent');
      expect(chatNames).toContain('model');
      // Converged / removed clutter
      expect(chatNames).not.toContain('use');
      expect(chatNames).not.toContain('sessions');
      expect(chatNames).not.toContain('engine');
      expect(chatNames).not.toContain('agents');
      expect(chatNames).not.toContain('discover');
      expect(chatNames).not.toContain('probe');
      // DAG-only commands hidden in Chat mode
      expect(chatNames).not.toContain('split');
      expect(chatNames).not.toContain('subtasks');
      expect(chatNames).not.toContain('assign');

      // Orchestrator mode surfaces task/DAG commands
      acChat.update({
        cwd: dir,
        activeMode: 'orchestrator',
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['personal'],
        taskCodes: ['P-1'],
        subtaskKeys: ['S1'],
        providerIds: ['openai'],
      });
      const orchSuggestions = await acChat.getSuggestions(['$'], 0, 1, {
        signal: new AbortController().signal,
      });
      const orchNames = (orchSuggestions?.items ?? []).map((i) => i.value);
      expect(orchNames).toContain('split');
      expect(orchNames).toContain('assign');
      expect(orchNames).toContain('run');

      // $switch argument autocomplete offers chat / orchestrator / sage (no board)
      const switchArgSugg = await acChat.getSuggestions(['$switch '], 0, 8, {
        signal: new AbortController().signal,
      });
      const switchArgValues = (switchArgSugg?.items ?? []).map((i) => i.value);
      expect(switchArgValues).toEqual(['chat', 'orchestrator', 'sage']);
      expect(switchArgValues).not.toContain('board');

      // Sage mode also surfaces task/DAG commands
      acChat.update({
        cwd: dir,
        activeMode: 'sage',
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['personal'],
        taskCodes: ['P-1'],
        subtaskKeys: ['S1'],
        providerIds: ['openai'],
      });
      const sageSuggestions = await acChat.getSuggestions(['$'], 0, 1, {
        signal: new AbortController().signal,
      });
      const sageNames = (sageSuggestions?.items ?? []).map((i) => i.value);
      expect(sageNames).toContain('plan');
      expect(sageNames).toContain('split');
      expect(sageNames).toContain('run');

      // Verify /model picker is pure (no cross-layer /provider or /agent jump items)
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

      // Legacy compatibility aliases still execute cleanly
      await ctrl.handleSubmit('$agents');
      await ctrl.handleSubmit('$session list');
      const feedText = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(feedText).toContain('Configured Harnesses & Agents');
      expect(feedText).toContain('Sessions (personal');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('renders live multi-level Todos in MissionStrip when Chat agent calls todos & orc-control plugins, and drives interactive 3-tab Board (Tasks/Todos/Workers)', async () => {
    const dir = await makeTempDir('orc-board-live-');
    const bridge = new FakeBridge(async (req) => {
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ac = new AbortController();
      const ctx = { runId: 'r_live', sessionId: req.sessionId, signal: ac.signal };

      await tools.get('todo_set_tree')!.execute(
        {
          nodes: [
            {
              id: 'p1',
              title: 'Audit commands',
              status: 'completed',
              children: [
                { id: 'p1.1', title: 'Inspect /switch', status: 'completed' },
                { id: 'p1.2', title: 'Inspect /model', status: 'in_progress' },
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

      const task = app.planner.createTask({
        domainSlug: 'personal',
        title: 'Build Mission Board',
        problem: 'Provide Tasks, Todos & Workers tabs',
      });
      app.orchestrator.addSubtask(task.code, {
        key: 'S1',
        title: 'Implement Board component',
        objective: 'Render 3 tabs cleanly',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
      });
      app.checkpoints.saveCheckpoint(task.code, {
        stage: 'executing',
        nextAction: 'Verify keyboard navigation on Workers tab',
        contextSummary: 'Board component ready for verification.',
      });
      app.todos.setTree('task', task.id, [
        {
          id: 't1',
          title: 'Board tabs',
          status: 'in_progress',
          children: [
            { id: 't1.1', title: 'Tasks tab', status: 'completed' },
            { id: 't1.2', title: 'Workers tab', status: 'in_progress', ownerSubtaskKey: 'S1' },
          ],
        },
      ]);

      app.updateUiPreferences({ workMode: 'chat' });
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

      // 1. Chat agent executes todo_set_tree + orc_exec_command('/think high') -> live UI updates immediately
      await ctrl.handleSubmit('Audit commands and set thinking high');
      expect(app.getUiPreferences().reasoningEffort).toBe('high');
      const liveRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(liveRender).toContain('Todos');
      expect(liveRender).toContain('Audit commands');
      expect(liveRender).toContain('Inspect /model');

      // 2. Open Board via Ctrl+B (\x02) -> inspect all 3 tabs across narrow (84) & wide (124) widths
      term.sendInput('\x02');
      expect(capturedBoard).toBeDefined();
      expect(capturedBoard!.getActiveTab()).toBe('tasks');

      for (const width of [84, 124]) {
        const lines = capturedBoard!.render(width);
        for (const l of lines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }
      const tasksTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(tasksTabText).toContain('Mission Board');
      expect(tasksTabText).toContain(task.code);
      expect(tasksTabText).toContain('Build Mission Board');
      expect(tasksTabText).toContain('Verify keyboard navigation');

      // Switch to Tab 2 (Todos) -> verify multi-level tree & folding with Enter
      capturedBoard!.handleInput('2');
      expect(capturedBoard!.getActiveTab()).toBe('todos');
      let todosTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(todosTabText).toContain('Audit commands');
      expect(todosTabText).toContain('Inspect /switch');
      // Fold root 'Audit commands'
      capturedBoard!.handleInput('\r');
      todosTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(todosTabText).toContain('[+2]');
      expect(todosTabText).not.toContain('Inspect /switch');
      // Switch Todo scope with ']' to inspect Task P-1's todo tree
      capturedBoard!.handleInput(']');
      todosTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(todosTabText).toContain('Board tabs');
      expect(todosTabText).toContain('Workers tab');

      // Switch to Tab 3 (Workers) -> verify Task/Subtask ↔ Agent+Model binding & press 'a' to attach
      capturedBoard!.handleInput('3');
      expect(capturedBoard!.getActiveTab()).toBe('workers');
      const workersTabText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(workersTabText).toContain(`${task.code}/S1`);
      expect(workersTabText).toContain('native:openai@gpt-4o');
      expect(workersTabText).toContain('Implement Board component');

      // Press 'a' on Worker S1 -> closes Board & attaches to S1!
      capturedBoard!.handleInput('a');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      const attachedRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(attachedRender).toContain(`${task.code}/S1 [attach]`);

      // Also test Board Tasks tab 'Enter' (use/inspect) and 'r' (resume & run) flow
      // Entering/resuming a Task preserves the user's global workMode ('chat') so Ctrl+X returns cleanly.
      await ctrl.handleSubmit('$board tasks');
      expect(capturedBoard).toBeDefined();
      capturedBoard!.handleInput('\r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(ctrl.getConversationMode()).toBe('chat');
      expect(ctrl.getActiveTask()?.code).toBe(task.code);
      const enteredRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(enteredRender).toContain(`Entered task ${task.code}`);

      await ctrl.handleSubmit('$board tasks');
      expect(capturedBoard).toBeDefined();
      capturedBoard!.handleInput('r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(ctrl.getConversationMode()).toBe('chat');
      expect(ctrl.getActiveTask()?.code).toBe(task.code);
      const resumedRender = stripAnsi(ctrl.tui.render(124).join('\n'));
      expect(resumedRender).toContain(`Resumed ${task.code}`);
      await app.backgroundTasks.waitForTasks([task.id]);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});

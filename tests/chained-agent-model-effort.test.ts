import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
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

  constructor(columns = 132, rows = 36) {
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 15));
}

async function renderFrameWithOverlays(ctrl: OrcTuiController): Promise<string> {
  ctrl.tui.requestRender(true);
  await new Promise((r) => setTimeout(r, 0));
  const internal = ctrl.tui as unknown as { previousLines: string[] };
  return stripAnsi(internal.previousLines.join('\n'));
}

function seedEnvironment(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.updateHarnixSettings({
    acp: {
      defaultAgentId: 'antigravity',
      agents: {
        antigravity: {
          id: 'antigravity',
          name: 'Antigravity',
          enabled: true,
          command: '/home/test/.local/bin/agy',
          args: ['acp'],
          envPassthrough: ['PATH', 'HOME'],
          cwdPolicy: 'workspace',
          initTimeoutMs: 10000,
          promptTimeoutMs: 60000,
          idleTimeoutMs: 30000,
          permission: {
            mode: 'ask',
            allowRead: true,
            allowSearch: true,
            allowFetch: false,
            allowWrite: false,
            allowExecute: false,
          },
        },
      },
    },
  });
  app.agents.recordLiveAcpModels('antigravity', {
    currentModelId: 'gemini-4-neon',
    availableModels: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    ],
    source: 'config_option',
    thoughtLevel: {
      configId: 'thought_level',
      currentValue: 'medium',
      availableValues: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'XHigh' },
      ],
    },
    modelThoughtLevels: {
      'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'gemini-4-carbon': ['low', 'medium', 'high'],
    },
  });
  app.updateUiPreferences({
    defaultSessionStyle: 'sage',
    mainReasoningEffort: 'inherit',
    reasoningEffort: 'medium',
  });
}

describe('Chained Agent -> Model -> Effort interactive selection', () => {
  it('chains Role Binding ($role -> Bind @fixer -> acp:antigravity) into Model -> Effort pickers and supports Esc navigation', async () => {
    const dir = await makeTempDir('orc-role-acp-chain-');
    const app = createOrcApp({
      dbPath: path.join(dir, 'orc.db'),
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    try {
      seedEnvironment(app);
      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      const runPromise = ctrl.run();

      // Open $role -> pick @fixer -> Primary & Fallbacks manager -> Set Primary Binding
      await ctrl.handleSubmit('$role');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('fixer');
      term.sendInput('\r');
      let rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('@fixer');
      expect(rendered).toContain('Set Primary Binding');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Bind @fixer');

      // Filter by 'agy' -> select acp:antigravity -> opens Model Picker (Step 2/3)
      term.sendInput('agy');
      term.sendInput('\r');
      await flushMicrotasks();
      expect(ctrl.tui.hasOverlay()).toBe(true);
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Model for @fixer (acp:antigravity)');
      expect(rendered).toContain('Step 2/3');
      expect(rendered).toContain('gemini-4-neon');
      expect(rendered).toContain('gemini-4-carbon');

      // Pressing Esc on Model Picker returns to Bind @fixer without mutating @fixer
      term.sendInput('\x1b');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Bind @fixer');
      expect(app.roles.getRoleBinding('fixer')).toBeUndefined();

      // Pick acp:antigravity again -> pick gemini-4-carbon -> opens Effort Picker (Step 3/3)
      term.sendInput('agy');
      term.sendInput('\r');
      await flushMicrotasks();
      term.sendInput('carbon');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort for @fixer (acp:antigravity@gemini-4-carbon)');
      expect(rendered).toContain('Step 3/3');
      // Dynamic per-model effort for gemini-4-carbon: low, medium, high (no xhigh)
      expect(rendered).toContain('high');
      expect(rendered).not.toContain('xhigh');

      // Pick 'high' (current is 'medium' -> down once to 'high') -> returns to @fixer Primary & Fallbacks manager
      term.sendInput('\x1b[B');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Set Primary Binding');
      term.sendInput('\x1b'); // back to Role Studio
      term.sendInput('\x1b'); // close Role Studio
      expect(ctrl.tui.hasOverlay()).toBe(false);

      const fixerView = app.roles.getRoleView('fixer', app.domains.getActive());
      expect(fixerView.effectiveLabel).toBe('acp:antigravity@gemini-4-carbon · think:high');

      // Role Binding with built-in native:openai@gpt-5 chains directly into Effort Picker (Step 2/2)
      await ctrl.handleSubmit('$role');
      term.sendInput('oracle');
      term.sendInput('\r');
      term.sendInput('\r'); // Set Primary Binding
      term.sendInput('native:openai@gpt-5');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort for @oracle (openai@gpt-5)');
      expect(rendered).toContain('Step 2/2');
      // Move up from medium -> low -> returns to @oracle Primary & Fallbacks manager
      term.sendInput('\x1b[A');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Set Primary Binding');
      term.sendInput('\x1b');
      term.sendInput('\x1b');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      const oracleView = app.roles.getRoleView('oracle', app.domains.getActive());
      expect(oracleView.effectiveLabel).toBe('native:openai@gpt-5 · think:low');

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }
  });

  it('chains Council Master and Add Councillor Seat ACP selection into Model -> Effort pickers', async () => {
    const dir = await makeTempDir('orc-council-acp-chain-');
    const app = createOrcApp({
      dbPath: path.join(dir, 'orc.db'),
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    try {
      seedEnvironment(app);
      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      const runPromise = ctrl.run();

      // 1. Set Council Master via acp:antigravity -> gemini-4-neon -> xhigh
      await ctrl.handleSubmit('$role');
      term.sendInput('council');
      term.sendInput('\r');
      let rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Council Manager');
      term.sendInput('\r'); // Set Council Master
      term.sendInput('agy');
      term.sendInput('\r');
      await flushMicrotasks();
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Model for Council Master (acp:antigravity)');
      term.sendInput('neon');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort for Council Master (acp:antigravity@gemini-4-neon)');
      term.sendInput('xhigh');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Council Manager');
      term.sendInput('\x1b'); // back to Role Studio
      term.sendInput('\x1b'); // close Role Studio
      expect(ctrl.tui.hasOverlay()).toBe(false);

      const councilView = app.roles.getRoleView('council', app.domains.getActive());
      expect(councilView.council?.effectiveMasterLabel).toBe(
        'acp:antigravity@gemini-4-neon · think:xhigh',
      );

      // 2. Add Councillor Seat via acp:antigravity -> gemini-4-carbon -> Esc (default effort)
      await ctrl.handleSubmit('$role');
      term.sendInput('council');
      term.sendInput('\r');
      term.sendInput('\x1b[B'); // Add Councillor Seat
      term.sendInput('\r');
      term.sendInput('agy');
      term.sendInput('\r');
      await flushMicrotasks();
      term.sendInput('carbon');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort for Council Seat (acp:antigravity@gemini-4-carbon)');
      term.sendInput('\x1b'); // Esc uses default effort -> returns to Council Manager
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Council Manager');
      term.sendInput('\x1b');
      term.sendInput('\x1b');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      const afterSeat = app.roles.getRoleView('council', app.domains.getActive());
      expect(afterSeat.council?.seats[0]?.binding).toEqual({
        harnessKind: 'acp',
        acpAgentId: 'antigravity',
        model: 'gemini-4-carbon',
      });

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }
  });

  it('chains interactive Agent Picker ($agent) and Subtask Assign ($assign) into Model -> Effort pickers', async () => {
    const dir = await makeTempDir('orc-agent-subtask-chain-');
    const app = createOrcApp({
      dbPath: path.join(dir, 'orc.db'),
      homeDir: dir,
      bridge: new FakeBridge(),
    });
    try {
      seedEnvironment(app);
      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      const runPromise = ctrl.run();

      // 1. Main Agent Picker ($agent): pick antigravity -> gemini-4-neon -> high
      await ctrl.handleSubmit('$agent');
      let rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Agent');
      term.sendInput('agy');
      term.sendInput('\r');
      await flushMicrotasks();
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Model (acp:antigravity)');
      expect(rendered).toContain('Step 2/3');
      term.sendInput('neon');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort (acp:antigravity@gemini-4-neon)');
      expect(rendered).toContain('Step 3/3');
      term.sendInput('high');
      term.sendInput('\r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');
      const dockText = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(dockText).toContain('acp:antigravity@gemini-4-neon');

      // 2. Main Agent Picker ($agent): pick builtin:native -> Esc on Model keeps default model
      await ctrl.handleSubmit('$agent');
      term.sendInput('native');
      term.sendInput('\r');
      await flushMicrotasks();
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Model');
      expect(rendered).toContain('Step 2/3');
      expect(rendered).toContain('Esc keeps gpt-5');
      term.sendInput('\x1b'); // Esc keeps default gpt-5
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(stripAnsi(ctrl.composer.render(120).join('\n'))).toContain('openai@gpt-5');

      // 3. Subtask Assign ($assign S1): pick acp:antigravity -> gemini-4-carbon -> low
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Subtask Assign Chain',
        goal: 'Verify subtask agent picker chains model and effort',
        cwd: dir,
      });
      app.sessionTasks.addExecutableTask(ws.code, {
        key: 'S1',
        title: 'Implement feature',
        objective: 'Check chained subtask picker',
      });
      await ctrl.handleSubmit(`$session use ${ws.code}`);
      await ctrl.handleSubmit('$assign S1');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Agent for S1');
      expect(rendered).toContain('Step 1/3');
      term.sendInput('agy');
      term.sendInput('\r');
      await flushMicrotasks();
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Model for S1 (acp:antigravity)');
      expect(rendered).toContain('Step 2/3');
      term.sendInput('carbon');
      term.sendInput('\r');
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort for S1 (acp:antigravity@gemini-4-carbon)');
      expect(rendered).toContain('Step 3/3');
      term.sendInput('low');
      term.sendInput('\r');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      const sub = app.store.getSessionTaskByKey('work_session', ws.id, 'S1');
      expect(sub?.binding).toEqual({
        harnessKind: 'acp',
        acpAgentId: 'antigravity',
        model: 'gemini-4-carbon',
        reasoningEffort: 'low',
      });

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController, classifyBusySubmission } from '../src/cli/tui/app.js';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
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

  constructor(columns = 120, rows = 36) {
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

  typeAndEnter(text: string): void {
    for (const ch of text) {
      this.sendInput(ch);
    }
    this.sendInput('\r');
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

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

describe('Slice 17: TUI busy-turn config commands & queued follow-up messages', () => {
  it('classifies busy submissions accurately across config, read-only, queueable messages, blocked, and unknown inputs', () => {
    const ctx = {
      acpCommandNames: new Set(['compact']),
      skillNames: new Set(['my-skill']),
      configuredAcpIds: new Set(['codex']),
    };

    // Config-modifying commands: immediate + affectsNextTurn
    for (const cmd of [
      '$permission',
      '$permission auto',
      '$perm',
      '$perm auto',
      '$think',
      '$think high',
      '$output',
      '$output minimal',
      '$main think high',
      '$main style orchestrator',
      '$worktree on',
      '$context on',
      '$context off',
      '$engine',
      '$engine pi',
      '$model gpt-4.1',
      '$model native:openai@gpt-4o',
      '$agent native',
      '$agent pi',
      '$agent acp:antigravity@gemini-4-neon',
      '$agent codex',
      '$provider use openai',
      '$provider enable openai',
      '$provider disable openai',
      '$provider remove openai',
      '$role set explorer native:openai@gpt-4o',
      '$role reset explorer',
      '$role council preset fast',
      '$role council master native:openai@gpt-4o',
      '$role council add arch native:openai@gpt-4o',
      '$role council remove arch',
      '$role council clear',
      '$assign T1 native:openai@gpt-4o',
    ]) {
      expect(classifyBusySubmission(cmd, ctx), cmd).toEqual({
        kind: 'immediate',
        affectsNextTurn: true,
      });
    }

    // Read-only / safe UI / non-blocking dispatch / exit commands: immediate + affectsNextTurn=false
    for (const cmd of [
      '$expand',
      '$help',
      '$exit',
      '$quit',
      '$main',
      '$main show',
      '$ship quick patch',
      '$context',
      '$context list',
      '$agent list',
      '$agents',
      '$provider list',
      '$role list',
      '$role show explorer',
      '$role explorer',
      '$role council list',
      '$domain list',
      '$session list',
      '$session show',
      '$task',
      '$task list',
      '$logs',
      '$council',
      '!',
      '!!',
    ]) {
      expect(classifyBusySubmission(cmd, ctx), cmd).toEqual({
        kind: 'immediate',
        affectsNextTurn: false,
      });
    }

    // Queueable messages / turns / shell commands / skills
    for (const input of [
      'follow up question',
      '看下 docker 镜像可以清哪些',
      '@explorer trace auth flow',
      '@council compare redis and nats',
      '@orchestrator split this work',
      '$council compare redis and nats',
      '$digest',
      '$tpl:review src/app.ts',
      '$prompt review src/app.ts',
      '$compact',
      '/my-skill inspect',
      '! echo hi',
      '!! git status -sb',
    ]) {
      expect(classifyBusySubmission(input, ctx), input).toEqual({ kind: 'queue' });
    }

    // Blocked interactive / session-mutating / setBusy-invoking commands
    for (const cmd of [
      '$new',
      '$board',
      '$clear',
      '$domain',
      '$domain use work',
      '$session',
      '$session use s1',
      '$task add x',
      '$task done T1',
      '$plan',
      '$revise fix it',
      '$approve',
      '$split',
      '$run',
      '$attach T1',
      '$back',
      '$done',
      '$retry T1',
      '$doctor',
      '$agent',
      '$agent discover',
      '$agent probe',
      '$discover',
      '$probe',
      '$agent unregistered-acp',
      '$model',
      '$model all',
      '$model refresh',
      '$provider',
      '$provider catalog',
      '$provider add openai',
      '$provider refresh',
      '$provider senv',
      '$senv',
      '$role',
      '$assign',
      '$assign T1',
      '$prompt',
      '@orchestrator',
      '@explorer',
    ]) {
      expect(classifyBusySubmission(cmd, ctx).kind, cmd).toBe('blocked');
    }

    // Bare @orchestrator uses the standard role-mention prompt notice (not legacy work-mode switching copy)
    expect(classifyBusySubmission('@orchestrator', ctx)).toEqual({
      kind: 'blocked',
      command: '@orchestrator',
      reason: 'Include a prompt after the role mention to queue a turn.',
    });

    // Unknown commands (including removed $bg)
    expect(classifyBusySubmission('$premission auto', ctx)).toEqual({
      kind: 'unknown',
      command: 'premission',
    });
    expect(classifyBusySubmission('$bg run tests', ctx)).toEqual({
      kind: 'unknown',
      command: 'bg',
    });
    // Plain text in Main while only Main ($orc) is running dispatches immediately to background WorkSession
    expect(
      classifyBusySubmission('dispatch bg task immediately', { ...ctx, mainOnlyRunning: true }),
    ).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(
      classifyBusySubmission('$orc queued main chat', { ...ctx, mainOnlyRunning: true }),
    ).toEqual({
      kind: 'queue',
    });
  });

  it('executes /perm auto immediately while busy and auto-sends queued follow-up message with updated permission on next turn', async () => {
    const projectDir = await makeTempDir('orc-tui-busy-queue-');
    const calls: { input: string; permissionMode: string | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      calls.push({
        input: req.input,
        permissionMode: req.binding.permissionMode,
        gate,
      });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      // Start Main direct turn 1 via $orc
      const turn1Promise = ctrl.handleSubmit('$orc first question');
      await waitFor(() => calls.length === 1);
      expect(calls[0]!.permissionMode).toBe('ask');

      // While turn 1 is still streaming, run $permission auto via real keyboard input + Enter
      term.typeAndEnter('$permission auto');
      await waitFor(() => app.getEffectiveUiPreferences().permissionMode === 'auto');

      // Turn 1 is still active, and /perm notice indicates next-turn effect
      let rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('Permission mode → auto');
      expect(rendered).toContain('next turn');
      expect(calls).toHaveLength(1);

      // While turn 1 is still active, type a $orc Main follow-up and hit Enter -> queued, visible, editor cleared
      term.typeAndEnter('$orc second follow up');
      await waitFor(() => ctrl.getQueuedInputs().length === 1);
      expect(ctrl.getQueuedInputs()).toEqual(['$orc second follow up']);
      expect(ctrl.composer.editor.getText()).toBe('');
      expect(calls).toHaveLength(1);

      // Verify width bounds while queue preview is visible
      for (const width of [84, 120, 130]) {
        const lines = ctrl.tui.render(width);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }

      // Finish turn 1 -> queued follow-up should immediately trigger turn 2 with permissionMode='auto'
      calls[0]!.gate.resolve('first reply');
      await turn1Promise;
      await waitFor(() => calls.length === 2);

      expect(calls[1]!.input).toContain('second follow up');
      expect(calls[1]!.permissionMode).toBe('auto');

      calls[1]!.gate.resolve('second reply');
      await waitFor(() => stripAnsi(ctrl.tui.render(120).join('\n')).includes('second reply'));

      rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('first reply');
      expect(rendered).toContain('second reply');
      expect(rendered).not.toContain('Queued (');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('applies multiple mid-turn config updates (/think, /output, /model) and drains multiple FIFO queued messages in order with overflow preview', async () => {
    const projectDir = await makeTempDir('orc-tui-busy-fifo-');
    const calls: {
      input: string;
      model: string | undefined;
      effort: string | undefined;
      systemPrompt: string | undefined;
      gate: Deferred<string>;
    }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      calls.push({
        input: req.input,
        model: req.binding.model,
        effort: req.reasoningEffort,
        systemPrompt: req.systemPrompt,
        gate,
      });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      const turn1 = ctrl.handleSubmit('$orc turn 1');
      await waitFor(() => calls.length === 1);
      expect(calls[0]!.model).toBe('gpt-4o');
      // Main defaults to lightweight reasoningEffort='low' (Layer 1 Main fast-response)
      expect(calls[0]!.effort).toBe('low');

      // Apply multiple config commands while busy
      await ctrl.handleSubmit('$think high');
      await ctrl.handleSubmit('$output minimal');
      await ctrl.handleSubmit('$model gpt-4.1');

      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');
      expect(app.getEffectiveUiPreferences().outputMode).toBe('minimal');

      // Queue 4 $orc Main messages -> preview caps at 3 + "+1 more queued"
      await ctrl.handleSubmit('$orc queued one');
      await ctrl.handleSubmit('$orc queued two');
      await ctrl.handleSubmit('$orc queued three');
      await ctrl.handleSubmit('$orc queued four');

      expect(ctrl.getQueuedInputs()).toEqual([
        '$orc queued one',
        '$orc queued two',
        '$orc queued three',
        '$orc queued four',
      ]);

      for (const width of [84, 120]) {
        const lines = ctrl.tui.render(width);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }
      const preview = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(preview).toContain('Queued (4)');
      expect(preview).toContain('1. $orc queued one');
      expect(preview).toContain('3. $orc queued three');
      expect(preview).toContain('+1 more queued');

      // Drain turn 1 -> turn 2 starts immediately with all updated configs
      calls[0]!.gate.resolve('reply 1');
      await turn1;
      await waitFor(() => calls.length === 2);
      expect(calls[1]!.input).toContain('queued one');
      expect(calls[1]!.model).toBe('gpt-4.1');
      expect(calls[1]!.effort).toBe('high');
      expect(calls[1]!.systemPrompt ?? '').toMatch(/minimal/iu);

      // Drain remaining FIFO items in strict order
      calls[1]!.gate.resolve('reply 2');
      await waitFor(() => calls.length === 3);
      expect(calls[2]!.input).toContain('queued two');

      calls[2]!.gate.resolve('reply 3');
      await waitFor(() => calls.length === 4);
      expect(calls[3]!.input).toContain('queued three');

      calls[3]!.gate.resolve('reply 4');
      await waitFor(() => calls.length === 5);
      expect(calls[4]!.input).toContain('queued four');

      calls[4]!.gate.resolve('reply 5');
      await waitFor(() => stripAnsi(ctrl.tui.render(120).join('\n')).includes('reply 5'));
      expect(ctrl.getQueuedInputs()).toEqual([]);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('stops auto-sending and restores queued messages to empty editor on Esc cancel, and preserves existing draft when editor is non-empty', async () => {
    const projectDir = await makeTempDir('orc-tui-busy-cancel-');
    const calls: { input: string; signal: AbortSignal | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      req.signal?.addEventListener('abort', () => {
        gate.reject(new Error('aborted'));
      });
      calls.push({ input: req.input, signal: req.signal, gate });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      // Case A: Esc cancel with empty editor -> restores queued messages into editor without auto-sending
      const turn1 = ctrl.handleSubmit('$orc cancel me');
      await waitFor(() => calls.length === 1);
      await ctrl.handleSubmit('$orc do not auto send 1');
      await ctrl.handleSubmit('$orc do not auto send 2');
      expect(ctrl.getQueuedInputs()).toHaveLength(2);

      term.sendInput('\x1b'); // Esc
      await turn1;
      await new Promise((r) => setTimeout(r, 30));

      expect(calls).toHaveLength(1);
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(ctrl.composer.editor.getText()).toBe('$orc do not auto send 1\n$orc do not auto send 2');

      // Case B: Esc cancel when user is already typing a draft -> preserves draft without overwriting
      ctrl.composer.editor.setText('');
      const turn2 = ctrl.handleSubmit('$orc cancel me too');
      await waitFor(() => calls.length === 2);
      await ctrl.handleSubmit('$orc queued while drafting');
      ctrl.composer.editor.setText('active draft in progress');

      term.sendInput('\x1b'); // Esc
      await turn2;
      await new Promise((r) => setTimeout(r, 30));

      expect(calls).toHaveLength(2);
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(ctrl.composer.editor.getText()).toBe('active draft in progress');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('stops auto-sending and restores queued message when active turn errors', async () => {
    const projectDir = await makeTempDir('orc-tui-busy-error-');
    const calls: { input: string; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      calls.push({ input: req.input, gate });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      const turn1 = ctrl.handleSubmit('$orc failing turn');
      await waitFor(() => calls.length === 1);
      await ctrl.handleSubmit('$orc follow up after failure');
      expect(ctrl.getQueuedInputs()).toEqual(['$orc follow up after failure']);

      calls[0]!.gate.reject(new Error('upstream 500'));
      await turn1;
      await new Promise((r) => setTimeout(r, 30));

      expect(calls).toHaveLength(1);
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(ctrl.composer.editor.getText()).toBe('$orc follow up after failure');
      expect(stripAnsi(ctrl.tui.render(120).join('\n'))).toContain('after error');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('reports blocked and unknown slash commands clearly without disrupting active turn, and queues !! shell + follow-up in FIFO order', async () => {
    const projectDir = await makeTempDir('orc-tui-busy-blocked-shell-');
    const calls: { input: string; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      calls.push({ input: req.input, gate });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      const turn1 = ctrl.handleSubmit('$orc initial turn');
      await waitFor(() => calls.length === 1);

      // Unknown commands are rejected clearly without disrupting active turn or queuing
      await ctrl.handleSubmit('$premission auto');

      const rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain("Unknown command '$premission'");
      expect(ctrl.getQueuedInputs()).toEqual([]);

      // Queue !! shell followed by $orc Main chat message -> shell runs first and injects into chat turn 2
      await ctrl.handleSubmit('!! printf "QUEUED_SHELL_TOKEN"');
      await ctrl.handleSubmit('$orc read the shell output');
      expect(ctrl.getQueuedInputs()).toEqual([
        '!! printf "QUEUED_SHELL_TOKEN"',
        '$orc read the shell output',
      ]);

      calls[0]!.gate.resolve('initial done');
      await turn1;

      await waitFor(() => calls.length === 2);
      expect(calls[1]!.input).toContain('read the shell output');
      expect(calls[1]!.input).toContain('QUEUED_SHELL_TOKEN');

      calls[1]!.gate.resolve('shell verified');
      await waitFor(() => stripAnsi(ctrl.tui.render(120).join('\n')).includes('shell verified'));

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('keeps ApprovalCard overlay focused for Enter/y while busy without interfering with composer or queued messages', async () => {
    const projectDir = await makeTempDir('orc-tui-busy-approval-');
    let approvalResult: string | undefined;
    const calls: { input: string; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      calls.push({ input: req.input, gate });
      if (calls.length === 1 && req.onAskPermission) {
        approvalResult = await req.onAskPermission(
          {
            toolCallId: 'tc-approve',
            toolName: 'run_command',
            title: 'rm -rf tmp-cache',
            input: { cmd: 'rm -rf tmp-cache' },
          },
          'execute',
        );
      }
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      // Draft text in composer before approval overlay opens, then start turn 1
      const turn1 = ctrl.handleSubmit('$orc clean cache');
      await waitFor(() => ctrl.tui.hasOverlay());

      // Pressing Enter while ApprovalCard overlay is open approves the card (does not submit composer)
      term.sendInput('\r');
      await waitFor(() => !ctrl.tui.hasOverlay());
      expect(approvalResult).toBe('allow_once');
      expect(calls).toHaveLength(1);

      // Now queue a follow-up $orc Main message while turn 1 finishes
      term.typeAndEnter('$orc confirm cleaned');
      await waitFor(() => ctrl.getQueuedInputs().length === 1);

      calls[0]!.gate.resolve('cleaned');
      await turn1;
      await waitFor(() => calls.length === 2);
      expect(calls[1]!.input).toContain('confirm cleaned');

      calls[1]!.gate.resolve('verified');
      await waitFor(() => stripAnsi(ctrl.tui.render(120).join('\n')).includes('verified'));

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('recalls queued messages in Main window with Up arrow (LIFO) without cancelling active turn, and merges non-destructively when editor has a draft', async () => {
    const projectDir = await makeTempDir('orc-tui-up-recall-main-');
    const calls: { input: string; signal: AbortSignal | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      req.signal?.addEventListener('abort', () => {
        gate.reject(new Error('aborted'));
      });
      calls.push({ input: req.input, signal: req.signal, gate });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      const turn1 = ctrl.handleSubmit('$orc keep running');
      await waitFor(() => calls.length === 1);
      await ctrl.handleSubmit('$orc queued first');
      await ctrl.handleSubmit('$orc queued second');
      expect(ctrl.getQueuedInputs()).toEqual(['$orc queued first', '$orc queued second']);

      const rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('↑ edit queued');
      expect(rendered).not.toContain('Esc cancels & restores');

      // 1. Up arrow on empty editor recalls the latest queued message without cancelling active turn
      term.sendInput('\x1b[A');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('$orc queued second');
      expect(ctrl.getQueuedInputs()).toEqual(['$orc queued first']);

      // 2. Up arrow again on single-line editor merges earlier queued item above current text with cursor at recalled end
      term.sendInput('\x1b[A');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('$orc queued first\n$orc queued second');
      expect(ctrl.composer.editor.getCursor()).toEqual({
        line: 0,
        col: '$orc queued first'.length,
      });
      expect(ctrl.getQueuedInputs()).toEqual([]);

      // 3. Multiline draft: Up arrow moves cursor up first, and only recalls queue once cursor is on first visual line
      await ctrl.handleSubmit('$orc queued with draft');
      expect(ctrl.getQueuedInputs()).toEqual(['$orc queued with draft']);
      ctrl.composer.editor.setText('draft line 1\ndraft line 2');
      expect(ctrl.composer.editor.getCursor().line).toBe(1);

      // First Up moves cursor from line 1 -> line 0 without touching queue
      term.sendInput('\x1b[A');
      expect(ctrl.composer.editor.getCursor().line).toBe(0);
      expect(ctrl.composer.editor.getText()).toBe('draft line 1\ndraft line 2');
      expect(ctrl.getQueuedInputs()).toEqual(['$orc queued with draft']);

      // Second Up (now on first visual line) recalls queue above the draft without losing draft
      term.sendInput('\x1b[A');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('$orc queued with draft\ndraft line 1\ndraft line 2');
      expect(ctrl.composer.editor.getCursor()).toEqual({
        line: 0,
        col: '$orc queued with draft'.length,
      });
      expect(ctrl.getQueuedInputs()).toEqual([]);

      // Active Main turn completes normally with no unintended auto-send
      calls[0]!.gate.resolve('main turn finished cleanly');
      await turn1;
      await new Promise((r) => setTimeout(r, 30));
      expect(calls).toHaveLength(1);
      expect(stripAnsi(ctrl.tui.render(120).join('\n'))).toContain('main turn finished cleanly');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('recalls queued follow-ups in WorkSession window with Up arrow without pausing the running session, and preserves existing draft', async () => {
    const projectDir = await makeTempDir('orc-tui-up-recall-ws-');
    const calls: { input: string; signal: AbortSignal | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      req.signal?.addEventListener('abort', () => {
        gate.reject(new Error('aborted'));
      });
      calls.push({ input: req.input, signal: req.signal, gate });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      void ctrl.run();

      // Create a WorkSession, switch into it, and start a running turn inside the WorkSession window
      const ws = app.workSessions.createWorkSession({
        domainSlug: app.domains.getActive().slug,
        title: 'Feature Alpha',
        goal: 'implement feature alpha',
        cwd: projectDir,
      });
      await ctrl.handleSubmit(`$session use ${ws.code}`);
      expect(ctrl.getActiveWorkSession()?.id).toBe(ws.id);

      await ctrl.handleSubmit('implement feature alpha');
      await waitFor(() => calls.length === 1);
      expect(app.workSessionRunner.isRunning(ws.id)).toBe(true);
      const wsId = ws.id;

      // Queue two follow-up messages inside the running WorkSession window
      await ctrl.handleSubmit('follow-up one');
      await ctrl.handleSubmit('follow-up two');
      expect(ctrl.getQueuedInputs()).toEqual(['follow-up one', 'follow-up two']);

      // Sidebar focus must still consume Up arrow for sidebar navigation, not recall queue
      ctrl.setSidebarFocused(true);
      term.sendInput('\x1b[A');
      expect(ctrl.getQueuedInputs()).toEqual(['follow-up one', 'follow-up two']);
      expect(ctrl.composer.editor.getText()).toBe('');
      ctrl.setSidebarFocused(false);

      // Up arrow recalls latest follow-up without pausing/aborting the running WorkSession
      term.sendInput('\x1b[A');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(app.workSessionRunner.isRunning(wsId)).toBe(true);
      expect(ctrl.composer.editor.getText()).toBe('follow-up two');
      expect(ctrl.getQueuedInputs()).toEqual(['follow-up one']);

      // Edit recalled follow-up and re-queue it
      ctrl.composer.editor.setText('follow-up two edited');
      term.sendInput('\r');
      await waitFor(() => ctrl.getQueuedInputs().length === 2);
      expect(ctrl.getQueuedInputs()).toEqual(['follow-up one', 'follow-up two edited']);

      // With an existing draft in editor, Up arrow prepends recalled follow-up above the draft
      ctrl.composer.editor.setText('existing work draft');
      term.sendInput('\x1b[A');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(app.workSessionRunner.isRunning(wsId)).toBe(true);
      expect(ctrl.composer.editor.getText()).toBe('follow-up two edited\nexisting work draft');
      expect(ctrl.composer.editor.getCursor()).toEqual({
        line: 0,
        col: 'follow-up two edited'.length,
      });
      expect(ctrl.getQueuedInputs()).toEqual(['follow-up one']);

      // Finish turn 1 -> only the remaining 'follow-up one' executes as turn 2
      calls[0]!.gate.resolve('ws turn 1 done');
      await waitFor(() => calls.length === 2);
      expect(calls[1]!.input).toContain('follow-up one');

      calls[1]!.gate.resolve('ws turn 2 done');
      await waitFor(() => !app.workSessionRunner.isRunning(wsId));
      expect(calls).toHaveLength(2);
      expect(ctrl.getQueuedInputs()).toEqual([]);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('pops queued inputs directly from MainSessionRunner without aborting active turn', async () => {
    const projectDir = await makeTempDir('orc-main-runner-pop-');
    const calls: { input: string; signal: AbortSignal | undefined; gate: Deferred<string> }[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gate = createDeferred<string>();
      req.signal?.addEventListener('abort', () => {
        gate.reject(new Error('aborted'));
      });
      calls.push({ input: req.input, signal: req.signal, gate });
      const text = await gate.promise;
      return { text };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const domain = app.domains.getActive();
      const h1 = app.mainRunner.dispatchTurn({
        domainSlug: domain.slug,
        cwd: projectDir,
        input: 'active main turn',
      });
      await waitFor(() => calls.length === 1);

      const h2 = app.mainRunner.dispatchTurn({
        domainSlug: domain.slug,
        cwd: projectDir,
        input: 'queued main 1',
      });
      const h3 = app.mainRunner.dispatchTurn({
        domainSlug: domain.slug,
        cwd: projectDir,
        input: 'queued main 2',
      });
      expect(h2.queued).toBe(true);
      expect(h3.queued).toBe(true);
      expect(app.mainRunner.getLiveView(domain.id)?.queuedInputs).toEqual([
        'queued main 1',
        'queued main 2',
      ]);

      // Pop latest queued input via mainRunner without cancelling active turn
      const popped = app.mainRunner.popQueuedInput(domain.id);
      expect(popped).toBe('queued main 2');
      expect(calls[0]!.signal?.aborted).toBe(false);
      expect(app.mainRunner.isRunning(domain.id)).toBe(true);
      expect(app.mainRunner.getLiveView(domain.id)?.queuedInputs).toEqual(['queued main 1']);
      const h3Res = await h3.promise;
      expect(h3Res.outcome).toBe('cancelled');

      // Active turn completes -> only remaining 'queued main 1' drains and completes
      calls[0]!.gate.resolve('main 1 ok');
      const h1Res = await h1.promise;
      expect(h1Res.outcome).toBe('completed');

      await waitFor(() => calls.length === 2);
      expect(calls[1]!.input).toContain('queued main 1');
      calls[1]!.gate.resolve('main 2 ok');
      const h2Res = await h2.promise;
      expect(h2Res.outcome).toBe('completed');
    } finally {
      await app.close();
    }
  });

  it('S-182 Stage 2: user followUp takes priority during active yield wait, merges dispatch snapshot, and prevents duplicate resume; cancel cleans up listeners', async () => {
    const dir = await makeTempDir('orc-s182-yield-races-');
    const workerGate1 = createDeferred<void>();
    const workerStarted1 = createDeferred<void>();
    let dispatchedRunId1 = '';
    const orchPrompts1: string[] = [];
    let orchTurn1 = 0;

    const bridge1 = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.agentMode === 'task_worker') {
        workerStarted1.resolve();
        await workerGate1.promise;
        return { text: '## Summary\nBackground T1 finished.\n## Artifacts\n- t1.ts' };
      }
      orchTurn1 += 1;
      orchPrompts1.push(req.input);
      if (orchTurn1 === 1) {
        const dispatchTool = req.extraTools?.find((t) => t.name === 'task_dispatch')!;
        const waitTool = req.extraTools?.find((t) => t.name === 'task_wait')!;
        const dRes = JSON.parse(
          (
            await dispatchTool.execute(
              { mode: 'single', taskRef: 'T1' },
              { runId: 'd1', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as { runId: string };
        dispatchedRunId1 = dRes.runId;
        await workerStarted1.promise;
        const wRes = JSON.parse(
          (
            await waitTool.execute(
              { runId: dRes.runId, yieldToRunner: true },
              { runId: 'w1', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as { yieldAccepted?: boolean };
        expect(wRes.yieldAccepted).toBe(true);
        return { text: 'Yielding while T1 runs.' };
      }
      return { text: 'Handled user follow-up cleanly.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: bridge1,
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const ws = app.workSessions.createWorkSession({
        title: 'Yield followUp race',
        goal: 'Test user followUp priority during yield wait',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Slow worker',
        objective: 'Run slow task',
        roleId: 'explorer',
      });

      const handle = app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'Start wave 1',
        emitHandoff: false,
      });

      await waitFor(
        () => app.workSessionRunner.getLiveView(ws.id)?.activeToolName === 'task_wait (yielded)',
      );

      // User sends follow-up while runner is waiting outside model turn -> takes immediate priority
      const followUpHandle = app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'Prioritize checking edge case Y',
        emitHandoff: false,
      });
      expect(followUpHandle.queued).toBe(true);

      const finished = await handle.promise;
      expect(finished.outcome).toBe('completed');
      expect(orchTurn1).toBe(2);
      expect(orchPrompts1[1]).toContain('Prioritize checking edge case Y');
      expect(orchPrompts1[1]).toContain(`[Background dispatch status: ${dispatchedRunId1}]`);
      expect(app.sessionTasks.getPendingYieldWait(ws.id)).toBeUndefined();
      expect(app.sessionTasks.getActiveDispatchCompletionListenerCount(dispatchedRunId1)).toBe(0);

      // Late completion of background worker after follow-up consumed yield must NOT trigger stray resume
      workerGate1.resolve();
      await app.sessionTasks.waitForDispatch(ws.id, { runId: dispatchedRunId1, maxWaitMs: 2000 });
      await new Promise((r) => setTimeout(r, 30));
      expect(orchTurn1).toBe(2);
      expect(app.workSessionRunner.isRunning(ws.id)).toBe(false);

      // Cancel during active yield wait cleans up subscription and stops without resume
      const workerGate2 = createDeferred<void>();
      const workerStarted2 = createDeferred<void>();
      let dispatchedRunId2 = '';
      let orchTurn2 = 0;

      const bridge2 = new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.agentMode === 'task_worker') {
          workerStarted2.resolve();
          await workerGate2.promise;
          return { text: '## Summary\nNever resumed.' };
        }
        orchTurn2 += 1;
        const dispatchTool = req.extraTools?.find((t) => t.name === 'task_dispatch')!;
        const waitTool = req.extraTools?.find((t) => t.name === 'task_wait')!;
        const dRes = JSON.parse(
          (
            await dispatchTool.execute(
              { mode: 'single', taskRef: 'T2' },
              { runId: 'd2', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as { runId: string };
        dispatchedRunId2 = dRes.runId;
        await workerStarted2.promise;
        await waitTool.execute(
          { runId: dRes.runId, yieldToRunner: true },
          { runId: 'w2', sessionId: req.sessionId, signal: req.signal! },
        );
        return { text: 'Yielding before cancel.' };
      });

      const app2 = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge: bridge2,
        efficiencyFlags: { waitYield: true },
      });
      try {
        app2.agents.addProvider({
          id: 'openai',
          name: 'OpenAI',
          kind: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          defaultModel: 'gpt-4o',
          apiKey: 'unit-test-key',
        });
        app2.agents.setDefaultHarnessKind('native');

        const ws2 = app2.workSessions.createWorkSession({
          title: 'Yield cancel race',
          goal: 'Verify cancel cleans up listener',
          cwd: dir,
        });
        app2.sessionTasks.upsertTask('work_session', ws2.id, {
          key: 'T2',
          title: 'Slow worker 2',
          objective: 'Run slow task 2',
          roleId: 'explorer',
        });

        const hCancel = app2.workSessionRunner.dispatchTurn({
          sessionRef: ws2.id,
          input: 'Start wave 2',
          emitHandoff: false,
        });
        await waitFor(
          () => app2.workSessionRunner.getLiveView(ws2.id)?.activeToolName === 'task_wait (yielded)',
        );
        expect(app2.sessionTasks.getActiveDispatchCompletionListenerCount(dispatchedRunId2)).toBe(1);

        const cancelled = app2.workSessionRunner.pauseOrCancelSession(ws2.id, 'cancel');
        expect(cancelled.hadRunningJob).toBe(true);
        const resCancel = await hCancel.promise;
        expect(resCancel.outcome).toBe('cancelled');
        expect(app2.sessionTasks.getPendingYieldWait(ws2.id)).toBeUndefined();
        expect(app2.sessionTasks.getActiveDispatchCompletionListenerCount(dispatchedRunId2)).toBe(0);
        expect(orchTurn2).toBe(1);

        workerGate2.resolve();
        await new Promise((r) => setTimeout(r, 20));
        expect(orchTurn2).toBe(1);
      } finally {
        await app2.close();
      }
    } finally {
      await app.close();
    }
  });
});

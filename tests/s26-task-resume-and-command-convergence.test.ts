import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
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

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitTick(ms = 20): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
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

class MemoryTerminal implements Terminal {
  private inputHandler?: (data: string) => void;
  private resizeHandler?: () => void;
  readonly writes: string[] = [];
  constructor(
    public columns = 128,
    public rows = 34,
  ) {}
  start(onInput: (data: string) => void, onResize: () => void): void {
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
  }
  stop(): void {
    this.inputHandler = undefined;
    this.resizeHandler = undefined;
  }
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  sendInput(data: string): void {
    this.inputHandler?.(data);
  }
  resize(cols: number, rows: number): void {
    this.columns = cols;
    this.rows = rows;
    this.resizeHandler?.();
  }
  get kittyProtocolActive(): boolean {
    return false;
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

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('Slice 26: Task resume auto-run, use/resume separation, rm convergence & CLI/REPL parity', () => {
  it('separates $task use (inspect-only) from $task resume (auto-continues from breakpoint) and handles running tasks idempotently', async () => {
    const dir = await makeTempDir('orc-s26-use-vs-resume-');
    const gate = new Deferred<string>();
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('HOLD_TASK')) {
        const text = await gate.promise;
        return { text };
      }
      return { text: `Resumed reply for: ${req.input}` };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const t1 = app.planner.createTask({
        title: 'Inspect vs Resume',
        problem: 'Verify use does not run while resume continues',
        tier: 'simple',
      });
      app.orchestrator.pauseTask(t1.id, 'Paused for API review');
      app.checkpoints.saveCheckpoint(t1.id, {
        stage: 'paused',
        nextAction: 'Apply index migration and verify query latency',
        contextSummary: 'Schema diff drafted; paused before applying.',
      });

      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      // 1. `$task use` on a paused task with checkpoint ONLY inspects (0 bridge calls, status stays paused)
      await ctrl.handleSubmit(`$task use ${t1.code}`);
      expect(ctrl.getActiveTask()?.code).toBe(t1.code);
      expect(app.planner.getTask(t1.id).status).toBe('paused');
      expect(bridge.calls).toHaveLength(0);
      const useFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
      expect(useFeed).toContain(`Entered task ${t1.code}`);
      expect(useFeed).toContain('$task resume');

      // 2. Sidebar Enter on paused task also inspects only (0 bridge calls)
      term.sendInput('\x12'); // focus sidebar
      term.sendInput('\r'); // Enter = select_task
      await waitTick();
      expect(bridge.calls).toHaveLength(0);
      expect(app.planner.getTask(t1.id).status).toBe('paused');

      // 3. `$task resume` actually runs a breakpoint continuation turn in background
      await ctrl.handleSubmit(`$task resume ${t1.code}`);
      await app.backgroundTasks.waitForTasks([t1.id]);
      expect(bridge.calls).toHaveLength(1);
      expect(bridge.calls[0]!.input).toContain('Apply index migration and verify query latency');
      expect(bridge.calls[0]!.systemPrompt).toContain('Breakpoint Resume Snapshot');
      expect(app.planner.getTask(t1.id).status).toBe('verifying');

      // 4. `$task resume <query> :: <note>` forwards custom user guidance
      const t2 = app.planner.createTask({
        title: 'Custom Resume Guidance',
        problem: 'Optimize cache',
        tier: 'simple',
      });
      app.orchestrator.pauseTask(t2.id, 'waiting');
      await ctrl.handleSubmit(`$task resume ${t2.code} :: 改用本地 LRU 缓存`);
      await app.backgroundTasks.waitForTasks([t2.id]);
      expect(bridge.calls).toHaveLength(2);
      expect(bridge.calls[1]!.input).toContain('改用本地 LRU 缓存');
      expect(app.planner.getTask(t2.id).status).toBe('verifying');

      // 5. `$task resume` on an already-running background task is idempotent (attaches without double-starting)
      const bgHandle = app.backgroundTasks.dispatchTaskTurn({
        title: 'Already Running Task',
        input: 'HOLD_TASK',
        tier: 'simple',
      });
      await waitTick();
      expect(app.backgroundTasks.isTaskRunning(bgHandle.task.id)).toBe(true);
      const callsBefore = bridge.calls.length;
      await ctrl.handleSubmit(`$task resume ${bgHandle.task.code}`);
      expect(bridge.calls).toHaveLength(callsBefore);
      expect(ctrl.getActiveTask()?.code).toBe(bgHandle.task.code);
      const attachedFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
      expect(attachedFeed).toContain(`Attached to running ${bgHandle.task.code}`);

      gate.resolve('Finished held task');
      await app.backgroundTasks.waitForTasks([bgHandle.task.id]);
      expect(app.planner.getTask(bgHandle.task.id).status).toBe('verifying');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('resumes interrupted & failed DAG subtasks via Sidebar R key and Board R key without re-running completed subtasks', async () => {
    const dir = await makeTempDir('orc-s26-dag-resume-');
    const executedPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      executedPrompts.push(req.input);
      return { text: '## Summary\nSubtask finished cleanly.' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const dagTask = app.planner.createTask({
        title: 'DAG Resume Target',
        problem: 'Run S1 then S2',
        tier: 'medium',
        policy: { planMode: 'light', executionMode: 'dag', verificationMode: 'quick' },
      });
      const subs = app.orchestrator.replaceSubtasks(dagTask.id, [
        { key: 'S1', title: 'Setup schema', objective: 'OBJ_S1', dependsOn: [] },
        { key: 'S2', title: 'Wire handler', objective: 'OBJ_S2', dependsOn: ['S1'] },
      ]);
      // Mark S1 completed and simulate crash leaving S2 in running + task paused
      app.store.updateSubtask(subs[0]!.id, { status: 'completed', summary: 'Schema done' });
      app.store.updateSubtask(subs[1]!.id, { status: 'running' });
      app.store.updateTask(dagTask.id, { status: 'running' });

      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // Sidebar focus -> press 'r' to resume & run remaining DAG
      term.sendInput('\x12');
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('r');
      await app.backgroundTasks.waitForTasks([dagTask.id]);

      expect(executedPrompts.some((p) => p.includes('OBJ_S1'))).toBe(false);
      expect(executedPrompts.some((p) => p.includes('OBJ_S2'))).toBe(true);
      expect(app.planner.getTask(dagTask.id).status).toBe('completed');
      expect(app.store.listSubtasks(dagTask.id).every((s) => s.status === 'completed')).toBe(true);

      // Failed DAG task resumed via Board 'r' automatically resets failed subtask and runs it
      const failedDag = app.planner.createTask({
        title: 'Failed DAG Target',
        problem: 'Retry failed S1',
        tier: 'medium',
        policy: { planMode: 'light', executionMode: 'dag', verificationMode: 'quick' },
      });
      const failedSubs = app.orchestrator.replaceSubtasks(failedDag.id, [
        { key: 'S1', title: 'Fix migration', objective: 'OBJ_FAILED_S1', dependsOn: [] },
      ]);
      app.store.updateSubtask(failedSubs[0]!.id, { status: 'failed', error: 'timeout' });
      app.store.updateTask(failedDag.id, { status: 'failed' });

      await ctrl.handleSubmit('$board tasks');
      expect(capturedBoard).toBeDefined();
      const boardText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(boardText).toContain('Enter use');
      expect(boardText).toContain('R resume');
      expect(boardText).toContain('A archive');
      expect(boardText).not.toContain('X rm');
      expect(boardText).not.toContain('X abort');

      // Select failedDag (it's top row because open/failed tasks sort before completed)
      capturedBoard!.handleInput('r');
      await app.backgroundTasks.waitForTasks([failedDag.id]);
      expect(executedPrompts.some((p) => p.includes('OBJ_FAILED_S1'))).toBe(true);
      expect(app.planner.getTask(failedDag.id).status).toBe('completed');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('converges $task autocomplete (rm + run, hiding abort while preserving abort alias) and supports $task run [query] [--bg]', async () => {
    const dir = await makeTempDir('orc-s26-p1-commands-');
    const bridge = new FakeBridge(async (req) => ({ text: `Executed: ${req.input.slice(0, 40)}` }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const t1 = app.planner.createTask({
        title: 'Background Run Task',
        problem: 'Run me via $task run --bg',
        tier: 'simple',
      });
      const t2 = app.planner.createTask({
        title: 'Foreground Run Task',
        problem: 'Run me via $task run',
        tier: 'simple',
      });

      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      // 1. `$task ` autocomplete exposes `archive`, `archives`, `unarchive`, `resume`, `pause`, `run` and hides direct delete (`rm`/`abort`)
      for (const ch of '$task ') term.sendInput(ch);
      await waitTick();
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const menu = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(menu).toContain('  archive ');
      expect(menu).toContain('  archives ');
      expect(menu).toContain('  run ');
      expect(menu).toContain('  resume ');
      expect(menu).toContain('  pause ');
      expect(menu).not.toMatch(/\brm\b/u);
      expect(menu).not.toMatch(/\babort\b/u);
      ctrl.composer.editor.setText('');

      // Even when filtering `$task ab`, `abort` does NOT appear as a subcommand in menu
      for (const ch of '$task ab') term.sendInput(ch);
      await waitTick();
      const abMenu = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(abMenu).not.toMatch(/\babort\b/u);
      ctrl.composer.editor.setText('');

      // 2. `$task run <query> --bg` starts task in background even when not focused
      await ctrl.handleSubmit(`$task run ${t1.code} --bg`);
      await app.backgroundTasks.waitForTasks([t1.id]);
      expect(app.planner.getTask(t1.id).status).toBe('completed');

      // 3. `$task run <query>` runs task in foreground
      await ctrl.handleSubmit(`$task run ${t2.code}`);
      expect(app.planner.getTask(t2.id).status).toBe('completed');

      // 4. Both `$task rm` and `$task abort` are blocked in TUI (safe archive-only deletion in 4.Archive)
      const t3 = app.planner.createTask({ title: 'Guarded rm target', problem: 'x', tier: 'simple' });
      const t4 = app.planner.createTask({ title: 'Guarded abort target', problem: 'y', tier: 'simple' });
      await ctrl.handleSubmit(`$task rm ${t3.code}`);
      expect(app.store.getTaskByRef(t3.code)).toBeDefined();
      await ctrl.handleSubmit(`$task abort ${t4.code}`);
      expect(app.store.getTaskByRef(t4.code)).toBeDefined();

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('aligns CLI (pause/resume/--no-run/status/rm/prune --failed) and Plain REPL (pause/resume/run/new --tier/rm)', async () => {
    const dir = await makeTempDir('orc-s26-p2-parity-');
    const dbPath = path.join(dir, 'orc.db');
    const bridgeCalls: string[] = [];
    const makeBridge = () =>
      new FakeBridge(async (req) => {
        bridgeCalls.push(req.input);
        return { text: 'CLI/REPL resumed cleanly' };
      });

    // 1. CLI parity
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      const cli = buildCli(() => {
        const a = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
        if (!a.agents.listProviders().some((p) => p.id === 'openai')) {
          seedProvider(a);
        }
        return a;
      });
      cli.exitOverride();

      await cli.parseAsync(['node', 'orc', 'task', 'new', 'CLI Resume Flow', '--tier', 'simple', '--json']);
      stdoutChunks.length = 0;

      // `orc task pause`
      await cli.parseAsync(['node', 'orc', 'task', 'pause', 'CLI Resume', '--reason', 'lunch break', '--json']);
      const pauseJson = JSON.parse(stdoutChunks.join('')) as { task: { code: string; status: string }; checkpoint?: { version: number } };
      expect(pauseJson.task.code).toBe('P-1');
      expect(pauseJson.task.status).toBe('paused');
      expect(pauseJson.checkpoint?.version).toBeGreaterThanOrEqual(1);

      // `orc task resume --no-run` does not invoke bridge
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'resume', 'P-1', '--no-run', '--json']);
      const snapJson = JSON.parse(stdoutChunks.join('')) as { mode: string; task: { status: string } };
      expect(snapJson.mode).toBe('snapshot_only');
      expect(snapJson.task.status).toBe('paused');
      expect(bridgeCalls).toHaveLength(0);

      // `orc task resume` auto-runs a turn -> lands in verifying (turn end != task complete), then explicit complete finishes it
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'resume', 'P-1', '--json']);
      const resumedJson = JSON.parse(stdoutChunks.join('')) as { mode: string; task: { status: string } };
      expect(resumedJson.mode).toBe('turn');
      expect(resumedJson.task.status).toBe('verifying');
      expect(bridgeCalls).toHaveLength(1);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'complete', 'P-1', '--json']);
      expect((JSON.parse(stdoutChunks.join('')) as { status: string }).status).toBe('completed');

      // `orc task resume` on a paused DAG task runs remaining subtasks (`mode: 'dag_run'`)
      stdoutChunks.length = 0;
      const seedApp = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
      const dagCliTask = seedApp.planner.createTask({
        title: 'CLI DAG Resume',
        problem: 'Complete remaining DAG subtask',
        tier: 'medium',
        policy: { planMode: 'light', executionMode: 'dag', verificationMode: 'quick' },
      });
      const dagCliSubs = seedApp.orchestrator.replaceSubtasks(dagCliTask.id, [
        { key: 'S1', title: 'Done step', objective: 'CLI_S1', dependsOn: [] },
        { key: 'S2', title: 'Pending step', objective: 'CLI_S2', dependsOn: ['S1'] },
      ]);
      seedApp.store.updateSubtask(dagCliSubs[0]!.id, { status: 'completed', summary: 'S1 done' });
      seedApp.store.updateSubtask(dagCliSubs[1]!.id, { status: 'running' });
      seedApp.store.updateTask(dagCliTask.id, { status: 'running' });
      await seedApp.close();

      await cli.parseAsync(['node', 'orc', 'task', 'resume', dagCliTask.code, '--json']);
      const dagResumedJson = JSON.parse(stdoutChunks.join('')) as {
        mode: string;
        recoveredSubtaskKeys: string[];
        task: { status: string };
      };
      expect(dagResumedJson.mode).toBe('dag_run');
      expect(dagResumedJson.recoveredSubtaskKeys).toEqual(['S2']);
      expect(dagResumedJson.task.status).toBe('completed');
      expect(bridgeCalls.some((c) => c.includes('CLI_S1'))).toBe(false);
      expect(bridgeCalls.some((c) => c.includes('CLI_S2'))).toBe(true);

      // `orc task status` alias for `transition` + `orc task prune --failed`
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'new', 'Failed Prune Target', '--tier', 'simple', '--json']);
      const failedCode = (JSON.parse(stdoutChunks.join('')) as { code: string }).code;
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'status', failedCode, 'running', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'status', failedCode, 'failed', '--json']);
      const failedJson = JSON.parse(stdoutChunks.join('')) as { task: { status: string } };
      expect(failedJson.task.status).toBe('failed');

      // Archive all 3 closed/failed tasks before pruning (anti-misdelete guard)
      for (const code of ['P-1', dagCliTask.code, failedCode]) {
        stdoutChunks.length = 0;
        await cli.parseAsync(['node', 'orc', 'task', 'archive', code, '--json']);
      }

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'prune', '--failed', '--json']);
      const pruneJson = JSON.parse(stdoutChunks.join('')) as { deleted: Array<{ code: string }> };
      expect(pruneJson.deleted.map((t) => t.code).sort()).toEqual(['P-1', dagCliTask.code, failedCode].sort());

      // `orc task rm` primary + `del` alias (requires archive first)
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'new', 'Remove Primary', '--tier', 'simple', '--json']);
      const rmPrimaryCode = (JSON.parse(stdoutChunks.join('')) as { code: string }).code;
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'new', 'Remove Alias Del', '--tier', 'simple', '--json']);
      const rmAliasCode = (JSON.parse(stdoutChunks.join('')) as { code: string }).code;
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'archive', 'Remove Primary', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'rm', rmPrimaryCode, '--yes', '--json']);
      expect(JSON.parse(stdoutChunks.join('')).task.code).toBe(rmPrimaryCode);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'archive', 'Alias Del', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'del', rmAliasCode, '--yes', '--json']);
      expect(JSON.parse(stdoutChunks.join('')).task.code).toBe(rmAliasCode);
    } finally {
      process.stdout.write = origWrite;
    }

    // 2. Plain REPL parity (`$task new --tier`, `$task pause`, `$task resume`, `$task run`, `$task rm`)
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      const replOut: string[] = [];
      const origStdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      try {
        const replPromise = startChatRepl(app, { cwd: dir, input, output });
        await waitTick();
        input.write('$task new --tier simple REPL Resume Target :: test pause and resume\n');
        await waitTick(40);
        input.write('$task pause wait a second\n');
        await waitTick(40);
        input.write('$task resume\n');
        await waitTick(80);
        input.write('$task new --tier simple REPL Execute Alpha :: run directly\n');
        await waitTick(40);
        input.write('$task run\n');
        await waitTick(80);
        input.write('$task archive Alpha\n');
        await waitTick(40);
        input.write('$task rm P-2\n');
        await waitTick(40);
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const plain = stripAnsi(replOut.join(''));
      expect(plain).toContain('Paused task P-1');
      expect(plain).toContain('Resumed P-1 (turn) -> verifying');
      expect(plain).toContain('Task P-2 finished with status: completed');
      expect(plain).toContain('Deleted task P-2');
      expect(app.planner.getTask('P-1').status).toBe('verifying');
      expect(app.store.getTaskByRef('P-2')).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

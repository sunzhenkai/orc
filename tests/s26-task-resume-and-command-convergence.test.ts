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

describe('Slice 26: WorkSession resume auto-run, use/resume separation, rm convergence & CLI/REPL parity', () => {
  it('separates $session use (inspect-only) from $session resume (auto-continues from breakpoint) and handles running sessions idempotently', async () => {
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
      const s1 = app.workSessions.createWorkSession({
        title: 'Inspect vs Resume',
        goal: 'Verify use does not run while resume continues',
        style: 'sage',
      });
      app.sessionTasks.pauseSession(s1.id, 'Paused for API review');
      app.checkpoints.saveCheckpoint(s1.id, {
        stage: 'paused',
        nextAction: 'Apply index migration and verify query latency',
        contextSummary: 'Schema diff drafted; paused before applying.',
      });

      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      // 1. `$session use` on a paused session with checkpoint ONLY inspects (0 bridge calls, status stays paused)
      await ctrl.handleSubmit(`$session use ${s1.code}`);
      expect(ctrl.getActiveWorkSession()?.code).toBe(s1.code);
      expect(app.workSessions.getWorkSession(s1.id).status).toBe('paused');
      expect(bridge.calls).toHaveLength(0);
      const useFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
      expect(useFeed).not.toContain(`Entered session ${s1.code}`);
      const stripText = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
      expect(stripText).toContain(s1.code);
      expect(stripText).toContain('Apply index migration');

      // 2. Sidebar Enter on paused session also inspects only (0 bridge calls)
      term.sendInput('\x12'); // focus sidebar
      term.sendInput('j'); // move from pinned MAIN onto S-1
      term.sendInput('\r'); // Enter = select_session
      await waitTick();
      expect(bridge.calls).toHaveLength(0);
      expect(app.workSessions.getWorkSession(s1.id).status).toBe('paused');

      // 3. `$session resume` actually runs a breakpoint continuation turn in background
      await ctrl.handleSubmit(`$session resume ${s1.code}`);
      await app.workSessionRunner.waitForSessions([s1.id]);
      expect(bridge.calls).toHaveLength(1);
      expect(bridge.calls[0]!.input).toContain('Apply index migration and verify query latency');
      expect(bridge.calls[0]!.systemPrompt).toContain('Resume Snapshot');
      expect(app.workSessions.getWorkSession(s1.id).status).toBe('waiting');

      // 4. `$session resume <query> :: <note>` forwards custom user guidance
      const s2 = app.workSessions.createWorkSession({
        title: 'Custom Resume Guidance',
        goal: 'Optimize cache',
        style: 'sage',
      });
      app.sessionTasks.pauseSession(s2.id, 'waiting');
      await ctrl.handleSubmit(`$session resume ${s2.code} :: 改用本地 LRU 缓存`);
      await app.workSessionRunner.waitForSessions([s2.id]);
      expect(bridge.calls).toHaveLength(2);
      expect(bridge.calls[1]!.input).toContain('改用本地 LRU 缓存');
      expect(app.workSessions.getWorkSession(s2.id).status).toBe('waiting');

      // 5. `$session resume` on an already-running background session is idempotent (attaches without double-starting)
      const bgHandle = app.workSessionRunner.dispatchTurn({
        title: 'Already Running Session',
        goal: 'HOLD_TASK',
        input: 'HOLD_TASK',
        style: 'sage',
      });
      await waitTick();
      expect(app.workSessionRunner.isRunning(bgHandle.session.id)).toBe(true);
      const callsBefore = bridge.calls.length;
      await ctrl.handleSubmit(`$session resume ${bgHandle.session.code}`);
      expect(bridge.calls).toHaveLength(callsBefore);
      expect(ctrl.getActiveWorkSession()?.code).toBe(bgHandle.session.code);

      gate.resolve('Finished held session');
      await app.workSessionRunner.waitForSessions([bgHandle.session.id]);
      expect(app.workSessions.getWorkSession(bgHandle.session.id).status).toBe('waiting');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('resumes interrupted & failed DAG tasks via Sidebar R key and Board R key without re-running completed tasks', async () => {
    const dir = await makeTempDir('orc-s26-dag-resume-');
    const executedPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      executedPrompts.push(req.input);
      return { text: '## Summary\nTask finished cleanly.' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const dagSession = app.workSessions.createWorkSession({
        title: 'DAG Resume Target',
        goal: 'Run T1 then T2',
        style: 'orchestrator',
        policy: { verificationMode: 'quick' },
      });
      const tasks = app.sessionTasks.replaceExecutableTasks(dagSession.id, [
        { key: 'T1', title: 'Setup schema', objective: 'OBJ_T1', dependsOn: [] },
        { key: 'T2', title: 'Wire handler', objective: 'OBJ_T2', dependsOn: ['T1'] },
      ]);
      // Mark T1 done and simulate crash leaving T2 in in_progress + session active
      app.store.updateSessionTask(tasks[0]!.id, { status: 'done', summary: 'Schema done' });
      app.store.updateSessionTask(tasks[1]!.id, { status: 'in_progress' });
      app.store.updateWorkSession(dagSession.id, { status: 'active' });

      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // Sidebar focus -> move to first WorkSession -> press 'r' to resume & run remaining DAG
      term.sendInput('\x12');
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('j');
      term.sendInput('r');
      await app.workSessionRunner.waitForSessions([dagSession.id]);

      expect(executedPrompts.some((p) => p.includes('OBJ_T1'))).toBe(false);
      expect(executedPrompts.some((p) => p.includes('OBJ_T2'))).toBe(true);
      expect(app.workSessions.getWorkSession(dagSession.id).status).toBe('done');
      expect(app.sessionTasks.listTasks(dagSession.id).every((t) => t.status === 'done')).toBe(true);

      // Failed DAG session resumed via Board 'r' automatically resets failed task and runs it
      const failedDag = app.workSessions.createWorkSession({
        title: 'Failed DAG Target',
        goal: 'Retry failed T1',
        style: 'orchestrator',
        policy: { verificationMode: 'quick' },
      });
      const failedTasks = app.sessionTasks.replaceExecutableTasks(failedDag.id, [
        { key: 'T1', title: 'Fix migration', objective: 'OBJ_FAILED_T1', dependsOn: [] },
      ]);
      app.store.updateSessionTask(failedTasks[0]!.id, { status: 'failed', error: 'timeout' });
      app.store.updateWorkSession(failedDag.id, { status: 'failed' });

      await ctrl.handleSubmit('$board sessions');
      expect(capturedBoard).toBeDefined();
      const boardText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(boardText).toContain('Enter open');
      expect(boardText).toContain('r resume');
      expect(boardText).toContain('a archive');
      expect(boardText).not.toContain('x rm');
      expect(boardText).not.toContain('x abort');

      // Select failedDag (sorts above done dagSession)
      capturedBoard!.handleInput('r');
      await app.workSessionRunner.waitForSessions([failedDag.id]);
      expect(executedPrompts.some((p) => p.includes('OBJ_FAILED_T1'))).toBe(true);
      expect(app.workSessions.getWorkSession(failedDag.id).status).toBe('done');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('converges $session autocomplete (archive/run/resume/pause, hiding rm/abort) and supports $session run [query] [--bg]', async () => {
    const dir = await makeTempDir('orc-s26-p1-commands-');
    const bridge = new FakeBridge(async (req) => ({ text: `Executed: ${req.input.slice(0, 40)}` }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const s1 = app.workSessions.createWorkSession({
        title: 'Background Run Session',
        goal: 'Run me via $session run --bg',
        style: 'sage',
      });
      const s2 = app.workSessions.createWorkSession({
        title: 'Foreground Run Session',
        goal: 'Run me via $session run',
        style: 'sage',
      });

      const term = new MemoryTerminal(128, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      // 1. `$session ` autocomplete exposes `archive`, `archives`, `unarchive`, `resume`, `pause`, `run` and hides direct delete (`rm`/`abort`)
      for (const ch of '$session ') term.sendInput(ch);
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

      // Even when filtering `$session ab`, `abort` does NOT appear as a subcommand in menu
      for (const ch of '$session ab') term.sendInput(ch);
      await waitTick();
      const abMenu = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(abMenu).not.toMatch(/\babort\b/u);
      ctrl.composer.editor.setText('');

      // 2. `$session run <query> --bg` starts session in background even when not focused
      await ctrl.handleSubmit(`$session run ${s1.code} --bg`);
      await app.workSessionRunner.waitForSessions([s1.id]);
      expect(app.workSessions.getWorkSession(s1.id).status).toBe('done');

      // 3. `$session run <query>` runs session in foreground
      await ctrl.handleSubmit(`$session run ${s2.code}`);
      expect(app.workSessions.getWorkSession(s2.id).status).toBe('done');

      // 4. Both `$session rm` and `$session abort` are blocked in TUI (safe archive-only deletion in 3.Archive)
      const s3 = app.workSessions.createWorkSession({ title: 'Guarded rm target', goal: 'x', style: 'sage' });
      const s4 = app.workSessions.createWorkSession({ title: 'Guarded abort target', goal: 'y', style: 'sage' });
      await ctrl.handleSubmit(`$session rm ${s3.code}`);
      expect(app.store.getWorkSessionByRef(s3.code)).toBeDefined();
      await ctrl.handleSubmit(`$session abort ${s4.code}`);
      expect(app.store.getWorkSessionByRef(s4.code)).toBeDefined();

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('aligns CLI (pause/resume/status/rm/prune --failed) and Plain REPL (pause/resume/run/new --style/rm)', async () => {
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

      await cli.parseAsync(['node', 'orc', 'session', 'new', 'CLI Resume Flow', '--style', 'sage', '--json']);
      stdoutChunks.length = 0;

      // `orc session pause`
      await cli.parseAsync(['node', 'orc', 'session', 'pause', 'CLI Resume', '--reason', 'lunch break', '--json']);
      const pauseJson = JSON.parse(stdoutChunks.join('')) as {
        session: { code: string; status: string };
        checkpoint?: { version: number };
      };
      expect(pauseJson.session.code).toBe('S-1');
      expect(pauseJson.session.status).toBe('paused');
      expect(pauseJson.checkpoint?.version).toBeGreaterThanOrEqual(1);

      // Snapshot-only inspection does not invoke bridge
      const inspectApp = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
      try {
        const snap = inspectApp.checkpoints.buildResumeSnapshot('S-1');
        expect(snap.session.status).toBe('paused');
        expect(bridgeCalls).toHaveLength(0);
      } finally {
        await inspectApp.close();
      }

      // `orc session resume` auto-runs a turn -> lands in waiting (turn end != session done), then explicit complete finishes it
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'resume', 'S-1', '--json']);
      const resumedJson = JSON.parse(stdoutChunks.join('')) as {
        snapshot: { session: { code: string } };
        session: { status: string };
      };
      expect(resumedJson.snapshot.session.code).toBe('S-1');
      expect(resumedJson.session.status).toBe('waiting');
      expect(bridgeCalls).toHaveLength(1);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'complete', 'S-1', '--json']);
      expect((JSON.parse(stdoutChunks.join('')) as { status: string }).status).toBe('done');

      // `orc session resume` on a paused DAG session runs remaining executable tasks without re-running completed ones
      stdoutChunks.length = 0;
      const seedApp = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
      const dagCliSession = seedApp.workSessions.createWorkSession({
        title: 'CLI DAG Resume',
        goal: 'Complete remaining DAG task',
        style: 'orchestrator',
        policy: { verificationMode: 'quick' },
      });
      const dagCliTasks = seedApp.sessionTasks.replaceExecutableTasks(dagCliSession.id, [
        { key: 'T1', title: 'Done step', objective: 'CLI_T1', dependsOn: [] },
        { key: 'T2', title: 'Pending step', objective: 'CLI_T2', dependsOn: ['T1'] },
      ]);
      seedApp.store.updateSessionTask(dagCliTasks[0]!.id, { status: 'done', summary: 'T1 done' });
      seedApp.store.updateSessionTask(dagCliTasks[1]!.id, { status: 'in_progress' });
      seedApp.store.updateWorkSession(dagCliSession.id, { status: 'active' });
      await seedApp.close();

      await cli.parseAsync(['node', 'orc', 'session', 'resume', dagCliSession.code, '--json']);
      const dagResumedJson = JSON.parse(stdoutChunks.join('')) as {
        session: { status: string };
      };
      expect(dagResumedJson.session.status).toBe('done');
      expect(bridgeCalls.some((c) => c.includes('CLI_T1'))).toBe(false);
      expect(bridgeCalls.some((c) => c.includes('CLI_T2'))).toBe(true);

      // `orc session status` alias for `transition` + `orc session prune --failed`
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'new', 'Failed Prune Target', '--style', 'sage', '--json']);
      const failedCode = (JSON.parse(stdoutChunks.join('')) as { code: string }).code;
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'status', failedCode, 'failed', '--json']);
      const failedJson = JSON.parse(stdoutChunks.join('')) as { session: { status: string } };
      expect(failedJson.session.status).toBe('failed');

      // Archive all 3 closed/failed sessions before pruning (anti-misdelete guard)
      for (const code of ['S-1', dagCliSession.code, failedCode]) {
        stdoutChunks.length = 0;
        await cli.parseAsync(['node', 'orc', 'session', 'archive', code, '--json']);
      }

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'prune', '--failed', '--json']);
      const pruneJson = JSON.parse(stdoutChunks.join('')) as { deleted: Array<{ code: string }> };
      expect(pruneJson.deleted.map((s) => s.code).sort()).toEqual(['S-1', dagCliSession.code, failedCode].sort());

      // `orc session rm` primary + `del` alias (requires archive first)
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'new', 'Remove Primary', '--style', 'sage', '--json']);
      const rmPrimaryCode = (JSON.parse(stdoutChunks.join('')) as { code: string }).code;
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'new', 'Remove Alias Del', '--style', 'sage', '--json']);
      const rmAliasCode = (JSON.parse(stdoutChunks.join('')) as { code: string }).code;
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'archive', 'Remove Primary', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'rm', rmPrimaryCode, '--yes', '--json']);
      expect((JSON.parse(stdoutChunks.join('')) as { session: { code: string } }).session.code).toBe(rmPrimaryCode);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'archive', 'Alias Del', '--json']);
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'del', rmAliasCode, '--yes', '--json']);
      expect((JSON.parse(stdoutChunks.join('')) as { session: { code: string } }).session.code).toBe(rmAliasCode);
    } finally {
      process.stdout.write = origWrite;
    }

    // 2. Plain REPL parity (`$session new --style`, `$session pause`, `$session resume`, `$session run`, `$session rm`)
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
        input.write('$session new --style sage REPL Resume Target :: test pause and resume\n');
        await waitTick(40);
        input.write('$session pause wait a second\n');
        await waitTick(40);
        input.write('$session resume\n');
        await waitTick(80);
        input.write('$session new --style sage REPL Execute Alpha :: run directly\n');
        await waitTick(40);
        input.write('$session run\n');
        await waitTick(80);
        input.write('$session archive Alpha\n');
        await waitTick(40);
        input.write('y\n');
        await waitTick(40);
        input.write('$session rm S-2\n');
        await waitTick(40);
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const plain = stripAnsi(replOut.join(''));
      expect(plain).toContain('Paused session S-1');
      expect(plain).toContain('Resumed S-1 -> waiting');
      expect(plain).toContain('Session S-2 finished with status: done');
      expect(plain).toContain('Deleted session S-2');
      expect(app.workSessions.getWorkSession('S-1').status).toBe('waiting');
      expect(app.store.getWorkSessionByRef('S-2')).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

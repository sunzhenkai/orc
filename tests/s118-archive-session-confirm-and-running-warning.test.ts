import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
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
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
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
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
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

describe('S-118: Archive Session Confirmation & Running-Session Warning Guard', () => {
  it('requires confirmation before archiving idle sessions across Sidebar, Composer, and Mission Board, and preserves session on cancel', async () => {
    const dir = await makeTempDir('orc-s118-idle-confirm-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const s1 = app.workSessions.createWorkSession({ title: 'Idle One', goal: 'One', style: 'sage' });
      const s2 = app.workSessions.createWorkSession({ title: 'Idle Two', goal: 'Two', style: 'sage' });
      const s3 = app.workSessions.createWorkSession({ title: 'Idle Three', goal: 'Three', style: 'sage' });

      const term = new MemoryTerminal(132, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // 1. Composer `$session archive S-1`: opens non-danger confirm dialog, Esc cancels without archiving, Ctrl+C does NOT dismiss
      await ctrl.handleSubmit(`$session archive ${s1.code}`);
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      const dlg1 = ctrl.getArchiveConfirmDialog()!;
      expect(dlg1.isDanger()).toBe(false);
      expect(dlg1.getSelectedOption()).toBe('confirm');
      for (const w of [60, 96]) {
        const rendered = dlg1.render(w);
        for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(w);
      }
      // Ctrl+C must not close the overlay (S-115 contract)
      term.sendInput('\x03');
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      // Esc cancels cleanly
      term.sendInput('\x1b');
      expect(ctrl.isArchiveConfirmOpen()).toBe(false);
      expect(app.workSessions.getWorkSession(s1.code).archivedAt).toBeUndefined();

      // Confirm via Enter archives idle session cleanly
      await ctrl.handleSubmit(`$session archive ${s1.code} done`);
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      term.sendInput('\r');
      expect(ctrl.isArchiveConfirmOpen()).toBe(false);
      expect(app.workSessions.getWorkSession(s1.code).archivedAt).toBeDefined();

      // 2. Sidebar `a`: opens confirm dialog; `n` cancels and restores sidebar focus; `a` + `y` confirms
      term.sendInput('\x12'); // Ctrl+R focus sidebar
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('j'); // select first remaining session
      const sidebarCode = ctrl.taskSidebar.getSelectedSession()!.session.code;
      term.sendInput('a');
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      expect(app.workSessions.getWorkSession(sidebarCode).archivedAt).toBeUndefined();
      term.sendInput('n');
      expect(ctrl.isArchiveConfirmOpen()).toBe(false);
      expect(app.workSessions.getWorkSession(sidebarCode).archivedAt).toBeUndefined();
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('a');
      term.sendInput('y');
      expect(app.workSessions.getWorkSession(sidebarCode).archivedAt).toBeDefined();

      // 3. Mission Board `1.Sessions`: `a` arms inline confirmation, `n` cancels keeping board open, `a` + Enter confirms
      await ctrl.handleSubmit('$board sessions');
      expect(capturedBoard).toBeDefined();
      const boardCode = s2.code === sidebarCode ? s3.code : s2.code;
      expect(app.workSessions.getWorkSession(boardCode).archivedAt).toBeUndefined();
      capturedBoard!.handleInput('a');
      expect(capturedBoard!.getConfirmArchiveCode()).toBe(boardCode);
      const confirmRender = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(confirmRender).toContain(boardCode);
      expect(app.workSessions.getWorkSession(boardCode).archivedAt).toBeUndefined();
      capturedBoard!.handleInput('n');
      expect(capturedBoard!.getConfirmArchiveCode()).toBeUndefined();
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(app.workSessions.getWorkSession(boardCode).archivedAt).toBeUndefined();
      capturedBoard!.handleInput('a');
      capturedBoard!.handleInput('\r');
      expect(app.workSessions.getWorkSession(boardCode).archivedAt).toBeDefined();
      capturedBoard!.handleInput('\x1b');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('warns prominently and defaults to Cancel when archiving a RUNNING session across Composer, Sidebar, Board, and Inbox', async () => {
    const dir = await makeTempDir('orc-s118-running-warn-');
    const runGate = new Deferred<string>();
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('HOLD_RUNNING_SESSION')) {
        const text = await runGate.promise;
        return { text };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('personal');
      const handle = app.workSessionRunner.dispatchTurn({
        title: '长耗时运行会话',
        goal: 'HOLD_RUNNING_SESSION',
        input: 'HOLD_RUNNING_SESSION',
        style: 'sage',
      });
      await waitFor(() => app.workSessionRunner.isRunning(handle.session.id));
      const code = handle.session.code;

      const term = new MemoryTerminal(132, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      let capturedBoard: BoardOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof BoardOverlayComponent) capturedBoard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      // 1. Composer `$session archive S-1` on RUNNING session -> danger dialog, warning banner, DEFAULT = Cancel!
      await ctrl.handleSubmit(`$session archive ${code}`);
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      const dlg = ctrl.getArchiveConfirmDialog()!;
      expect(dlg.isDanger()).toBe(true);
      expect(dlg.getSelectedOption()).toBe('cancel');
      const dlgText = stripAnsi(dlg.render(92).join('\n'));
      expect(dlgText).toContain('⚠');
      expect(dlgText).toContain(code);
      // Pressing Enter while Cancel is focused MUST NOT archive the running session!
      term.sendInput('\r');
      expect(ctrl.isArchiveConfirmOpen()).toBe(false);
      expect(app.workSessionRunner.isRunning(handle.session.id)).toBe(true);
      expect(app.workSessions.getWorkSession(code).archivedAt).toBeUndefined();

      // 2. Mission Board `1.Sessions` on RUNNING session -> red warning banner, Enter cancels (does NOT archive), only `y` confirms
      await ctrl.handleSubmit('$board sessions');
      expect(capturedBoard).toBeDefined();
      capturedBoard!.handleInput('a');
      expect(capturedBoard!.getConfirmArchiveCode()).toBe(code);
      const boardWarnText = stripAnsi(capturedBoard!.render(110).join('\n'));
      expect(boardWarnText).toContain('⚠');
      expect(boardWarnText).toContain(code);
      // Accidental Enter on running session MUST NOT archive!
      capturedBoard!.handleInput('\r');
      expect(capturedBoard!.getConfirmArchiveCode()).toBeUndefined();
      expect(app.workSessionRunner.isRunning(handle.session.id)).toBe(true);
      expect(app.workSessions.getWorkSession(code).archivedAt).toBeUndefined();
      capturedBoard!.handleInput('\x1b');

      // 3. Session Inbox (`Ctrl+N`) archiving a RUNNING session -> red warning banner, Enter cancels, `y` confirms!
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: handle.session.id,
        workSessionStatus: 'active',
        outcome: 'awaiting_action',
        headline: '运行中会话汇报',
        summaryMarkdown: '正在运行中的会话',
        summarySource: 'heuristic',
      });
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inbox = ctrl.getInboxOverlay()!;
      for (const ch of '$archive') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => Boolean(inbox.getPendingArchiveConfirm()));
      expect(inbox.getPendingArchiveConfirm()?.isRunning).toBe(true);
      const inboxWarnText = stripAnsi(inbox.render(110).join('\n'));
      expect(inboxWarnText).toContain('⚠');
      expect(inboxWarnText).toContain(code);
      // Accidental Enter cancels instead of killing the running session!
      term.sendInput('\r');
      expect(inbox.getPendingArchiveConfirm()).toBeUndefined();
      expect(app.workSessionRunner.isRunning(handle.session.id)).toBe(true);
      expect(app.workSessions.getWorkSession(code).archivedAt).toBeUndefined();

      // Explicit `$archive` + `y` confirms and pauses + archives cleanly
      for (const ch of '$archive 强制归档') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => inbox.getPendingArchiveConfirm()?.isRunning === true);
      term.sendInput('y');
      await waitFor(() => Boolean(app.store.getWorkSessionByRef(code)?.archivedAt));
      expect(app.workSessionRunner.isRunning(handle.session.id)).toBe(false);
      expect(app.workSessions.getWorkSession(code).status).toBe('paused');

      runGate.resolve('late output');
      await handle.promise.catch(() => {});
      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('restores an interrupted ApprovalCard cleanly if the user cancels the archive confirmation dialog', async () => {
    const dir = await makeTempDir('orc-s118-approval-restore-');
    const gate = new Deferred<string>();
    let asked = false;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.onAskPermission) {
        asked = true;
        await req.onAskPermission(
          {
            requestId: 'req_1',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'echo hi',
            input: { command: 'echo hi' },
          },
          'execute',
        );
        return { text: await gate.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      let lastCard: ApprovalCardComponent | undefined;
      let approvalOverlayShows = 0;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) {
          lastCard = comp;
          approvalOverlayShows += 1;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      await ctrl.handleSubmit('Run echo hi');
      await waitFor(() => asked && approvalOverlayShows === 1);
      expect(lastCard).toBeDefined();

      // Trigger archive confirmation for S-1 (running + waiting approval), then press Esc to cancel
      await ctrl.handleSubmit('$session archive S-1');
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      expect(ctrl.getArchiveConfirmDialog()?.isDanger()).toBe(true);
      term.sendInput('\x1b');

      // ApprovalCard MUST be restored immediately so user is never deadlocked!
      expect(ctrl.isArchiveConfirmOpen()).toBe(false);
      expect(approvalOverlayShows).toBe(2);
      expect(ctrl.getPendingApprovalCount()).toBe(1);

      // Now allow approval and finish cleanly
      term.sendInput('y');
      gate.resolve('done');
      await app.workSessionRunner.waitForSessions(['S-1']);
      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('guards running sessions in Plain REPL (with warning + confirmation) and CLI non-TTY (--yes required for running sessions)', async () => {
    const dir = await makeTempDir('orc-s118-repl-cli-');
    const dbPath = path.join(dir, 'orc.db');
    const gate = new Deferred<string>();
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('HOLD_REPL_RUN')) {
        return { text: await gate.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvider(app);
      const runHandle = app.workSessionRunner.dispatchTurn({
        title: 'REPL 运行中任务',
        goal: 'HOLD_REPL_RUN',
        input: 'HOLD_REPL_RUN',
        style: 'sage',
      });
      await waitFor(() => app.workSessionRunner.isRunning(runHandle.session.id));
      const code = runHandle.session.code;

      // 1. CLI non-TTY / JSON archiving a running session (detected via active lease) MUST reject without --yes
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() }));
      cli.exitOverride();
      await expect(
        cli.parseAsync(['node', 'orc', 'session', 'archive', code, '--json']),
      ).rejects.toThrow(/--yes/u);
      expect(app.store.getWorkSessionByRef(code)?.archivedAt).toBeUndefined();

      // 2. Plain REPL: warning shown on running session; answering 'n' cancels; answering 'y' confirms & archives
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      const sendLine = async (line: string, delayMs = 30) => {
        input.write(`${line}\n`);
        await new Promise((r) => setTimeout(r, delayMs));
      };

      try {
        const replPromise = startChatRepl(app, { cwd: dir, input, output });
        await new Promise((r) => setTimeout(r, 30));
        await sendLine(`$session archive ${code}`);
        await sendLine('n');
        expect(app.workSessionRunner.isRunning(runHandle.session.id)).toBe(true);
        expect(app.store.getWorkSessionByRef(code)?.archivedAt).toBeUndefined();

        await sendLine(`$session archive ${code}`);
        await sendLine('y');
        await sendLine('$exit');
        await replPromise;
      } finally {
        process.stdout.write = origWrite;
      }

      const plainOut = stripAnsi(chunks.join(''));
      expect(plainOut).toContain('⚠');
      expect(app.workSessionRunner.isRunning(runHandle.session.id)).toBe(false);
      expect(app.store.getWorkSessionByRef(code)?.archivedAt).toBeDefined();

      gate.resolve('done');
      await runHandle.promise.catch(() => {});
    } finally {
      await app.close();
    }
  });
});

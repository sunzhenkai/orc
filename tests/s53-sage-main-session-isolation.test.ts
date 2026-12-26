import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPermissionHandler,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import type { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { isSafeReadOnlyShellCommand } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function addTestProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 53: Main Session Isolation, Read-Only Shell Escalation Guard & Background WorkSession Handoff', () => {
  it('intercepts workspace writes in Main and auto-offloads into a WorkSession while allowing safe read-only shell commands in Main', async () => {
    // 1. Safe readonly shell classification vs mutating shells
    for (const cmd of ['rg -n "overflow-x" src/', 'git diff HEAD~1', 'git status', 'ls -la src/']) {
      expect(isSafeReadOnlyShellCommand(cmd), cmd).toBe(true);
    }
    for (const cmd of ['pnpm test', 'sed -i s/a/b/ file.ts', 'echo hi > out.txt', 'rm -f a.txt']) {
      expect(isSafeReadOnlyShellCommand(cmd), cmd).toBe(false);
    }

    // 2. Main pre-execution write guard offloads write attempts into an auto-created WorkSession
    const dir = await makeTempDir('orc-s53-offload-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.mainReadonlyGuard) {
        const permHandler = buildPermissionHandler({
          mode: 'auto',
          mainReadonlyGuard: req.mainReadonlyGuard,
          ...(req.toolTierResolver ? { toolTierResolver: req.toolTierResolver } : {}),
        });
        // Safe readonly shell is allowed in Main without triggering offload
        const roDecision = await permHandler(
          {
            requestId: 'ro_1',
            toolName: 'run_command',
            toolKind: 'execute',
            input: { command: 'git status' },
          },
          req.signal ?? new AbortController().signal,
        );
        expect(roDecision.outcome).toBe('allow');
        expect(req.signal?.aborted).toBe(false);

        // Mutating file edit triggers pre-execution offload and aborts the Main turn
        const writeDecision = await permHandler(
          {
            requestId: 'wr_1',
            toolName: 'edit_file',
            toolKind: 'edit',
            input: { path: 'src/layout.css' },
          },
          req.signal ?? new AbortController().signal,
        );
        expect(writeDecision.outcome).toBe('deny');
        expect(writeDecision.reason).toBe('main_session_offload_triggered');
        expect(req.signal?.aborted).toBe(true);
        throw new Error('Aborted for offload');
      }
      return { text: '已在隔离 WorkSession 中完成宽度调整。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      addTestProvider(app);
      const mainSes = app.chat.getOrCreateMainSession('personal', dir);
      const handle = app.mainRunner.dispatchTurn({
        domainSlug: 'personal',
        sessionId: mainSes.id,
        cwd: dir,
        input: '调整星门笔记宽度避免横向滚动',
        permissionMode: 'auto',
      });
      const mainRes = await handle.promise;
      expect(mainRes.outcome).toBe('offloaded');
      expect(mainRes.offloadReason).toBe('workspace_write_attempt');
      expect(mainRes.offloadedWorkSession).toBeDefined();
      expect(mainRes.offloadedWorkSession!.autoCreated).toBe(true);

      await app.workSessionRunner.waitForSessions([mainRes.offloadedWorkSession!.id]);
      const ws = app.workSessions.getWorkSession(mainRes.offloadedWorkSession!.id);
      expect(ws.policy.style).toBe('sage');
    } finally {
      await app.close();
    }
  });

  it('does not treat read-only shell commands as mutating workspace tools in Main or clear phaseGate in a gated WorkSession', async () => {
    const dir = await makeTempDir('orc-s53-ro-shell-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'r_ro',
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_rg',
        toolName: 'run_command',
        title: 'rg -n "overflow-x" src/',
        input: { command: 'rg -n "overflow-x" src/' },
      });
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'r_ro',
        sequence: 2,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_diff',
        toolName: 'run_command',
        title: 'git diff HEAD~1',
        input: { CommandLine: 'git diff HEAD~1' },
      });
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'r_ro',
        sequence: 3,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_status',
        toolName: 'run_command',
        title: 'git status',
      });
      return { text: '只读查证完成。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      addTestProvider(app);
      const mainSes = app.chat.getOrCreateMainSession('personal', dir);

      // 1. Main-session Q&A running 3 read-only shell commands (<= maxReadonlySteps=5) stays in Main without spawning a WorkSession
      const mainRes = await app.mainRunner.dispatchTurn({
        domainSlug: 'personal',
        sessionId: mainSes.id,
        cwd: dir,
        input: '解释一下布局约束是怎么写的？',
      }).promise;
      expect(mainRes.outcome).toBe('completed');
      expect(mainRes.offloadedWorkSession).toBeUndefined();
      expect(app.workSessions.listWorkSessions('personal')).toHaveLength(0);

      // 2. Inside a plan-gated WorkSession, read-only shell commands keep phaseGate='plan_approval' intact
      const gatedWs = app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Investigate layout overflow',
        goal: 'Check overflow width',
        cwd: dir,
        preset: 'epic',
      });

      await app.chat.sendMessage({
        sessionId: gatedWs.transcriptSessionId,
        agentMode: 'work_session',
        workSessionId: gatedWs.id,
        sessionCode: gatedWs.code,
        input: '先只读查一下相关 CSS',
      });
      const reloaded = app.store.getWorkSessionById(gatedWs.id)!;
      expect(reloaded.status).toBe('active');
      expect(reloaded.policy.phaseGate).toBe('plan_approval');
    } finally {
      await app.close();
    }
  });

  it('runs multiple Sage WorkSessions concurrently without blocking Main, surfaces real SessionHandoff notifications, and preserves isolated transcripts', async () => {
    const dir = await makeTempDir('orc-s53-concurrent-sage-');
    const ws1Gate = new Deferred<string>();
    const ws2Gate = new Deferred<string>();
    const seenSessionIdsByPrompt: Array<{ input: string; sessionId: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenSessionIdsByPrompt.push({ input: req.input, sessionId: req.sessionId });
      if (req.input.includes('星门笔记的目录展开/折叠自动调整')) {
        return { text: await ws1Gate.promise };
      }
      if (req.input.includes('并发第二个 Sage 会话')) {
        return { text: await ws2Gate.promise };
      }
      return { text: '主会话正常应答。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      addTestProvider(app);
      const term = new MemoryTerminal(124, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      await ctrl.handleSubmit('$main style sage');

      // 1. Dispatch Sage WorkSession 1 in background -> Main remains completely free
      await ctrl.handleSubmit(
        '$bg --style sage 星门笔记布局 :: hela app : 星门笔记的目录展开/折叠自动调整显示内容区域宽度，现在展开目录有内容需要水平滚动',
      );
      const ws1 = app.workSessions.getWorkSession('S-1');
      await waitFor(() => app.workSessionRunner.isRunning(ws1.id));
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // 2. Non-blocking: dispatch a second concurrent Sage WorkSession while S-1 is still running!
      await ctrl.handleSubmit('$bg --style sage 第二个会话 :: 并发第二个 Sage 会话');
      const ws2 = app.workSessions.getWorkSession('S-2');
      await waitFor(() => app.workSessionRunner.isRunning(ws2.id));
      expect(app.workSessionRunner.getRunningCount()).toBe(2);

      // 3. Main Q&A still runs concurrently while both WorkSessions are active!
      await ctrl.handleSubmit('快速问一下主会话是否阻塞？');
      await waitFor(() => !ctrl!.isMainRunning());

      // 4. Enter S-2 while S-1 finishes -> real SessionHandoff notification arrives without blocking!
      await ctrl.handleSubmit(`$session use ${ws2.code}`);
      ws1Gate.resolve('已完成星门笔记布局摸底并修复容器宽度。');
      await app.workSessionRunner.waitForSessions([ws1.id]);
      await waitFor(() => app.notifications.getPendingCount('personal') >= 1);
      expect(
        app.notifications
          .listAllPending({ domainSlug: 'personal' })
          .some((handoff) => handoff.workSessionId === ws1.id),
      ).toBe(true);

      // 5. Finish S-2 cleanly and confirm isolated transcriptSessionIds
      ws2Gate.resolve('第二个 Sage 会话已完成。');
      await app.workSessionRunner.waitForSessions([ws2.id]);

      expect(
        seenSessionIdsByPrompt.some(
          (entry) =>
            entry.input.includes('星门笔记') && entry.sessionId === ws1.transcriptSessionId,
        ),
      ).toBe(true);
      expect(
        seenSessionIdsByPrompt.some(
          (entry) =>
            entry.input.includes('并发第二个') && entry.sessionId === ws2.transcriptSessionId,
        ),
      ).toBe(true);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('supports explicit session_create + session_dispatch from Main and prevents ACP IPC session_create from hijacking focus', async () => {
    const dir = await makeTempDir('orc-s53-create-main-');
    const mainSessionIdBox = { id: '' };

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ctx = {
        runId: 'r_create',
        sessionId: req.sessionId,
        signal: req.signal ?? new AbortController().signal,
      };

      if (req.input.includes('probe_gamma_3') && req.sessionId === mainSessionIdBox.id) {
        const createRes = await tools.get('session_create')!.execute(
          { title: 'Created And Dispatched', goal: 'Properly dispatched' },
          ctx,
        );
        const created = JSON.parse(createRes.content) as { code: string };
        const dispatchRes = await tools.get('session_dispatch')!.execute(
          { sessionRef: created.code, prompt: 'Run properly in background' },
          ctx,
        );
        expect(JSON.parse(dispatchRes.content).dispatched).toBe(true);
        expect(req.signal?.aborted).toBe(false);
        return { text: `已派发后台工作会话 ${created.code}。` };
      }

      return { text: '后台工作会话完成。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      addTestProvider(app);
      const term = new MemoryTerminal(124, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();
      await ctrl.handleSubmit('$main style sage');
      const mainSes = app.chat.getOrCreateMainSession('personal', dir);
      mainSessionIdBox.id = mainSes.id;

      await ctrl.handleSubmit('probe_gamma_3');
      await waitFor(() => !ctrl!.isMainRunning());
      const wsC = app.workSessions
        .listWorkSessions('personal')
        .find((s) => s.title === 'Created And Dispatched')!;
      expect(wsC).toBeDefined();
      await app.workSessionRunner.waitForSessions([wsC.id]);
      expect(app.store.getWorkSessionById(wsC.id)?.policy.style).toBe('sage');

      // On Main deck, calling ACP MCP IPC session_create (no workSession headers) must NOT hijack focus
      term.sendInput('\x18');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      const ensureIpc = (ctrl as unknown as { ensureIpcServer: () => Promise<OrcIpcServer> })
        .ensureIpcServer;
      const ipc = await ensureIpc.call(ctrl);
      const ipcResp = await fetch(`${ipc.url}/tools/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ipc.token}`,
        },
        body: JSON.stringify({
          name: 'session_create',
          arguments: { title: 'IPC Main Deck Session', goal: 'Created via ACP MCP on main deck' },
        }),
      });
      expect(ipcResp.status).toBe(200);
      const ipcJson = (await ipcResp.json()) as { ok: boolean; result: { content: string } };
      const ipcPayload = JSON.parse(ipcJson.result.content) as {
        code: string;
        policy: { style: string };
      };
      expect(ipcPayload.code).toMatch(/^S-\d+$/u);
      expect(ipcPayload.policy.style).toBe('sage');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(app.store.getSession(mainSes.id)?.workSessionId).toBeUndefined();
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('builds distinct Main Command Deck prompt vs isolated WorkSession Sage prompt', async () => {
    const dir = await makeTempDir('orc-s53-sage-prompt-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const domain = app.domains.resolve('personal');
      const mainBundle = app.plugins.resolve({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_main',
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(mainBundle.systemPrompt).toContain('Main Command Deck');
      expect(mainBundle.systemPrompt).toContain('strictly read-only');
      expect(mainBundle.systemPrompt).toContain('session_dispatch');

      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Sage Session',
        goal: 'Run isolated Sage WorkSession',
        cwd: dir,
        style: 'sage',
      });
      const wsBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(wsBundle.systemPrompt).not.toContain('Main Command Deck');
      expect(wsBundle.systemPrompt).toContain('WorkSession');
      expect(wsBundle.systemPrompt).toContain('Sage Style Guidelines');
      expect(wsBundle.systemPrompt).toContain('session_record_wrapup');
      expect(wsBundle.systemPrompt).toContain('Sage Context Snapshot');
    } finally {
      await app.close();
    }
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import type { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { assessOrchestratorInput } from '../src/domain/types.js';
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 53: Sage Main Session Isolation, Read-Only Shell Escalation Guard & Background Handoff', () => {
  it('routes Chinese adjustment/hide/UI-tweak task prompts to background dispatch while keeping Q&A, quoted critiques, and short autoCreate bounds intact', () => {
    for (const prompt of [
      'hela app : 星门笔记的目录展开/折叠自动调整显示内容区域宽度，现在展开目录有内容需要水平滚动',
      'orc : tasks 侧边栏再宽一点',
      '主会话不展示这些工具调用日志',
      '隐藏主会话里的工具调用明细',
      '去掉侧边栏冗余边框',
      'Hide tool logs in Sage main session',
      'Adjust note content width when outline toggles',
    ]) {
      const res = assessOrchestratorInput(prompt);
      expect(res.shouldDispatchBackground, prompt).toBe(true);
      expect(res.classification, prompt).not.toBe('conversation');
    }

    // Preserve s21 headless contract for short config edit (`shouldAutoCreate: false`, TUI bg: true)
    const shortConfigEdit = assessOrchestratorInput('改下超时配置');
    expect(shortConfigEdit.shouldAutoCreate).toBe(false);
    expect(shortConfigEdit.shouldDispatchBackground).toBe(true);

    // Pure Q&A, greetings, pending task references stay in main session
    for (const prompt of [
      '你好',
      '继续',
      '解释一下 SQLite WAL 模式在这个项目里起什么作用？',
      '为什么这个字体看起来大一点？',
      '列出当前项目所有的插件',
      'What is WAL mode in SQLite?',
    ]) {
      const res = assessOrchestratorInput(prompt);
      expect(res.shouldDispatchBackground, prompt).toBe(false);
      expect(res.classification, prompt).toBe('conversation');
    }

    const pendingRef = assessOrchestratorInput('让 P-2 选 1', { pendingTaskCodes: ['P-2'] });
    expect(pendingRef.shouldDispatchBackground).toBe(false);
  });

  it('does not treat read-only shell commands as mutating workspace tools or skip Sage exploring status', async () => {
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
      const domain = app.domains.resolve('personal');
      const sageSes = app.chat.getOrCreateSageSession(domain, dir);

      // 1. Main-session Q&A running 3 read-only shell commands must NOT falsely auto-escalate into a task
      const qaRes = await app.chat.sendMessage({
        sessionId: sageSes.id,
        agentMode: 'sage',
        input: '解释一下布局约束是怎么写的？',
      });
      expect(qaRes.autoCreatedTask).toBeUndefined();
      expect(app.planner.listTasks('personal')).toHaveLength(0);

      // 2. Inside a Sage task in `exploring`, read-only shell commands must keep status at `exploring` (NOT jump to `running`)
      const sageTask = app.planner.createTask({
        domainSlug: 'personal',
        title: 'Investigate layout overflow',
        problem: 'Check overflow width',
        cwd: dir,
        tier: 'simple',
        policy: { workflow: 'sage', requireExplore: true },
      });
      app.planner.transitionTask(sageTask.id, 'exploring', { reason: 'Start exploring', actor: 'orchestrator' });

      await app.chat.sendMessage({
        sessionId: sageTask.orchestratorSessionId,
        agentMode: 'sage',
        activeTaskId: sageTask.id,
        activeTaskCode: sageTask.code,
        input: '先只读查一下相关 CSS',
      });
      expect(app.store.getTaskById(sageTask.id)?.status).toBe('exploring');
    } finally {
      await app.close();
    }
  });

  it('runs Sage sessions directly and concurrently without regex hijacking or locking Ctrl+R/Ctrl+X/Ctrl+K', async () => {
    const dir = await makeTempDir('orc-s53-concurrent-sage-');
    const ses1Gate = new Deferred<string>();
    const ses2Gate = new Deferred<string>();
    const seenSessionIdsByPrompt: Array<{ input: string; sessionId: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenSessionIdsByPrompt.push({ input: req.input, sessionId: req.sessionId });
      if (req.input.includes('星门笔记的目录展开/折叠自动调整')) {
        return { text: await ses1Gate.promise };
      }
      if (req.input.includes('并发第二个 Sage 会话')) {
        return { text: await ses2Gate.promise };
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

      await ctrl.handleSubmit('$switch sage');
      const domain = app.domains.resolve('personal');
      const sageSes1 = app.chat.getOrCreateSageSession(domain, dir);

      // 1. Submit long prompt on Sage session 1 -> runs directly in Sage session (no forced regex Task creation)
      const turn1 = ctrl.handleSubmit(
        'hela app : 星门笔记的目录展开/折叠自动调整显示内容区域宽度，现在展开目录有内容需要水平滚动',
      );
      await waitFor(() => app.sessionRunner.isSessionRunning(sageSes1.id));
      expect(app.planner.listTasks('personal')).toHaveLength(0);
      expect(ctrl.getActiveTask()).toBeUndefined();

      // 2. Non-blocking: open a second concurrent Sage session while Session 1 is still streaming!
      await ctrl.handleSubmit('$new 第二个会话');
      const sageSes2 = app.chat.listSageSessions('personal').find((s) => s.id !== sageSes1.id)!;
      expect(sageSes2).toBeDefined();

      const turn2 = ctrl.handleSubmit('并发第二个 Sage 会话');
      await waitFor(() => app.sessionRunner.isSessionRunning(sageSes2.id));
      expect(app.sessionRunner.getRunningCount()).toBe(2);

      // 3. Finish Session 1 while viewing Session 2 -> global session notice arrives without blocking!
      ses1Gate.resolve('已完成星门笔记布局摸底并修复容器宽度。');
      await turn1;
      expect(app.notifications.getSessionNotice(sageSes1.id)).toBeDefined();

      // 4. Finish Session 2 cleanly
      ses2Gate.resolve('第二个 Sage 会话已完成。');
      await turn2;

      expect(
        seenSessionIdsByPrompt.some(
          (entry) =>
            entry.input.includes('星门笔记') && entry.sessionId === sageSes1.id,
        ),
      ).toBe(true);
      expect(
        seenSessionIdsByPrompt.some(
          (entry) =>
            entry.input.includes('并发第二个') && entry.sessionId === sageSes2.id,
        ),
      ).toBe(true);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('supports explicit orch_create_task + orch_dispatch_task and prevents ACP IPC orch_create_task from hijacking focus', async () => {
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
        const createRes = await tools.get('orch_create_task')!.execute(
          { title: 'Created And Dispatched', problem: 'Properly dispatched' },
          ctx,
        );
        const created = JSON.parse(createRes.content).task;
        const dispatchRes = await tools.get('orch_dispatch_task')!.execute(
          { taskRef: created.code, prompt: 'Run properly in background' },
          ctx,
        );
        expect(JSON.parse(dispatchRes.content).background).toBe(true);
        expect(req.signal?.aborted).toBe(false);
        return { text: `已派发后台任务 ${created.code}。` };
      }

      return { text: '后台任务完成。' };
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
      await ctrl.handleSubmit('$switch sage');
      const domain = app.domains.resolve('personal');
      const sageMainSes = app.chat.getOrCreateSageSession(domain, dir);
      mainSessionIdBox.id = sageMainSes.id;

      await ctrl.handleSubmit('probe_gamma_3');
      const taskC = app.planner.listTasks('personal').find((t) => t.title === 'Created And Dispatched')!;
      await app.backgroundTasks.waitForTasks([taskC.id]);
      expect(app.store.getTaskById(taskC.id)?.policy.workflow).toBe('sage');

      // Return to Sage main session, then call ACP MCP IPC orch_create_task (no task headers) -> must NOT hijack focus
      term.sendInput('\x18');
      expect(ctrl.getActiveTask()).toBeUndefined();
      const ensureIpc = (ctrl as unknown as { ensureIpcServer: () => Promise<OrcIpcServer> }).ensureIpcServer;
      const ipc = await ensureIpc.call(ctrl);
      const ipcResp = await fetch(`${ipc.url}/tools/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ipc.token}`,
        },
        body: JSON.stringify({
          name: 'orch_create_task',
          arguments: { title: 'IPC Main Deck Task', problem: 'Created via ACP MCP on main deck' },
        }),
      });
      expect(ipcResp.status).toBe(200);
      const ipcJson = (await ipcResp.json()) as { ok: boolean; result: { content: string } };
      const ipcPayload = JSON.parse(ipcJson.result.content) as {
        ok: boolean;
        task: { policy: { workflow?: string } };
        mainDeckHint?: string;
      };
      expect(ipcPayload.ok).toBe(true);
      expect(ipcPayload.task.policy.workflow).toBe('sage');
      expect(ipcPayload.mainDeckHint).toContain('orch_dispatch_task');
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(app.store.getSession(sageMainSes.id)?.taskId).toBeUndefined();
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('builds distinct agent-driven Sage prompt with autonomous session guidance and wrap-up discipline', async () => {
    const dir = await makeTempDir('orc-s53-sage-prompt-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const domain = app.domains.resolve('personal');
      const mainBundle = app.plugins.resolve({
        mode: 'sage',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_main',
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(mainBundle.systemPrompt).toContain('Agent-Driven Session Autonomy');
      expect(mainBundle.systemPrompt).toContain('orch_dispatch_task');
      expect(mainBundle.systemPrompt).toContain('orch_record_wrapup');

      const task = app.planner.createTask({
        domainSlug: domain.slug,
        title: 'Sage Task',
        problem: 'Run isolated Sage task',
        cwd: dir,
        policy: { workflow: 'sage', requireExplore: true },
      });
      const taskBundle = app.plugins.resolve({
        mode: 'sage',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: task.orchestratorSessionId,
        taskId: task.id,
        taskCode: task.code,
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(taskBundle.systemPrompt).not.toContain('You are currently on the **Sage Main Session**');
      expect(taskBundle.systemPrompt).toContain('Adaptive End-to-End Execution Loop');
      expect(taskBundle.systemPrompt).toContain('orch_dispatch_task');
    } finally {
      await app.close();
    }
  });
});

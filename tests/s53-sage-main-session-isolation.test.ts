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

  it('keeps Sage Main Session non-blocking when dispatching P-33-like prompts and cleanly hands off mid-turn escalation to background without locking Ctrl+R/Ctrl+X', async () => {
    const dir = await makeTempDir('orc-s53-handoff-');
    const p1Gate = new Deferred<string>();
    const p2Gate = new Deferred<string>();
    const mainSessionIdBox = { id: '' };
    const seenSessionIdsByPrompt: Array<{ input: string; sessionId: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenSessionIdsByPrompt.push({ input: req.input, sessionId: req.sessionId });

      // Scenario A: exact screenshot prompt -> should go straight to background on task session
      if (req.input.includes('星门笔记的目录展开/折叠自动调整')) {
        const text = await p1Gate.promise;
        return { text };
      }

      // Scenario B: ambiguous prompt that slips past intake into main session, then triggers in-turn escalation
      if (req.input.includes('opaque-escalation-probe')) {
        if (req.sessionId === mainSessionIdBox.id) {
          const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
          const ctx = {
            runId: 'r_esc',
            sessionId: req.sessionId,
            signal: req.signal ?? new AbortController().signal,
          };
          await tools.get('todo_set_tree')!.execute(
            {
              nodes: [
                { id: '1', title: '摸底布局文件', status: 'in_progress' },
                { id: '2', title: '修复溢出样式', status: 'pending' },
              ],
            },
            ctx,
          );
          // Escalation aborts the foreground signal immediately
          expect(req.signal?.aborted).toBe(true);
          throw new Error('Aborted by main-deck handoff');
        }
        const text = await p2Gate.promise;
        return { text };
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
      const sageMainSes = app.chat.getOrCreateSageSession(domain, dir);
      mainSessionIdBox.id = sageMainSes.id;

      // 1. Submit exact screenshot prompt -> dispatches immediately to background, main stays free
      await ctrl.handleSubmit(
        'hela app : 星门笔记的目录展开/折叠自动调整显示内容区域宽度，现在展开目录有内容需要水平滚动',
      );
      const p1 = app.planner.listTasks('personal')[0]!;
      expect(p1.policy.workflow).toBe('sage');
      expect(p1.policy.requireExplore).toBe(true);
      expect(p1.status).toBe('exploring');
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(app.store.getSession(sageMainSes.id)?.taskId).toBeUndefined();

      // Main session is NOT blocked: Ctrl+R -> Enter switches into P-1 cleanly, Ctrl+X returns to Sage main
      term.sendInput('\x12'); // Ctrl+R
      expect(ctrl.isTaskSidebarFocused()).toBe(true);
      term.sendInput('\r'); // Enter focused task
      expect(ctrl.getActiveTask()?.id).toBe(p1.id);
      const switchedScreen = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(switchedScreen).not.toContain('Cannot switch task while a turn is running');
      term.sendInput('\x18'); // Ctrl+X -> back to Sage Main Session
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(ctrl.getConversationMode()).toBe('sage');

      // 2. Submit ambiguous prompt that enters main session and escalates mid-turn -> cleanly hands off to background
      await ctrl.handleSubmit('opaque-escalation-probe');
      const tasksAfterEsc = app.planner.listTasks('personal');
      expect(tasksAfterEsc).toHaveLength(2);
      const p2 = tasksAfterEsc.find((t) => t.id !== p1.id)!;
      expect(p2.policy.workflow).toBe('sage');
      expect(p2.status).toBe('exploring'); // NOT 'paused'
      expect(app.backgroundTasks.isTaskRunning(p2.id)).toBe(true);
      // Main session stayed completely free and un-hijacked
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(app.store.getSession(sageMainSes.id)?.taskId).toBeUndefined();

      // Main session DB must NOT contain ugly cancel progress banner
      const mainMessages = app.chat.listMessages(sageMainSes.id);
      expect(mainMessages.some((m) => m.content.includes('[中断前进度'))).toBe(false);
      expect(mainMessages.some((m) => m.content.includes(`已将任务转入后台独立执行：${p2.code}`))).toBe(true);

      // Main feed must NOT duplicate the user prompt or show a cancelled assistant card
      const mainFeedItems = ctrl.feed.getItems();
      const userCount = mainFeedItems.filter(
        (i) => i.kind === 'user' && i.text.includes('opaque-escalation-probe'),
      ).length;
      expect(userCount).toBe(1);

      // Finish both background tasks cleanly
      p1Gate.resolve('已完成星门笔记布局只读摸底。\n- [1] (推荐) 修复容器宽度');
      p2Gate.resolve('已完成后台摸底。\n- [1] (推荐) 实施修复');
      await app.backgroundTasks.waitForTasks([p1.id, p2.id]);
      expect(app.store.getTaskById(p1.id)?.status).toBe('exploring');
      expect(app.store.getTaskById(p2.id)?.status).toBe('exploring');

      // Confirm P-2 actually executed on its isolated task session (not only main session)
      expect(
        seenSessionIdsByPrompt.some(
          (entry) =>
            entry.input.includes('opaque-escalation-probe') &&
            entry.sessionId === p2.orchestratorSessionId,
        ),
      ).toBe(true);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('prevents orch_create_task on Main Session (in-process & ACP IPC) from hijacking focus and auto-hands-off inline work without duplicating tasks', async () => {
    const dir = await makeTempDir('orc-s53-create-main-');
    const bgGate = new Deferred<string>();
    const mainSessionIdBox = { id: '' };

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
      const ctx = {
        runId: 'r_create',
        sessionId: req.sessionId,
        signal: req.signal ?? new AbortController().signal,
      };

      // Case A: agent creates task and replies briefly -> main session keeps focus
      if (req.input.includes('probe_alpha_1') && req.sessionId === mainSessionIdBox.id) {
        const res = await tools.get('orch_create_task')!.execute(
          { title: 'Standalone Created Task', problem: 'Only created, not started inline' },
          ctx,
        );
        const parsed = JSON.parse(res.content);
        expect(parsed.ok).toBe(true);
        expect(parsed.mainDeckHint).toContain('orch_dispatch_task');
        return { text: `已创建任务 ${parsed.task.code}。` };
      }

      // Case B: agent creates task AND starts reading files inline -> auto-hands-off SAME task to background
      if (req.input.includes('probe_beta_2')) {
        if (req.sessionId === mainSessionIdBox.id) {
          await tools.get('orch_create_task')!.execute(
            { title: 'Created Then Worked Inline', problem: 'Agent forgot orch_dispatch_task' },
            ctx,
          );
          await req.onEvent?.({
            type: 'tool.started',
            runId: 'r_create',
            sequence: 1,
            timestamp: new Date().toISOString(),
            toolCallId: 'tc_r1',
            toolName: 'read_file',
            title: 'a.ts',
          });
          await req.onEvent?.({
            type: 'tool.started',
            runId: 'r_create',
            sequence: 2,
            timestamp: new Date().toISOString(),
            toolCallId: 'tc_r2',
            toolName: 'read_file',
            title: 'b.ts',
          });
          expect(req.signal?.aborted).toBe(true);
          throw new Error('Aborted by main-deck handoff');
        }
        const text = await bgGate.promise;
        return { text };
      }

      // Case C: agent creates task AND properly calls orch_dispatch_task -> no double dispatch or handoff abort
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

      // Case A
      await ctrl.handleSubmit('probe_alpha_1');
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(app.store.getSession(sageMainSes.id)?.taskId).toBeUndefined();
      expect(app.planner.listTasks('personal')).toHaveLength(1);

      // Case B: inline work after orch_create_task hands off SAME task (no duplicate task)
      await ctrl.handleSubmit('probe_beta_2');
      const tasksAfterB = app.planner.listTasks('personal');
      expect(tasksAfterB).toHaveLength(2);
      const taskB = tasksAfterB.find((t) => t.title === 'Created Then Worked Inline')!;
      expect(app.backgroundTasks.isTaskRunning(taskB.id)).toBe(true);
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(app.store.getSession(sageMainSes.id)?.taskId).toBeUndefined();
      bgGate.resolve('任务 B 在后台会话完成只读摸底。');
      await app.backgroundTasks.waitForTasks([taskB.id]);

      // Case C: orch_create_task + orch_dispatch_task works cleanly without double dispatch
      await ctrl.handleSubmit('probe_gamma_3');
      expect(ctrl.getActiveTask()).toBeUndefined();
      const taskC = app.planner.listTasks('personal').find((t) => t.title === 'Created And Dispatched')!;
      await app.backgroundTasks.waitForTasks([taskC.id]);
      expect(app.store.getTaskById(taskC.id)?.policy.workflow).toBe('sage');

      // Case D: ACP MCP IPC call to orch_create_task from Main Session (no task headers) must NOT hijack focus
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

  it('separates Sage main-session dispatch prompt from task-session prompt', async () => {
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
      expect(mainBundle.systemPrompt).toContain('Main Session Dispatch Discipline');
      expect(mainBundle.systemPrompt).toContain('orch_dispatch_task');
      expect(mainBundle.systemPrompt).toContain('Never run multi-step codebase exploration');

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
      expect(taskBundle.systemPrompt).toContain('Five-Stage Adaptive Execution Loop');
      expect(taskBundle.systemPrompt).toContain('orch_dispatch_task');
    } finally {
      await app.close();
    }
  });
});

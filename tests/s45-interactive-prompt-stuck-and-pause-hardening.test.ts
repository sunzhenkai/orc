import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { AcpAgentEntry, HarnessEvent, HarnixSettings } from 'harnix';
import { ORC_NON_INTERACTIVE_ENV_DEFAULTS } from '../src/adapters/acp/acp-compat.js';
import { HarnixBridge, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createLocalWorkspaceTools } from '../src/adapters/tools/local-tools.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import {
  assessTaskHealthHeuristic,
  ORC_HEALTH_OBSERVER_MARKER,
} from '../src/app/task-health-observer.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { createOrchestratorPlugin } from '../src/plugins/orchestrator-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (err: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

class MemoryTerminal implements Terminal {
  columns = 140;
  rows = 38;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
  }
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(_data: string): void {}
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  sendInput(data: string): void {
    this.onInput?.(data);
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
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

function makeAcpEntry(id: string, overrides: Partial<AcpAgentEntry> = {}): AcpAgentEntry {
  return {
    id,
    name: id,
    command: 'echo',
    args: ['acp'],
    envPassthrough: ['PATH', 'HOME'],
    cwdPolicy: 'workspace',
    enabled: true,
    initTimeoutMs: 30_000,
    promptTimeoutMs: 0,
    idleTimeoutMs: 120_000,
    idleTimeoutAction: 'warn',
    permission: {
      mode: 'ask',
      allowRead: true,
      allowSearch: true,
      allowFetch: false,
      allowWrite: false,
      allowExecute: false,
    },
    ...overrides,
  };
}

describe('Slice 45: Interactive Prompt Stuck Detection, Diagnostic Preservation, Pause Cleanup & Non-Interactive Guardrails', () => {
  it('immediately detects PTY waitingForInput even when parent CPU ticks, preserves diagnosis across subsequent waiting_tool heartbeats, and exposes blockedChildren in orch_check_tasks', async () => {
    const homeDir = await makeTempDir('orc-s45-waiting-');
    const workDir = await makeTempDir('orc-s45-waiting-work-');
    const gate = new Deferred<void>();
    let emitEvent: ((ev: HarnessEvent) => Promise<void>) | undefined;
    let observerCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HEALTH_OBSERVER_MARKER)) {
        observerCalls += 1;
        // Simulate observer LLM failure so heuristic fallback is exercised cleanly
        throw new Error('observer llm unavailable');
      }
      emitEvent = async (ev) => {
        await req.onEvent?.(ev);
      };
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_s45_1',
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_pull_1',
        toolName: 'run_command',
        title: 'cli publish pkg && cli sync pkg && cli apply pkg --yes',
      });
      await req.onEvent?.({
        type: 'tool.updated',
        runId: 'run_s45_1',
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_pull_1',
        toolName: 'run_command',
        output: 'Plan:\n  [update] pkg-demo 1.0 -> 1.1\nApply 1 update(s)? [y/N] ',
      });
      await gate.promise;
      await req.onEvent?.({
        type: 'tool.completed',
        runId: 'run_s45_1',
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_pull_1',
        toolName: 'run_command',
        content: 'done',
        isError: false,
      });
      return { text: 'all done' };
    });

    const app = createOrcApp({ homeDir, bridge, healthInspectCooldownMs: 60_000 });
    try {
      seedProvider(app);
      const domain = app.domains.create({ slug: 's45-d', name: 'S45', rootPath: workDir });
      const task = app.planner.createTask({
        domainSlug: domain.slug,
        title: '同步发布测试任务',
        problem: '验证交互提示阻塞识别与诊断保活',
        cwd: workDir,
      });

      app.backgroundTasks.dispatchTaskTurn({ taskRef: task.id, input: '发布并同步' });
      await waitFor(() => Boolean(emitEvent));

      const blockedChild = {
        pid: 51234,
        ppid: 51200,
        command: 'cli sync pkg-demo',
        state: 'S',
        wchan: 'wait_woken',
        stdinTty: '/dev/pts/12',
        waitingForInput: true,
      };

      // Emit waiting_tool with waitingForInput=true even though silentMs < 2*idleThresholdMs
      // AND parent ACP cpuActive=true while childCpuActive=false
      await emitEvent!({
        type: 'agent.liveness',
        runId: 'run_s45_1',
        timestamp: new Date().toISOString(),
        liveness: {
          status: 'waiting_tool',
          silentMs: 62_000,
          elapsedMs: 75_000,
          processAlive: true,
          activeTools: ['run_command'],
          childProcessCount: 2,
          cpuActive: true,
          childCpuActive: false,
          stderrActive: false,
          waitingForInput: true,
          blockedChildren: [blockedChild],
          message: 'Waiting for interactive input: cli sync pkg-demo (PID 51234 · silent 1m2s)',
        },
      });

      await waitFor(() => observerCalls === 1);
      const view1 = app.backgroundTasks.getLiveView(task.id)!;
      expect(view1.suspectedStuck).toBe(true);
      expect(view1.healthAssessment?.verdict).toBe('waiting_input');
      expect(view1.healthAssessment?.confidence).toBe('high');
      expect(view1.healthAssessment?.reason).toContain('cli sync pkg-demo');
      expect(view1.healthAssessment?.reason).toContain('PID 51234');
      expect(view1.stream.livenessNote).toContain('cli sync pkg-demo');

      // Subsequent 30s periodic waiting_tool heartbeat WITHOUT waitingForInput must NOT overwrite diagnosis!
      await emitEvent!({
        type: 'agent.liveness',
        runId: 'run_s45_1',
        timestamp: new Date().toISOString(),
        liveness: {
          status: 'waiting_tool',
          silentMs: 92_000,
          elapsedMs: 105_000,
          processAlive: true,
          activeTools: ['run_command'],
          childProcessCount: 2,
          cpuActive: false,
          childCpuActive: false,
          stderrActive: false,
          blockedChildren: [blockedChild],
          message: 'Waiting on run_command (silent 1m32s · 2 child procs)',
        },
      });

      const view2 = app.backgroundTasks.getLiveView(task.id)!;
      expect(view2.suspectedStuck).toBe(true);
      expect(view2.stream.suspectedStuck).toBe(true);
      expect(view2.stream.livenessNote).toContain('cli sync pkg-demo');
      expect(view2.stream.livenessNote).not.toBe(
        'Waiting on run_command (silent 1m32s · 2 child procs)',
      );

      // Verify orch_check_tasks surfaces waitingForInput, blockedChildren, and active tool outputTail
      const plugin = createOrchestratorPlugin(app);
      const checkTool = plugin
        .createTools!({
          domainSlug: domain.slug,
          domainId: domain.id,
          sessionId: 'ses_main',
          mode: 'orchestrator',
          cwd: workDir,
          permissionMode: 'readonly',
        })
        .find((t) => t.name === 'orch_check_tasks')!;

      const rawCheck = await checkTool.execute(
        { taskRefs: [task.code] },
        { sessionId: 'ses_main', cwd: workDir },
      );
      const parsedCheck = JSON.parse(rawCheck.content) as {
        ok: boolean;
        suspectedStuckCount: number;
        tasks: Array<{
          code: string;
          waitingForInput?: boolean;
          blockedChildren?: Array<{ pid: number; command: string }>;
          recentTools?: Array<{ title?: string; outputTail?: string }>;
        }>;
      };
      expect(parsedCheck.ok).toBe(true);
      expect(parsedCheck.suspectedStuckCount).toBe(1);
      expect(parsedCheck.tasks[0]?.waitingForInput).toBe(true);
      expect(parsedCheck.tasks[0]?.blockedChildren?.[0]?.pid).toBe(51234);
      expect(parsedCheck.tasks[0]?.blockedChildren?.[0]?.command).toBe('cli sync pkg-demo');
      expect(parsedCheck.tasks[0]?.recentTools?.[0]?.outputTail).toContain('[y/N]');

      // Also verify heuristic detects prompt in activeTool.outputTail even without OS waitingForInput flag
      const outPromptAssessment = assessTaskHealthHeuristic({
        taskId: task.id,
        taskCode: task.code,
        taskTitle: task.title,
        cwd: workDir,
        domainId: domain.id,
        startedAt: Date.now() - 120_000,
        elapsedMs: 120_000,
        activeTool: {
          name: 'run_command',
          title: 'cli sync pkg-demo',
          outputTail: 'Proceed with update? [y/N] ',
          status: 'running',
        },
        recentTools: [],
        liveness: {
          status: 'waiting_tool',
          silentMs: 65_000,
          processAlive: true,
          childProcessCount: 1,
          cpuActive: false,
          childCpuActive: false,
          stderrActive: false,
        },
      });
      expect(outPromptAssessment.verdict).toBe('waiting_input');
      expect(outPromptAssessment.confidence).toBe('high');

      // Resumed activity clears suspectedStuck cleanly
      await emitEvent!({
        type: 'text.delta',
        runId: 'run_s45_1',
        timestamp: new Date().toISOString(),
        text: '恢复继续执行。',
      });
      const view3 = app.backgroundTasks.getLiveView(task.id)!;
      expect(view3.suspectedStuck).toBe(false);
      expect(view3.stream.livenessNote).toBeUndefined();

      gate.resolve();
      await app.backgroundTasks.waitForTasks([task.code]);
    } finally {
      await app.close();
    }
  });

  it('stops live background job and closes ACP session on cross-task orch_pause_task and orch_transition_task(cancelled), preventing resurrection or contradictory paused handoffs', async () => {
    const homeDir = await makeTempDir('orc-s45-pause-');
    const workDir = await makeTempDir('orc-s45-pause-work-');
    const task1Started = new Deferred<void>();
    const task1Release = new Deferred<void>();
    const task2Started = new Deferred<void>();
    let task1Aborted = false;
    let task2Aborted = false;
    const closedSessions: string[] = [];

    const innerBridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('挂起任务一')) {
        req.signal?.addEventListener('abort', () => {
          task1Aborted = true;
        });
        task1Started.resolve();
        // Simulate an external kill unblocking the tool so the mock returns text AFTER pause
        // instead of throwing, verifying BackgroundTaskService still suppresses resurrection & handoff!
        await task1Release.promise;
        return { text: '旧进程意外唤醒后的延迟回复，不应生成矛盾 handoff' };
      }
      if (req.input.includes('挂起任务二')) {
        req.signal?.addEventListener('abort', () => {
          task2Aborted = true;
        });
        task2Started.resolve();
        return await new Promise<{ text: string }>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return { text: 'ok' };
    });

    const spyBridge: typeof innerBridge = Object.assign(
      Object.create(Object.getPrototypeOf(innerBridge)),
      innerBridge,
      {
        async closeSession(sessionId: string): Promise<void> {
          closedSessions.push(sessionId);
          await innerBridge.closeSession(sessionId);
        },
      },
    );

    const app = createOrcApp({ homeDir, bridge: spyBridge });
    try {
      seedProvider(app);
      const domain = app.domains.create({ slug: 's45-p', name: 'S45 Pause', rootPath: workDir });

      const task1 = app.planner.createTask({
        domainSlug: domain.slug,
        title: '卡在交互提示的后台任务',
        problem: '验证跨任务 orch_pause_task 真正止血',
        cwd: workDir,
      });
      const task2 = app.planner.createTask({
        domainSlug: domain.slug,
        title: '被 orch_transition_task 取消的后台任务',
        problem: '验证跨任务 transition cancelled 真正中止后台 job',
        cwd: workDir,
      });

      const handle1 = app.backgroundTasks.dispatchTaskTurn({
        taskRef: task1.id,
        input: '挂起任务一',
      });
      const handle2 = app.backgroundTasks.dispatchTaskTurn({
        taskRef: task2.id,
        input: '挂起任务二',
      });
      await task1Started.promise;
      await task2Started.promise;

      const plugin = createOrchestratorPlugin(app);
      const otherTools = plugin.createTools!({
        domainSlug: domain.slug,
        domainId: domain.id,
        sessionId: 'ses_takeover_other',
        mode: 'orchestrator',
        cwd: workDir,
        permissionMode: 'auto',
      });
      const pauseTool = otherTools.find((t) => t.name === 'orch_pause_task')!;
      const transitionTool = otherTools.find((t) => t.name === 'orch_transition_task')!;

      // 1. Cross-task orch_pause_task must abort job, trigger closeSession, and mark paused
      const pauseRaw = await pauseTool.execute(
        { taskRef: task1.code, reason: '卡在交互提示，由接管会话暂停清理' },
        { sessionId: 'ses_takeover_other', cwd: workDir },
      );
      const pauseRes = JSON.parse(pauseRaw.content) as {
        ok: boolean;
        wasRunning: boolean;
        task: { status: string };
      };
      expect(pauseRes.ok).toBe(true);
      expect(pauseRes.wasRunning).toBe(true);
      expect(pauseRes.task.status).toBe('paused');
      expect(task1Aborted).toBe(true);
      expect(closedSessions).toContain(task1.orchestratorSessionId);

      // Even if the underlying run resolves late with text (like after external SIGTERM on a child),
      // task1 must STAY paused and MUST NOT emit a contradictory awaiting_action handoff!
      task1Release.resolve();
      await handle1.promise;
      expect(app.store.getTaskById(task1.id)?.status).toBe('paused');
      expect(app.handoffs.listRecent(domain.slug).filter((h) => h.taskId === task1.id)).toHaveLength(
        0,
      );

      // 2. Cross-task orch_transition_task(toStatus='cancelled') stops running background task2
      const cancelRaw = await transitionTool.execute(
        { taskRef: task2.code, toStatus: 'cancelled', reason: '外部取消卡死任务' },
        { sessionId: 'ses_takeover_other', cwd: workDir },
      );
      const cancelRes = JSON.parse(cancelRaw.content) as {
        ok: boolean;
        wasRunning: boolean;
        status: string;
      };
      expect(cancelRes.ok).toBe(true);
      expect(cancelRes.wasRunning).toBe(true);
      expect(cancelRes.status).toBe('cancelled');
      expect(task2Aborted).toBe(true);
      expect(closedSessions).toContain(task2.orchestratorSessionId);
      await handle2.promise;
      expect(app.store.getTaskById(task2.id)?.status).toBe('cancelled');

      // 3. Self-pause (inside the task's own orchestrator session) stays non-destructive to the active tool reply
      const selfTask = app.planner.createTask({
        domainSlug: domain.slug,
        title: '自暂停任务',
        problem: '验证自暂停不中断工具返回',
        cwd: workDir,
      });
      app.planner.transitionTask(selfTask.id, 'running', { reason: 'start', actor: 'orchestrator' });
      const selfPauseTool = plugin
        .createTools!({
          domainSlug: domain.slug,
          domainId: domain.id,
          sessionId: selfTask.orchestratorSessionId,
          taskId: selfTask.id,
          taskCode: selfTask.code,
          mode: 'orchestrator',
          cwd: workDir,
          permissionMode: 'auto',
        })
        .find((t) => t.name === 'orch_pause_task')!;
      const selfRaw = await selfPauseTool.execute(
        { reason: '等待外部确认' },
        { sessionId: selfTask.orchestratorSessionId, cwd: workDir },
      );
      const selfRes = JSON.parse(selfRaw.content) as { ok: boolean; wasRunning: boolean };
      expect(selfRes.ok).toBe(true);
      expect(selfRes.wasRunning).toBe(false);
      expect(app.store.getTaskById(selfTask.id)?.status).toBe('paused');
    } finally {
      await app.close();
    }
  });

  it('emits one deduped non-intrusive warning in TUI Main Session when a background task hits waiting_input, and resets after recovery', async () => {
    const dir = await makeTempDir('orc-s45-tui-');
    const bgGate = new Deferred<string>();
    let emitBgEvent: ((ev: HarnessEvent) => Promise<void>) | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HEALTH_OBSERVER_MARKER)) {
        throw new Error('use heuristic');
      }
      if (req.input.includes('后台同步发布')) {
        emitBgEvent = async (ev) => {
          await req.onEvent?.(ev);
        };
        return { text: await bgGate.promise };
      }
      return { text: `reply: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$switch orchestrator');
        await ctrl.handleSubmit('$task bg 发布校验 :: 后台同步发布');
        await waitFor(() => Boolean(emitBgEvent));

        const blocked1 = {
          pid: 61001,
          ppid: 61000,
          command: 'cli pull demo-skill',
          state: 'S',
          wchan: 'wait_woken',
          stdinTty: '/dev/pts/8',
          waitingForInput: true,
        };

        // Emit waiting_input liveness twice with the same blocked PID -> only 1 alert in Main Session
        for (let i = 0; i < 2; i += 1) {
          await emitBgEvent!({
            type: 'agent.liveness',
            runId: 'run_tui_1',
            timestamp: new Date().toISOString(),
            liveness: {
              status: 'waiting_tool',
              silentMs: 65_000 + i * 30_000,
              elapsedMs: 75_000 + i * 30_000,
              processAlive: true,
              activeTools: ['run_command'],
              childProcessCount: 1,
              cpuActive: false,
              childCpuActive: false,
              stderrActive: false,
              waitingForInput: true,
              blockedChildren: [blocked1],
              message: 'Waiting for interactive input: cli pull demo-skill (PID 61001)',
            },
          });
        }

        const expectedStuckTitle = t('tui.app.stuckTitle', {
          code: 'P-1',
          kind: t('tui.app.stuckWaitingInput'),
        });
        const stuckEscaped = expectedStuckTitle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        const plain1 = ctrl.feed.render(130).map((l) => stripAnsi(l)).join('\n');
        expect(plain1.match(new RegExp(stuckEscaped, 'gu')) ?? []).toHaveLength(1);
        expect(plain1).toContain('cli pull demo-skill');
        expect(plain1).toContain('PID 61001');

        // Activity resumes -> clears alert state; a new hang on a different PID updates the deduped alert cleanly
        await emitBgEvent!({
          type: 'text.delta',
          runId: 'run_tui_1',
          timestamp: new Date().toISOString(),
          text: '已恢复，继续下一步。',
        });

        const blocked2 = { ...blocked1, pid: 61002, command: 'cli deploy --prod' };
        await emitBgEvent!({
          type: 'agent.liveness',
          runId: 'run_tui_1',
          timestamp: new Date().toISOString(),
          liveness: {
            status: 'waiting_tool',
            silentMs: 70_000,
            elapsedMs: 180_000,
            processAlive: true,
            activeTools: ['run_command'],
            childProcessCount: 1,
            cpuActive: false,
            childCpuActive: false,
            stderrActive: false,
            waitingForInput: true,
            blockedChildren: [blocked2],
            message: 'Waiting for interactive input: cli deploy --prod (PID 61002)',
          },
        });

        const plain2 = ctrl.feed.render(130).map((l) => stripAnsi(l)).join('\n');
        expect(plain2.match(new RegExp(stuckEscaped, 'gu')) ?? []).toHaveLength(1);
        expect(plain2).toContain('PID 61002');

        bgGate.resolve('完成');
        await app.backgroundTasks.waitForTasks(['P-1']);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('enforces non-interactive guardrails: prompt rules, safe ACP default env overrides (without CI), and immediate stdin EOF in local run_command', async () => {
    const homeDir = await makeTempDir('orc-s45-guard-');
    const workDir = await makeTempDir('orc-s45-guard-work-');

    // 1. local-tools run_command closes stdin (/dev/null) so reading stdin hits EOF immediately
    const tools = createLocalWorkspaceTools({ cwd: workDir, allowWriteAndExec: true });
    const runCmd = tools.find((t) => t.name === 'run_command')!;
    const t0 = Date.now();
    const res = await runCmd.execute(
      { command: 'if read ans; then echo "READ:$ans"; else echo "EOF_IMMEDIATE"; fi', timeoutMs: 5000 },
      { runId: 'r_local', signal: new AbortController().signal },
    );
    expect(res.isError).toBe(false);
    expect(res.content).toContain('EOF_IMMEDIATE');
    expect(Date.now() - t0).toBeLessThan(2000);

    // 2. ACP bridge merges ORC_NON_INTERACTIVE_ENV_DEFAULTS without CI=true and honors explicit overrides
    const secrets = new MemorySecretStore();
    const realBridge = new HarnixBridge(secrets);
    try {
      const app = createOrcApp({ homeDir, bridge: new FakeBridge() });
      try {
        app.agents.upsertAcpAgent(
          makeAcpEntry('demo-acp', {
            envOverrides: { PAGER: 'less -R', CUSTOM_FLAG: '1' },
          }),
        );
        const settings: HarnixSettings = app.agents.getHarnixSettings();
        const getPooled = (
          realBridge as unknown as {
            getOrCreateAcpHarness: (
              s: HarnixSettings,
              id: string,
              cwd: string,
              extraPassthrough?: readonly string[],
              extraOverrides?: Readonly<Record<string, string>>,
            ) => { readonly poolEntry: { readonly fingerprint: string } };
          }
        ).getOrCreateAcpHarness.bind(realBridge);

        const fp = JSON.parse(
          getPooled(settings, 'demo-acp', workDir, undefined, { GIT_PAGER: 'more' }).poolEntry
            .fingerprint,
        ) as { envOverrides: Record<string, string> };

        expect(fp.envOverrides['GIT_TERMINAL_PROMPT']).toBe('0');
        expect(fp.envOverrides['DEBIAN_FRONTEND']).toBe('noninteractive');
        expect(fp.envOverrides['PIP_NO_INPUT']).toBe('1');
        expect(fp.envOverrides['GH_PROMPT_DISABLED']).toBe('1');
        expect(fp.envOverrides['CI']).toBeUndefined();
        // Agent envOverrides override defaults; call-site extraEnvOverrides override both
        expect(fp.envOverrides['PAGER']).toBe('less -R');
        expect(fp.envOverrides['GIT_PAGER']).toBe('more');
        expect(fp.envOverrides['CUSTOM_FLAG']).toBe('1');
        expect(ORC_NON_INTERACTIVE_ENV_DEFAULTS['CI']).toBeUndefined();

        // 3. Orchestrator system prompt includes non-interactive CLI guidance
        const domain = app.domains.resolve();
        const plugin = createOrchestratorPlugin(app);
        const sysPrompt = plugin.buildSystemPrompt!({
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: 'ses_prompt_check',
          mode: 'orchestrator',
          cwd: workDir,
          permissionMode: 'auto',
        });
        expect(sysPrompt).toContain('Non-interactive CLI discipline');
        expect(sysPrompt).toContain('--yes');
        expect(sysPrompt).toContain('< /dev/null');
      } finally {
        await app.close();
      }
    } finally {
      await realBridge.closeAll();
    }
  });
});

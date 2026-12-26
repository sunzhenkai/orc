import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { handleMcpJsonRpcMessage } from '../src/adapters/ipc/mcp-bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import {
  assessOrchestratorInput,
  ConcurrencySemaphore,
  parseBindingSpec,
} from '../src/domain/types.js';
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

  constructor(columns = 130, rows = 36) {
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

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('Slice 23: Non-Blocking Orchestrator Background Tasks, Live Inspection & Concurrent Isolation', () => {
  it('classifies Chinese & English task prompts for background dispatch while keeping greetings and pure Q&A inline', () => {
    // Screenshot prompts -> immediate simple background dispatch
    for (const prompt of [
      '梳理 host-a 磁盘清理方案',
      '梳理 host-b 机器磁盘清理方案',
      '盘点所有 Docker 镜像并清理无用卷',
      '修一下登录超时',
      '调研 Redis 集群迁移方案',
      'Audit disk usage on host-a and draft cleanup plan',
    ]) {
      const res = assessOrchestratorInput(prompt);
      expect(res.shouldDispatchBackground, prompt).toBe(true);
      expect(res.classification, prompt).not.toBe('conversation');
    }

    expect(assessOrchestratorInput('梳理 host-a 磁盘清理方案').recommendedTier).toBe('simple');
    expect(assessOrchestratorInput('梳理 host-b 机器磁盘清理方案').recommendedTier).toBe('simple');

    // Pure Q&A, greetings, commands, readonly roles, and opaque conversational probes stay inline
    for (const prompt of [
      '你好',
      '继续',
      'HOLD_BUSY',
      '解释一下 SQLite WAL 模式在这个项目里起什么作用？',
      '列出当前项目所有的插件',
      'What is WAL mode in SQLite?',
      '$task list',
      '@explorer 查找迁移文件',
    ]) {
      const res = assessOrchestratorInput(prompt);
      expect(res.shouldDispatchBackground, prompt).toBe(false);
      expect(res.classification, prompt).toBe('conversation');
    }
  });

  it('dispatches two concurrent background tasks from Orchestrator main deck without blocking, queuing, hijacking focus, or mixing sessions', async () => {
    const dir = await makeTempDir('orc-s23-two-bg-');
    const hostAGate = new Deferred<string>();
    const hostBGate = new Deferred<string>();
    const startedByPrompt = new Map<string, string>(); // prompt -> sessionId

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('host-a 磁盘清理方案')) {
        startedByPrompt.set('host-a', req.sessionId);
        const text = await hostAGate.promise;
        return { text };
      }
      if (req.input.includes('host-b 机器磁盘清理方案')) {
        startedByPrompt.set('host-b', req.sessionId);
        const text = await hostBGate.promise;
        return { text };
      }
      return { text: `inline-reply: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });

      // Seed an already completed P-1 (matching the real screenshot state)
      const p1 = app.planner.createTask({
        title: '$commit-push',
        problem: 'commit and push',
        tier: 'simple',
      });
      app.planner.transitionTask(p1.id, 'running');
      app.planner.completeTask(p1.id, { verificationSummary: 'pushed' });

      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      // Switch to Orchestrator mode: must NOT trap focus on completed P-1
      await ctrl.handleSubmit('$switch orchestrator');
      expect(ctrl.getConversationMode()).toBe('orchestrator');
      expect(ctrl.getActiveTask()).toBeUndefined();

      // Submit task 1 -> immediately creates P-2 in background without blocking main window
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      expect(ctrl.isBusy()).toBe(false);
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(ctrl.getRunningBackgroundTaskCount()).toBe(1);

      // Submit task 2 immediately while P-2 is STILL running -> creates P-3 concurrently!
      await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
      expect(ctrl.isBusy()).toBe(false);
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(ctrl.getRunningBackgroundTaskCount()).toBe(2);

      await waitFor(() => startedByPrompt.has('host-a') && startedByPrompt.has('host-b'));

      const p2 = app.planner.getTask('P-2');
      const p3 = app.planner.getTask('P-3');
      expect(p2.status).toBe('running');
      expect(p3.status).toBe('running');
      expect(p2.tier).toBe('simple');
      expect(p3.tier).toBe('simple');
      expect(p2.permissionMode).toBe('ask');
      expect(p3.permissionMode).toBe('ask');
      // Each background task runs on its own isolated orchestratorSessionId!
      expect(startedByPrompt.get('host-a')).toBe(p2.orchestratorSessionId);
      expect(startedByPrompt.get('host-b')).toBe(p3.orchestratorSessionId);
      expect(p2.orchestratorSessionId).not.toBe(p3.orchestratorSessionId);

      // Both running background tasks appear in right sidebar & width stays safe at 130 and 84 cols
      for (const width of [130, 84]) {
        const lines = ctrl.tui.render(width);
        for (const l of lines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }
      const widePlain = stripAnsi(ctrl.tui.render(130).join('\n'));
      expect(widePlain).toContain('P-2');
      expect(widePlain).toContain('P-3');
      expect(widePlain).toContain('bg:2');
      expect(widePlain).not.toContain('Queued (1)');

      // Main window stays usable for pure short Q&A without creating a P-4 task
      await ctrl.handleSubmit('你好');
      expect(app.planner.listTasks('personal').map((t) => t.code)).toEqual(['P-3', 'P-2', 'P-1']);

      // Finish both background task turns -> land cleanly in 'verifying' (single turn != task complete)
      // with isolated histories and persistent Inbox handoffs (no noisy raw feed notice)
      hostAGate.resolve('HOST-A 清理方案：清理 /data/docker build cache 可释放 32GB。');
      hostBGate.resolve('HOST-B 清理方案：清理 ~/Library/Caches 与 Xcode DerivedData 可释放 48GB。');
      await app.backgroundTasks.waitForTasks(['P-2', 'P-3']);

      expect(ctrl.getRunningBackgroundTaskCount()).toBe(0);
      expect(app.planner.getTask('P-2').status).toBe('verifying');
      expect(app.planner.getTask('P-3').status).toBe('verifying');

      const p2Msgs = app.chat.listMessages(p2.orchestratorSessionId);
      const p3Msgs = app.chat.listMessages(p3.orchestratorSessionId);
      expect(p2Msgs.map((m) => m.content).join('\n')).toContain('HOST-A 清理方案');
      expect(p2Msgs.map((m) => m.content).join('\n')).not.toContain('HOST-B 清理方案');
      expect(p3Msgs.map((m) => m.content).join('\n')).toContain('HOST-B 清理方案');
      expect(p3Msgs.map((m) => m.content).join('\n')).not.toContain('HOST-A 清理方案');

      expect(ctrl.getPendingHandoffCount()).toBe(2);
      const afterScreen = stripAnsi(ctrl.tui.render(130).join('\n'));
      expect(afterScreen).toContain(t('tui.composer.pendingBadge', { count: 2 }));
      expect(afterScreen).toContain('P-2');
      expect(afterScreen).toContain('P-3');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports switching into a running background task to inspect live stream, queuing a per-task follow-up, and pausing one task without stopping siblings', async () => {
    const dir = await makeTempDir('orc-s23-live-switch-');
    const p1Turn1Gate = new Deferred<string>();
    const p2Gate = new Deferred<string>();
    let p1LiveEmitted = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('梳理 host-a')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_p1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_ssh_lnv',
          toolName: 'run_command',
          title: 'ssh host-a df -hT',
        });
        await req.onEvent?.({
          type: 'text.delta',
          runId: 'r_p1',
          timestamp: new Date().toISOString(),
          text: '正在分析 host-a 磁盘占用…',
        });
        p1LiveEmitted = true;
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted by user')),
            { once: true },
          );
          void p1Turn1Gate.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('梳理 host-b')) {
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted')),
            { once: true },
          );
          void p2Gate.promise.then((text) => resolve({ text }));
        });
      }
      return { text: `follow-up done: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      await ctrl.handleSubmit('$switch orchestrator');
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
      await waitFor(() => p1LiveEmitted);

      // Switch into running P-1 via Ctrl+R sidebar while BOTH tasks are still running!
      term.sendInput('\x12'); // Ctrl+R focus sidebar
      const ordered = ctrl.taskSidebar.getOrderedTasks();
      const p1Idx = ordered.findIndex((r) => r.task.code === 'P-1');
      expect(p1Idx).toBeGreaterThanOrEqual(0);
      term.sendInput(String(p1Idx + 1));

      expect(ctrl.getActiveTask()?.code).toBe('P-1');
      const p1FeedPlain = stripAnsi(ctrl.feed.render(92).join('\n'));
      expect(p1FeedPlain).toContain('run_command');
      expect(p1FeedPlain).toContain('ssh host-a df -hT');
      expect(p1FeedPlain).toContain('正在分析 host-a 磁盘占用…');
      // User bubble for the active turn must NOT be duplicated!
      const userOccurrences = p1FeedPlain.split('梳理 host-a 磁盘清理方案').length - 1;
      expect(userOccurrences).toBeLessThanOrEqual(2); // 1 in Entered notice title + 1 user bubble

      // Send a follow-up while focused inside running P-1 -> queues ONLY onto P-1 (does not create P-3!)
      await ctrl.handleSubmit('顺便统计一下 docker 镜像体积');
      expect(app.planner.listTasks('personal')).toHaveLength(2);
      const p1Screen = stripAnsi(ctrl.tui.render(130).join('\n'));
      expect(p1Screen).toContain('Queued (1)');
      expect(p1Screen).toContain('顺便统计一下 docker 镜像体积');

      // Switch to P-2 -> P-1's follow-up queue is NOT shown on P-2
      term.sendInput('\x12');
      const p2Idx = ctrl.taskSidebar.getOrderedTasks().findIndex((r) => r.task.code === 'P-2');
      term.sendInput(String(p2Idx + 1));
      expect(ctrl.getActiveTask()?.code).toBe('P-2');
      expect(stripAnsi(ctrl.tui.render(130).join('\n'))).not.toContain('顺便统计一下 docker 镜像体积');

      // Pause ONLY P-1 via sidebar 'p' -> P-1 stops & transitions to paused, P-2 keeps running!
      term.sendInput('\x12');
      const p1RowIdx = ctrl.taskSidebar.getOrderedTasks().findIndex((r) => r.task.code === 'P-1');
      // Navigate to P-1 row then press 'p'
      for (
        let step = 0;
        step < 5 && ctrl.taskSidebar.getSelectedTask()?.task.code !== 'P-1';
        step += 1
      ) {
        term.sendInput('\x1b[B');
      }
      expect(ctrl.taskSidebar.getSelectedTask()?.task.code).toBe('P-1');
      expect(p1RowIdx).toBeGreaterThanOrEqual(0);
      term.sendInput('p');
      term.sendInput('\x1b'); // unfocus sidebar

      await waitFor(() => !app.backgroundTasks.isTaskRunning(app.planner.getTask('P-1').id));
      expect(app.planner.getTask('P-1').status).toBe('paused');
      expect(app.backgroundTasks.isTaskRunning(app.planner.getTask('P-2').id)).toBe(true);

      // P-2 finishes turn cleanly unaffected by P-1's cancellation (lands in verifying awaiting disposition)
      p2Gate.resolve('HOST-B 方案已完成');
      await app.backgroundTasks.waitForTasks(['P-2']);
      expect(app.planner.getTask('P-2').status).toBe('verifying');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('serializes concurrent perm:ask approvals in FIFO ApprovalQueue with [P-x] badges and evicts cancelled task approvals cleanly', async () => {
    const dir = await makeTempDir('orc-s23-approvals-');
    const outcomes = new Map<string, string>();
    let askedCount = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.onAskPermission) {
        askedCount += 1;
        const label = req.input.includes('host-a')
          ? 'host-a'
          : req.input.includes('host-b')
            ? 'host-b'
            : req.input.includes('cancel-me')
              ? 'cancel'
              : 'keep';
        const decision = await req.onAskPermission(
          {
            requestId: `req_${label}`,
            toolName: 'run_command',
            toolKind: 'execute',
            title: `ssh ${label} df -h`,
            input: { command: `ssh ${label} df -h` },
          },
          'execute',
        );
        outcomes.set(label, decision);
        return { text: `${label}: ${decision}` };
      }
      return { text: 'no-ask' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let activeCard: ApprovalCardComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) activeCard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      await ctrl.handleSubmit('$switch orchestrator');
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      await waitFor(() => askedCount === 1 && ctrl.getPendingApprovalCount() === 1);
      await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');

      await waitFor(() => askedCount === 2 && ctrl.getPendingApprovalCount() === 2);
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(activeCard).toBeDefined();

      // First approval card shows [P-1] and live-updated queue count 1/2 pending
      const card1Lines = activeCard!.render(96);
      for (const l of card1Lines) {
        expect(visibleWidth(l)).toBeLessThanOrEqual(96);
      }
      const card1Plain = stripAnsi(card1Lines.join('\n'));
      expect(card1Plain).toContain('[P-1]');
      expect(card1Plain).toContain('1/2 pending');

      // StatusLine also indicates 2 pending approvals
      expect(stripAnsi(ctrl.tui.render(130).join('\n'))).toContain('▲ 2 approval');

      // Press 'y' -> approves P-1 and IMMEDIATELY surfaces P-2's ApprovalCard!
      term.sendInput('y');
      await waitFor(() => outcomes.get('host-a') === 'allow_once');
      await waitFor(() => ctrl.getPendingApprovalCount() === 1 && ctrl.tui.hasOverlay());

      const card2Plain = stripAnsi(activeCard!.render(96).join('\n'));
      expect(card2Plain).toContain('[P-2]');
      expect(card2Plain).not.toContain('1/2 pending');

      // Press 'y' -> approves P-2, both tasks finish cleanly
      term.sendInput('y');
      await app.backgroundTasks.waitForTasks(['P-1', 'P-2']);
      expect(outcomes.get('host-b')).toBe('allow_once');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Sub-scenario B: cancel task P-3 while its approval card is active -> P-4 immediately pops up!
      askedCount = 0;
      await ctrl.handleSubmit('梳理 cancel-me 磁盘清理方案');
      await waitFor(() => askedCount === 1 && ctrl.getPendingApprovalCount() === 1);
      await ctrl.handleSubmit('梳理 keep-me 磁盘清理方案');
      await waitFor(() => askedCount === 2 && ctrl.getPendingApprovalCount() === 2);

      const p3BeforeCancel = stripAnsi(activeCard!.render(96).join('\n'));
      expect(p3BeforeCancel).toContain('[P-3]');

      app.backgroundTasks.pauseOrCancelTask('P-3', 'Cancel P-3 approval');
      // Wait for P-3 cancellation to evict its active approval card, settle 'deny', and pop P-4
      await waitFor(
        () =>
          outcomes.get('cancel') === 'deny' &&
          stripAnsi(activeCard!.render(96).join('\n')).includes('[P-4]'),
      );
      expect(outcomes.get('cancel')).toBe('deny');

      term.sendInput('y');
      await app.backgroundTasks.waitForTasks(['P-3', 'P-4']);
      expect(outcomes.get('keep')).toBe('allow_once');
      expect(app.planner.getTask('P-3').status).toBe('paused');
      expect(app.planner.getTask('P-4').status).toBe('verifying');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('enforces ConcurrencySemaphore abort safety, ACP maxConcurrentSessions queueing + session cleanup, and task-scoped IPC header isolation', async () => {
    // 1. Unit test ConcurrencySemaphore with abort while queued
    const sem = new ConcurrencySemaphore(2);
    const g1 = new Deferred<void>();
    const g2 = new Deferred<void>();
    let peak = 0;
    let active = 0;

    const track = async (gate?: Deferred<void>, signal?: AbortSignal): Promise<string> =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          if (gate) await gate.promise;
          return 'ok';
        } finally {
          active -= 1;
        }
      }, signal);

    const r1 = track(g1);
    const r2 = track(g2);
    const ac3 = new AbortController();
    const r3 = track(undefined, ac3.signal);
    const r4 = track();

    await waitFor(() => sem.activeCount === 2 && sem.waitingCount === 2);
    ac3.abort();
    await expect(r3).rejects.toThrow(/cancelled/i);
    expect(sem.waitingCount).toBe(1);

    g1.resolve();
    g2.resolve();
    expect(await Promise.all([r1, r2, r4])).toEqual(['ok', 'ok', 'ok']);
    expect(peak).toBe(2);
    expect(sem.activeCount).toBe(0);

    // 2. 3 concurrent ACP background tasks with maxConcurrentSessions = 2 -> peak <= 2 + all closed on finish
    const dir = await makeTempDir('orc-s23-acp-ipc-');
    let acpActive = 0;
    let acpPeak = 0;
    const bridge = new FakeBridge(async () => {
      acpActive += 1;
      acpPeak = Math.max(acpPeak, acpActive);
      await new Promise((r) => setTimeout(r, 40));
      acpActive -= 1;
      return { text: 'acp bg completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.updateHarnixSettings({
        defaultKind: 'acp',
        acp: {
          defaultAgentId: 'antigravity',
          maxConcurrentSessions: 2,
          agents: {
            antigravity: {
              id: 'antigravity',
              name: 'Antigravity',
              command: 'antigravity',
              args: ['--acp'],
              envPassthrough: [],
              enabled: true,
              permission: {
                defaultDecision: 'allow',
                allowKinds: ['read'],
                denyKinds: [],
                readonlyOnly: false,
              },
            },
          },
        },
      });

      const h1 = app.backgroundTasks.dispatchTaskTurn({
        domainSlug: 'personal',
        title: 'ACP Task 1',
        input: '梳理机器 A 清理方案',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });
      const h2 = app.backgroundTasks.dispatchTaskTurn({
        domainSlug: 'personal',
        title: 'ACP Task 2',
        input: '梳理机器 B 清理方案',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });
      const h3 = app.backgroundTasks.dispatchTaskTurn({
        domainSlug: 'personal',
        title: 'ACP Task 3',
        input: '梳理机器 C 清理方案',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });

      await app.backgroundTasks.waitForTasks([h1.task.code, h2.task.code, h3.task.code]);
      expect(acpPeak).toBeLessThanOrEqual(2);
      expect(bridge.closedSessions).toContain(h1.task.orchestratorSessionId);
      expect(bridge.closedSessions).toContain(h2.task.orchestratorSessionId);
      expect(bridge.closedSessions).toContain(h3.task.orchestratorSessionId);

      // 3. Task-scoped IPC header routing: MCP call scoped to t1 mutates t1 even when UI focus is t2!
      const t1 = app.planner.getTask(h1.task.id);
      const t2 = app.planner.getTask(h2.task.id);
      const domain = app.domains.resolve('personal');

      const ipc = new OrcIpcServer({
        registry: app.plugins,
        getContext: (scope) => {
          const target = scope?.taskId ? app.store.getTaskById(scope.taskId) : t2;
          return {
            mode: 'orchestrator',
            domainId: domain.id,
            domainSlug: domain.slug,
            sessionId: scope?.sessionId ?? target!.orchestratorSessionId,
            taskId: target!.id,
            taskCode: target!.code,
            cwd: dir,
            permissionMode: 'auto',
          };
        },
      });
      const url = await ipc.start();
      try {
        const res = await handleMcpJsonRpcMessage(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'todo_set_tree',
              arguments: {
                nodes: [
                  { id: '1', title: 'Scoped to T1 only', status: 'in_progress' },
                ],
              },
            },
          },
          url,
          ipc.token,
          { sessionId: t1.orchestratorSessionId, taskId: t1.id, taskCode: t1.code },
        );
        expect(res).toBeTruthy();
        expect(app.todos.getTree('task', t1.id).summary.total).toBe(1);
        expect(app.todos.getTree('task', t2.id).summary.total).toBe(0);
      } finally {
        await ipc.close();
      }
    } finally {
      await app.close();
    }
  });

  it('supports orch_dispatch_task / orch_check_tasks / $task bg / strict verification convergence and respects Chat, readonly & $task auto off boundaries', async () => {
    const dir = await makeTempDir('orc-s23-tools-boundaries-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('FANOUT_TWO')) {
        const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
        const ctx = { runId: 'r_fanout', sessionId: req.sessionId, signal: new AbortController().signal };
        const d1 = await tools.get('orch_dispatch_task')!.execute(
          { title: 'BG Alpha', prompt: '执行任务 Alpha', tier: 'simple' },
          ctx,
        );
        const d2 = await tools.get('orch_dispatch_task')!.execute(
          { title: 'BG Beta', prompt: '执行任务 Beta', tier: 'medium' },
          ctx,
        );
        expect(d1.isError).toBe(false);
        expect(d2.isError).toBe(false);
        const waited = await tools.get('orch_check_tasks')!.execute({ wait: true }, ctx);
        expect(waited.isError).toBe(false);
        return { text: `Dispatched and checked: ${waited.content}` };
      }
      return { text: `Done: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(124, 32);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      // 1. Chat mode MUST NOT auto-create background tasks even for task-like prompts
      await ctrl.handleSubmit('$switch chat');
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      expect(app.planner.listTasks('personal')).toHaveLength(0);

      // 2. Orchestrator mode with $task auto off MUST NOT auto-create on plain prompt,
      //    but explicit `$task bg` still dispatches a background task!
      await ctrl.handleSubmit('$switch orchestrator');
      await ctrl.handleSubmit('$task auto off');
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      expect(app.planner.listTasks('personal')).toHaveLength(0);

      await ctrl.handleSubmit('$task bg --tier simple 显式后台任务 :: 梳理显式清理方案');
      expect(ctrl.isBusy()).toBe(false);
      await app.backgroundTasks.waitForTasks(['P-1']);
      expect(app.planner.getTask('P-1').status).toBe('verifying');

      // 3. readonly mode MUST NOT auto-create background tasks
      await ctrl.handleSubmit('$task auto on');
      await ctrl.handleSubmit('$permission readonly');
      await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
      expect(app.planner.listTasks('personal')).toHaveLength(1);
      await ctrl.handleSubmit('$permission ask');

      // 4. Orchestrator LLM fan-out via orch_dispatch_task + orch_check_tasks(wait: true):
      //    single conversational turns converge to 'verifying' (never dangling 'running', never premature 'completed')
      const orchSes = app.chat.getOrCreateOrchestratorSession(app.domains.resolve('personal'), dir);
      await app.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: 'FANOUT_TWO',
      });

      const alpha = app.planner.listTasks('personal').find((t) => t.title === 'BG Alpha');
      const beta = app.planner.listTasks('personal').find((t) => t.title === 'BG Beta');
      expect(alpha?.status).toBe('verifying');
      expect(beta?.status).toBe('verifying');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('clears composer background status when a focused background task completes, pauses, or loses focus, and clears foreground busyWaitingApproval on resolution', async () => {
    const dir = await makeTempDir('orc-s23-composer-clear-');
    const p1Gate = new Deferred<string>();
    const p2Gate = new Deferred<string>();
    const fgAfterApprovalGate = new Deferred<string>();
    let p1ToolStarted = false;
    let p2ToolStarted = false;
    let fgApprovalAsked = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('梳理 host-a')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_p1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_p1_cmd',
          toolName: 'run_command',
          title: 'ssh host-a df -h',
        });
        p1ToolStarted = true;
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted by user')),
            { once: true },
          );
          void p1Gate.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('梳理 host-b')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_p2',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_p2_cmd',
          toolName: 'run_command',
          title: 'ssh host-b df -h',
        });
        p2ToolStarted = true;
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted by user')),
            { once: true },
          );
          void p2Gate.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('ASK_FG_PERM') && req.onAskPermission) {
        fgApprovalAsked = true;
        await req.onAskPermission(
          {
            requestId: 'req_fg_perm',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'echo fg',
            input: { command: 'echo fg' },
          },
          'execute',
        );
        const text = await fgAfterApprovalGate.promise;
        return { text };
      }
      return { text: `ok: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      await ctrl.handleSubmit('$switch orchestrator');
      await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
      await waitFor(() => p1ToolStarted);

      // Focus running P-1 -> composer top-right shows spinner + P-1 · run_command + Esc pause
      await ctrl.handleSubmit('$task use P-1');
      const runningComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(runningComposer).toContain('Orchestrator · P-1 · running');
      expect(runningComposer).toContain('P-1 · run_command');
      expect(runningComposer).toContain('Esc pause');
      expect(runningComposer).toContain('Follow up on this task');

      // Scenario 1: Focused background task P-1 finishes turn -> composer clears stuck P-1 · run_command!
      p1Gate.resolve('HOST-A 清理完成');
      await app.backgroundTasks.waitForTasks(['P-1']);
      expect(app.planner.getTask('P-1').status).toBe('verifying');

      const completedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(completedComposer).toContain('Orchestrator · P-1 · verifying');
      expect(completedComposer).not.toContain('P-1 · run_command');
      expect(completedComposer).not.toContain('Esc pause');
      expect(completedComposer).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      expect(completedComposer).toContain('permission:ask');
      expect(completedComposer).toContain('Ctrl+X main');

      // Scenario 2: Start P-2, focus it while running, then clear task focus -> composer clears P-2 · run_command
      await ctrl.handleSubmit('$task exit');
      await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
      await waitFor(() => p2ToolStarted);
      await ctrl.handleSubmit('$task use P-2');
      expect(stripAnsi(ctrl.composer.render(110).join('\n'))).toContain('P-2 · run_command');

      await ctrl.handleSubmit('$task exit');
      const unfocusedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(unfocusedComposer).not.toContain('P-2 · run_command');
      expect(unfocusedComposer).not.toContain('Esc pause');
      expect(unfocusedComposer).toContain('bg:1');

      // Scenario 3: Refocus P-2 and pause via Esc -> composer clears P-2 · run_command and shows paused
      await ctrl.handleSubmit('$task use P-2');
      expect(stripAnsi(ctrl.composer.render(110).join('\n'))).toContain('P-2 · run_command');
      term.sendInput('\x1b'); // Esc pauses active background task
      await app.backgroundTasks.waitForTasks(['P-2']);
      expect(app.planner.getTask('P-2').status).toBe('paused');

      const pausedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(pausedComposer).toContain('Orchestrator · P-2 · paused');
      expect(pausedComposer).not.toContain('P-2 · run_command');
      expect(pausedComposer).not.toContain('Esc pause');
      expect(pausedComposer).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);

      // Scenario 4: Foreground busyWaitingApproval clears after approval resolves while turn is still busy
      await ctrl.handleSubmit('$switch chat');
      const fgTurn = ctrl.handleSubmit('ASK_FG_PERM');
      await waitFor(() => fgApprovalAsked && ctrl.tui.hasOverlay());
      const waitingComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(waitingComposer).toContain('▲');
      expect(waitingComposer).not.toContain('Esc cancel');

      term.sendInput('y');
      await waitFor(() => !ctrl.tui.hasOverlay());
      const resumedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(resumedComposer).not.toContain('▲');
      expect(resumedComposer).toContain('Esc cancel');

      fgAfterApprovalGate.resolve('fg done');
      await fgTurn;
      const idleComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(idleComposer).not.toContain('Esc cancel');
      expect(idleComposer).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      expect(idleComposer).toContain('permission:ask');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});

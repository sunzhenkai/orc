import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import type { WorkSessionFinishedEvent } from '../src/app/work-session-runner.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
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

async function waitFor(predicate: () => boolean, timeoutMs = 3000, label?: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(
        label ? `Timed out waiting for condition: ${label}` : 'Timed out waiting for condition',
      );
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

describe('S-191: preserve background Layer 3 worker approvals across non-terminal WorkSession turn finish', () => {
  it('preserves active & queued Layer 3 worker approvals when orchestrator turn finishes (waiting/completed), defers auto-summary until approvals settle, and resolves allow_once on user confirm', async () => {
    const dir = await makeTempDir('orc-s191-preserve-');
    const orchGate = new Deferred<string>();
    const worker1Asked = new Deferred<void>();
    const worker2Asked = new Deferred<void>();
    let worker1Outcome: string | undefined;
    let worker2Outcome: string | undefined;
    const autoSummaryCalls: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
        autoSummaryCalls.push(req.input);
        return { text: '主会话自动总结完成' };
      }
      if (req.input.includes('WORKER_ONE_SUDO') && req.onAskPermission) {
        worker1Asked.resolve();
        worker1Outcome = await req.onAskPermission(
          {
            requestId: 'req_w1',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'sudo docker compose pull workflow',
            input: { command: 'sudo docker compose pull workflow' },
          },
          'danger:privilege_escalation',
        );
        return { text: `## Summary\nworker1=${worker1Outcome}` };
      }
      if (req.input.includes('WORKER_TWO_SUDO') && req.onAskPermission) {
        worker2Asked.resolve();
        worker2Outcome = await req.onAskPermission(
          {
            requestId: 'req_w2',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'sudo docker compose up -d workflow',
            input: { command: 'sudo docker compose up -d workflow' },
          },
          'danger:privilege_escalation',
        );
        return { text: `## Summary\nworker2=${worker2Outcome}` };
      }
      if (req.input.includes('ORCH_TURN_S191')) {
        return { text: await orchGate.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 20,
      });

      let approvalShows = 0;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) approvalShows += 1;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      void ctrl.run();

      // Start WorkSession orchestrator turn in background
      const orchHandle = app.workSessionRunner.dispatchTurn({
        title: 'S-191 deployment workflow',
        goal: 'ORCH_TURN_S191',
        input: 'ORCH_TURN_S191',
        style: 'sage',
      });
      await waitFor(
        () => app.workSessionRunner.isRunning(orchHandle.session.id),
        3000,
        'orchestrator session running',
      );

      // Create two Layer 3 worker tasks with disjoint target paths so B6 runs both concurrently
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: orchHandle.session.id,
        key: 'W1',
        title: 'Pull workflow image',
        objective: 'WORKER_ONE_SUDO (deploy/workflow-a/compose.yml)',
        roleId: 'fixer',
        status: 'pending',
      });
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: orchHandle.session.id,
        key: 'W2',
        title: 'Restart workflow container',
        objective: 'WORKER_TWO_SUDO (deploy/workflow-b/compose.yml)',
        roleId: 'fixer',
        status: 'pending',
      });

      // Dispatch both workers in background (simulating task_dispatch / soft-detached task_run)
      const dispatched = await app.sessionTasks.dispatchWave(orchHandle.session.id, {
        mode: 'batch',
        taskKeys: ['W1', 'W2'],
        concurrency: 2,
      });
      expect(dispatched.status).toBe('running');

      await worker1Asked.promise;
      await worker2Asked.promise;
      await waitFor(
        () => ctrl!.getPendingApprovalCount() === 2 && approvalShows === 1,
        3000,
        'both worker approvals pending and first card shown',
      );
      expect(ctrl.tui.hasOverlay()).toBe(true);

      // Orchestrator finishes its turn (status -> waiting, outcome -> completed) while workers are still awaiting approval!
      orchGate.resolve('Worker is awaiting your approval to run sudo deploy.');
      const finished = await orchHandle.promise;
      expect(finished.outcome).toBe('completed');
      expect(finished.session.status).toBe('waiting');

      // Give auto-summary debounce (> 20ms) time to fire if it were NOT properly deferred
      await new Promise((r) => setTimeout(r, 70));

      // Both worker approvals (1 active + 1 queued) MUST remain intact, ApprovalCard MUST still be open,
      // and auto-summary MUST NOT have run or disturbed the ApprovalCard!
      expect(worker1Outcome).toBeUndefined();
      expect(worker2Outcome).toBeUndefined();
      expect(ctrl.getPendingApprovalCount()).toBe(2);
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(autoSummaryCalls).toHaveLength(0);

      // Approve first worker -> resolves allow_once and pumps second worker's ApprovalCard.
      // W1 and W2 dispatch with concurrency: 2, so approval arrival order is non-deterministic.
      term.sendInput('y');
      await waitFor(
        () =>
          ((worker1Outcome === 'allow_once' && worker2Outcome === undefined) ||
            (worker2Outcome === 'allow_once' && worker1Outcome === undefined)) &&
          approvalShows === 2,
        3000,
        'first worker allow_once and second approval card shown',
      );
      expect(ctrl.getPendingApprovalCount()).toBe(1);
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(autoSummaryCalls).toHaveLength(0);

      // Approve second worker -> resolves allow_once, closes overlay, and lets auto-summary proceed afterwards
      term.sendInput('y');
      await waitFor(
        () => worker1Outcome === 'allow_once' && worker2Outcome === 'allow_once',
        3000,
        'both workers allow_once',
      );
      await app.sessionTasks.waitForDispatch(orchHandle.session.id, {
        runId: dispatched.runId,
        maxWaitMs: 3000,
      });
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);
      await waitFor(
        () => autoSummaryCalls.length === 1 && !ctrl!.isBusy(),
        3000,
        'auto-summary completed after approvals settled',
      );
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('still cancels the orchestrator own pending approval on non-terminal turn finish while promoting queued worker approval', async () => {
    const dir = await makeTempDir('orc-s191-orch-cancel-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      void ctrl.run();

      const ws = app.workSessions.createWorkSession({
        title: 'Orchestrator self-cancel test',
        goal: 'Cancel only transcriptSessionId on non-terminal finish',
        style: 'sage',
      });
      const workerSession = app.store.createSession({
        domainId: ws.domainId,
        kind: 'task_worker',
        title: 'Worker T1',
        cwd: ws.cwd,
        workSessionId: ws.id,
      });

      const internal = ctrl as unknown as {
        createPermissionPrompt: (source: {
          workSessionId?: string;
          sessionCode?: string;
          sessionTitle?: string;
          sessionId?: string;
          sessionKind?: 'main' | 'work' | 'task_worker';
        }) => (
          req: { requestId: string; toolName: string; toolKind: string; title?: string; input?: Record<string, unknown> },
          kind: string,
        ) => Promise<'allow_once' | 'allow_kind' | 'deny'>;
        handleWorkSessionRunnerEvent: (ev: { kind: 'finished'; event: WorkSessionFinishedEvent }) => void;
      };

      const orchPrompt = internal.createPermissionPrompt({
        workSessionId: ws.id,
        sessionCode: ws.code,
        sessionTitle: ws.title,
        sessionId: ws.transcriptSessionId,
        sessionKind: 'work',
      });
      const workerPrompt = internal.createPermissionPrompt({
        workSessionId: ws.id,
        sessionCode: ws.code,
        sessionTitle: ws.title,
        sessionId: workerSession.id,
        sessionKind: 'task_worker',
      });

      let orchResult: string | undefined;
      let workerResult: string | undefined;
      const orchPending = orchPrompt(
        { requestId: 'req_orch', toolName: 'run_command', toolKind: 'execute', title: 'orch cmd' },
        'execute',
      ).then((r) => {
        orchResult = r;
        return r;
      });
      const workerPending = workerPrompt(
        { requestId: 'req_worker', toolName: 'run_command', toolKind: 'execute', title: 'worker cmd' },
        'danger:privilege_escalation',
      ).then((r) => {
        workerResult = r;
        return r;
      });

      expect(ctrl.getPendingApprovalCount()).toBe(2);

      // Non-terminal finished (waiting + completed)
      const waitingWs = app.workSessions.transitionWorkSession(ws.id, 'waiting', {
        reason: 'Turn ended',
        actor: 'agent',
      }).session;
      internal.handleWorkSessionRunnerEvent({
        kind: 'finished',
        event: {
          session: waitingWs,
          outcome: 'completed',
          durationMs: 120,
        },
      });

      expect(await orchPending).toBe('deny');
      expect(orchResult).toBe('deny');
      // Worker's queued approval MUST survive and be promoted to active ApprovalCard
      expect(workerResult).toBeUndefined();
      expect(ctrl.getPendingApprovalCount()).toBe(1);
      expect(ctrl.tui.hasOverlay()).toBe(true);

      // Approving promoted worker approval succeeds cleanly
      term.sendInput('y');
      expect(await workerPending).toBe('allow_once');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('cancels all approvals (including workers) when WorkSession finishes in terminal or aborted state', async () => {
    const dir = await makeTempDir('orc-s191-terminal-cancel-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      void ctrl.run();

      const internal = ctrl as unknown as {
        createPermissionPrompt: (source: {
          workSessionId?: string;
          sessionCode?: string;
          sessionTitle?: string;
          sessionId?: string;
          sessionKind?: 'main' | 'work' | 'task_worker';
        }) => (
          req: { requestId: string; toolName: string; toolKind: string; title?: string; input?: Record<string, unknown> },
          kind: string,
        ) => Promise<'allow_once' | 'allow_kind' | 'deny'>;
        handleWorkSessionRunnerEvent: (ev: { kind: 'finished'; event: WorkSessionFinishedEvent }) => void;
      };

      const cases: Array<{
        label: string;
        status: 'waiting' | 'done' | 'failed' | 'cancelled' | 'paused';
        outcome: 'completed' | 'failed' | 'cancelled';
      }> = [
        { label: 'cancelled outcome', status: 'waiting', outcome: 'cancelled' },
        { label: 'done status', status: 'done', outcome: 'completed' },
        { label: 'failed status', status: 'failed', outcome: 'failed' },
        { label: 'cancelled status', status: 'cancelled', outcome: 'completed' },
        { label: 'paused status', status: 'paused', outcome: 'completed' },
      ];

      for (const tc of cases) {
        const ws = app.workSessions.createWorkSession({
          title: `Terminal case: ${tc.label}`,
          goal: tc.label,
          style: 'sage',
        });
        const workerSession = app.store.createSession({
          domainId: ws.domainId,
          kind: 'task_worker',
          title: `Worker (${tc.label})`,
          cwd: ws.cwd,
          workSessionId: ws.id,
        });

        const wPrompt = internal.createPermissionPrompt({
          workSessionId: ws.id,
          sessionCode: ws.code,
          sessionTitle: ws.title,
          sessionId: workerSession.id,
          sessionKind: 'task_worker',
        });
        const p1 = wPrompt(
          { requestId: `r1_${tc.label}`, toolName: 'run_command', toolKind: 'execute', title: 'cmd 1' },
          'execute',
        );
        const p2 = wPrompt(
          { requestId: `r2_${tc.label}`, toolName: 'run_command', toolKind: 'execute', title: 'cmd 2' },
          'execute',
        );
        expect(ctrl.getPendingApprovalCount()).toBe(2);

        const updatedWs = app.store.updateWorkSession(ws.id, { status: tc.status });
        internal.handleWorkSessionRunnerEvent({
          kind: 'finished',
          event: {
            session: updatedWs,
            outcome: tc.outcome,
            durationMs: 50,
          },
        });

        expect(await p1).toBe('deny');
        expect(await p2).toBe('deny');
        expect(ctrl.getPendingApprovalCount()).toBe(0);
        expect(ctrl.tui.hasOverlay()).toBe(false);
      }
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('cleans up orphan worker approvals when the worker task itself finishes or fails without disturbing sibling workers', async () => {
    const dir = await makeTempDir('orc-s191-worker-cleanup-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      void ctrl.run();

      const ws = app.workSessions.createWorkSession({
        title: 'Worker cleanup test',
        goal: 'No orphan approval cards on task_failed / task_finished',
        style: 'sage',
      });
      const taskA = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'TA',
        title: 'Task A',
        status: 'in_progress',
        createWorkerSession: {
          domainId: ws.domainId,
          workSessionId: ws.id,
          cwd: ws.cwd,
        },
      });
      const taskB = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'TB',
        title: 'Task B',
        status: 'in_progress',
        createWorkerSession: {
          domainId: ws.domainId,
          workSessionId: ws.id,
          cwd: ws.cwd,
        },
      });
      expect(taskA.workerSessionId).toBeTruthy();
      expect(taskB.workerSessionId).toBeTruthy();

      const internal = ctrl as unknown as {
        createPermissionPrompt: (source: {
          workSessionId?: string;
          sessionCode?: string;
          sessionTitle?: string;
          sessionId?: string;
          sessionKind?: 'main' | 'work' | 'task_worker';
        }) => (
          req: { requestId: string; toolName: string; toolKind: string; title?: string; input?: Record<string, unknown> },
          kind: string,
        ) => Promise<'allow_once' | 'allow_kind' | 'deny'>;
      };

      const promptA = internal.createPermissionPrompt({
        workSessionId: ws.id,
        sessionCode: ws.code,
        sessionTitle: ws.title,
        sessionId: taskA.workerSessionId!,
        sessionKind: 'task_worker',
      });
      const promptB = internal.createPermissionPrompt({
        workSessionId: ws.id,
        sessionCode: ws.code,
        sessionTitle: ws.title,
        sessionId: taskB.workerSessionId!,
        sessionKind: 'task_worker',
      });

      let resultB: string | undefined;
      const pendingA = promptA(
        { requestId: 'req_ta', toolName: 'run_command', toolKind: 'execute', title: 'cmd A' },
        'execute',
      );
      const pendingB = promptB(
        { requestId: 'req_tb', toolName: 'run_command', toolKind: 'execute', title: 'cmd B' },
        'execute',
      ).then((r) => {
        resultB = r;
        return r;
      });

      expect(ctrl.getPendingApprovalCount()).toBe(2);

      // Emit task_failed for TA via SessionTaskService internal emitter -> cancels TA only, preserves TB
      (
        app.sessionTasks as unknown as {
          emit: (ev: unknown) => void;
        }
      ).emit({
        kind: 'task_failed',
        workSessionId: ws.id,
        sessionCode: ws.code,
        task: taskA,
        error: 'worker A crashed',
      });

      expect(await pendingA).toBe('deny');
      expect(resultB).toBeUndefined();
      expect(ctrl.getPendingApprovalCount()).toBe(1);
      expect(ctrl.tui.hasOverlay()).toBe(true);

      // Emit task_finished for TB -> cancels TB cleanly, zero orphans remaining
      (
        app.sessionTasks as unknown as {
          emit: (ev: unknown) => void;
        }
      ).emit({
        kind: 'task_finished',
        workSessionId: ws.id,
        sessionCode: ws.code,
        task: taskB,
      });

      expect(await pendingB).toBe('deny');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('cancels orchestrator own approval dispatched via real TUI dispatchWorkSessionInBackground on non-terminal finish while keeping taskKey-resolved worker approval alive', async () => {
    const dir = await makeTempDir('orc-s191-tui-dispatch-');
    let danglingOrchPermPromise: Promise<'allow_once' | 'allow_kind' | 'deny'> | undefined;
    const orchAsked = new Deferred<void>();
    const orchGate = new Deferred<string>();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('TUI_ORCH_SELF_PERM') && req.onAskPermission) {
        // Trigger an orchestrator permission prompt via the real TUI dispatchWorkSessionInBackground provider
        danglingOrchPermPromise = req.onAskPermission(
          {
            requestId: 'req_tui_orch',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'orchestrator own command',
            input: { command: 'echo orch' },
          },
          'execute',
        );
        orchAsked.resolve();
        // Orchestrator turn finishes without awaiting the dangling prompt (e.g. tool timed out / returned)
        return { text: await orchGate.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      void ctrl.run();

      // Dispatch through real TUI handleSubmit -> dispatchWorkSessionInBackground
      await ctrl.handleSubmit('TUI_ORCH_SELF_PERM');
      await orchAsked.promise;
      await waitFor(() => ctrl!.getPendingApprovalCount() === 1, 3000, 'orchestrator permission prompt pending');

      const ws = app.workSessions.listWorkSessions('default')[0]!;
      expect(ws).toBeDefined();

      // Create a Layer 3 task with a workerSessionId and obtain an IPC scoped prompt with ONLY taskKey (no sessionId)
      const task = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'W-IPC',
        title: 'IPC scoped worker',
        status: 'in_progress',
        createWorkerSession: {
          domainId: ws.domainId,
          workSessionId: ws.id,
          cwd: ws.cwd,
        },
      });
      expect(task.workerSessionId).toBeTruthy();
      expect(task.workerSessionId).not.toBe(ws.transcriptSessionId);

      const ipc = await (
        ctrl as unknown as {
          ensureIpcServer: () => Promise<{
            options?: unknown;
          }>;
        }
      ).ensureIpcServer();
      const onAskFromIpc = (
        ipc as unknown as {
          options: {
            onAskPermission: (scope?: {
              workSessionId?: string;
              sessionCode?: string;
              taskKey?: string;
            }) =>
              | ((
                  req: { requestId: string; toolName: string; toolKind: string; title?: string },
                  kind: string,
                ) => Promise<'allow_once' | 'allow_kind' | 'deny'>)
              | undefined;
          };
        }
      ).options.onAskPermission({
        workSessionId: ws.id,
        sessionCode: ws.code,
        taskKey: 'W-IPC',
      });
      expect(onAskFromIpc).toBeDefined();

      let ipcWorkerResult: string | undefined;
      const ipcWorkerPending = onAskFromIpc!(
        { requestId: 'req_ipc_worker', toolName: 'run_command', toolKind: 'execute', title: 'worker via ipc' },
        'danger:privilege_escalation',
      ).then((r) => {
        ipcWorkerResult = r;
        return r;
      });
      expect(ctrl.getPendingApprovalCount()).toBe(2);

      // Finish orchestrator turn (non-terminal waiting/completed)
      orchGate.resolve('Orchestrator turn completed.');
      await app.workSessionRunner.waitForSessions([ws.code]);

      // Orchestrator's own approval MUST be cancelled ('deny') because dispatchWorkSessionInBackground passed sessionId: ws.transcriptSessionId
      expect(await danglingOrchPermPromise).toBe('deny');
      // Worker's approval resolved by taskKey -> workerSessionId MUST survive and be promoted to active ApprovalCard
      expect(ipcWorkerResult).toBeUndefined();
      expect(ctrl.getPendingApprovalCount()).toBe(1);
      expect(ctrl.tui.hasOverlay()).toBe(true);

      term.sendInput('y');
      expect(await ipcWorkerPending).toBe('allow_once');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('cleans up pending worker approvals when aborted via AbortSignal (runTask & chatWithTaskWorker) or cancelActiveDispatches without leaving orphan overlays', async () => {
    const dir = await makeTempDir('orc-s191-abort-cleanup-');
    const abortWorkerAsked = new Deferred<void>();
    const dispatchWorkerAsked = new Deferred<void>();
    const chatWorkerAsked = new Deferred<void>();
    let abortWorkerOutcome: string | undefined;
    let dispatchWorkerOutcome: string | undefined;
    let chatWorkerOutcome: string | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('ABORT_VIA_SIGNAL_WORKER') && req.onAskPermission) {
        abortWorkerAsked.resolve();
        abortWorkerOutcome = await req.onAskPermission(
          {
            requestId: 'req_abort_sig',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'sudo abort signal cmd',
            input: { command: 'sudo echo abort' },
          },
          'danger:privilege_escalation',
        );
        return { text: `## Summary\noutcome=${abortWorkerOutcome}` };
      }
      if (req.input.includes('CANCEL_DISPATCH_WORKER') && req.onAskPermission) {
        dispatchWorkerAsked.resolve();
        dispatchWorkerOutcome = await req.onAskPermission(
          {
            requestId: 'req_cancel_dispatch',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'sudo cancel dispatch cmd',
            input: { command: 'sudo echo dispatch' },
          },
          'danger:privilege_escalation',
        );
        return { text: `## Summary\noutcome=${dispatchWorkerOutcome}` };
      }
      if (req.input.includes('CHAT_ABORT_WORKER') && req.onAskPermission) {
        chatWorkerAsked.resolve();
        chatWorkerOutcome = await req.onAskPermission(
          {
            requestId: 'req_chat_abort',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'sudo chat abort cmd',
            input: { command: 'sudo echo chat' },
          },
          'danger:privilege_escalation',
        );
        return { text: `outcome=${chatWorkerOutcome}` };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      void ctrl.run();

      const ws = app.workSessions.createWorkSession({
        title: 'Worker abort & cancelActiveDispatches test',
        goal: 'Ensure zero orphan approvals on worker abort',
        style: 'sage',
      });

      // (1) Direct runTask aborted via AbortSignal while blocked on ApprovalCard
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'W_ABORT',
        title: 'Abortable worker',
        objective: 'ABORT_VIA_SIGNAL_WORKER',
        roleId: 'fixer',
        status: 'pending',
      });
      const ac1 = new AbortController();
      const runPromise1 = app.sessionTasks.runTask(ws.id, 'W_ABORT', { signal: ac1.signal });
      await abortWorkerAsked.promise;
      await waitFor(
        () => ctrl!.getPendingApprovalCount() === 1 && ctrl!.tui.hasOverlay(),
        3000,
        'abort worker approval pending',
      );

      ac1.abort(new Error('caller cancelled worker'));
      await expect(runPromise1).rejects.toThrow();
      expect(abortWorkerOutcome).toBe('deny');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // (2) Background dispatchWave worker cancelled via cancelActiveDispatches(ws.id)
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'W_DISPATCH',
        title: 'Dispatched worker',
        objective: 'CANCEL_DISPATCH_WORKER',
        roleId: 'fixer',
        status: 'pending',
      });
      const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
        mode: 'single',
        taskRef: 'W_DISPATCH',
      });
      expect(dispatched.status).toBe('running');
      await dispatchWorkerAsked.promise;
      await waitFor(
        () => ctrl!.getPendingApprovalCount() === 1 && ctrl!.tui.hasOverlay(),
        3000,
        'dispatch worker approval pending',
      );

      app.sessionTasks.cancelActiveDispatches(ws.id);
      await waitFor(() => dispatchWorkerOutcome === 'deny', 3000, 'dispatch worker approval denied');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // (3) chatWithTaskWorker aborted via AbortSignal while blocked on ApprovalCard
      const ac3 = new AbortController();
      const chatPromise = app.sessionTasks.chatWithTaskWorker(ws.id, 'W_DISPATCH', 'CHAT_ABORT_WORKER', {
        signal: ac3.signal,
      });
      await chatWorkerAsked.promise;
      await waitFor(
        () => ctrl!.getPendingApprovalCount() === 1 && ctrl!.tui.hasOverlay(),
        3000,
        'chat worker approval pending',
      );

      ac3.abort(new Error('caller cancelled worker chat'));
      await chatPromise.catch(() => {});
      expect(chatWorkerOutcome).toBe('deny');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});

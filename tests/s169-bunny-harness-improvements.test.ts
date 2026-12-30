import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import type {
  AcpHarness,
  HarnessRunOptions,
  HarnessRunRequest,
  HarnessRunResult,
  PermissionDecision,
} from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HarnixBridge,
  defaultHarnixSettings,
  type AgentExecutionPort,
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  DEFAULT_HANDOFF_LEAD_MAX_CHARS,
  ORC_HANDOFF_SUMMARIZER_MARKER,
  classifyHandoffInterruptLevel,
  extractHandoffLeadParagraph,
} from '../src/app/session-handoff-service.js';
import {
  DEFAULT_AUTO_SUMMARY_DEBOUNCE_MS,
  OrcTuiController,
} from '../src/cli/tui/app.js';
import { ConcurrencySemaphore } from '../src/domain/concurrency.js';
import {
  clipHeadTail,
  detectTruncatedOutput,
  runDeliveryPreflightCheck,
} from '../src/domain/delivery-preflight.js';
import {
  HANDOFF_INTERRUPT_LEVELS,
  type SessionHandoffView,
} from '../src/domain/types.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openBridges: HarnixBridge[] = [];

function makeTempDir(prefix = 'orc-s169-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason?: unknown) => void;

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
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 140, rows = 38) {
    this.columns = columns;
    this.rows = rows;
  }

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

interface CustomFakeResponse {
  readonly text: string;
  readonly stopReason?: HarnessRunResult['stopReason'];
}

class FlexibleFakeBridge implements AgentExecutionPort {
  readonly calls: ExecuteAgentRequest[] = [];

  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
    ) => Promise<CustomFakeResponse> | CustomFakeResponse,
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    this.calls.push(request);
    const out = await this.handler(request);
    return {
      result: {
        runId: `run_${Date.now()}_${this.calls.length}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: out.stopReason ?? 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0, inputTokens: 20, outputTokens: 20, totalTokens: 40 },
      },
      warnings: [],
    };
  }

  listDescriptors() {
    return [];
  }
  async discoverLocalAcpAgents() {
    return [];
  }
  async probe() {
    return { ok: true, kind: 'native' as const, message: 'ok' };
  }
  async probeAcpModels() {
    return { availableModels: [], source: 'none' as const };
  }
  async closeSession(): Promise<void> {}
  async closeAll(): Promise<void> {}
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

function makeAcpSettings(maxConcurrentSessions = 1) {
  const settings = defaultHarnixSettings();
  return {
    ...settings,
    defaultKind: 'acp' as const,
    acp: {
      ...settings.acp,
      defaultAgentId: 'antigravity',
      maxConcurrentSessions,
      agents: {
        ...settings.acp.agents,
        antigravity: {
          id: 'antigravity',
          name: 'Antigravity',
          enabled: true,
          command: '/bin/true',
          args: ['acp'],
          envPassthrough: [],
          initTimeoutMs: 5000,
          promptTimeoutMs: 0,
          idleTimeoutMs: 120000,
          idleTimeoutAction: 'warn' as const,
          permission: {
            mode: 'ask' as const,
            allowRead: true,
            allowSearch: true,
            allowFetch: false,
            allowWrite: false,
            allowExecute: false,
          },
          cwdPolicy: 'workspace' as const,
        },
      },
    },
  };
}

function makeFakeAcpHarness(options?: {
  readonly maxConcurrentSessions?: number;
  readonly onRun?: (
    req: HarnessRunRequest,
    runOptions?: HarnessRunOptions,
  ) => Promise<string | void> | string | void;
}): AcpHarness {
  const sessions = new Map<string, string>();
  const maxConcurrent = options?.maxConcurrentSessions ?? 6;
  return {
    hasSessionCapacity(sessionId?: string): boolean {
      if (sessionId && sessions.has(sessionId)) return true;
      return sessions.size < maxConcurrent;
    },
    listSessionIds(): string[] {
      return [...sessions.keys()];
    },
    getRemoteSessionId(sessionId: string): string | undefined {
      return sessions.get(sessionId);
    },
    getSessionModels(): undefined {
      return undefined;
    },
    getCachedModels(): undefined {
      return undefined;
    },
    async run(
      req: HarnessRunRequest,
      runOptions?: HarnessRunOptions,
    ): Promise<HarnessRunResult> {
      const sid = req.sessionId ?? 'ephemeral';
      sessions.set(sid, `remote_${sid}`);
      const customText = options?.onRun ? await options.onRun(req, runOptions) : undefined;
      return {
        runId: `run_${sid}`,
        sessionId: sid,
        text: typeof customText === 'string' ? customText : `ok:${req.input}`,
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0 },
      };
    },
    async closeSession(sessionId: string): Promise<void> {
      sessions.delete(sessionId);
    },
    async close(): Promise<void> {
      sessions.clear();
    },
  } as unknown as AcpHarness;
}

function makeHandoffView(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = new Date().toISOString();
  return {
    id: 'hnd_test_1',
    domainId: 'dom_personal',
    workSessionId: 'wses_1',
    workSessionStatus: 'done',
    outcome: 'done',
    headline: '已完成目标重构与全量单测验证',
    summaryMarkdown: '**结论**：已完成模块重构，单测全绿。',
    artifacts: [],
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 1200,
    createdAt: now,
    updatedAt: now,
    sessionCode: 'S-1',
    sessionTitle: '重构任务',
    currentSessionStatus: 'done',
    ...overrides,
  };
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (openBridges.length > 0) {
    await openBridges.pop()!.closeAll();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-169: Bunny Harness Improvements (Items 1–5)', () => {
  // ---------------------------------------------------------------------------
  // Item 1: buildWorkerBrief verbatim session.goal + latest SessionCheckpoint
  // ---------------------------------------------------------------------------
  describe('Item 1: Worker brief verbatim goal & latest SessionCheckpoint injection', () => {
    it('deterministically injects session.goal (clipped head+tail <=1200) and latest SessionCheckpoint constraints/decisions into buildWorkerBrief()', async () => {
      const dir = makeTempDir('orc-s169-item1-');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/out.ts'), 'export const ok = true;\n', 'utf8');

      const capturedInputs: string[] = [];
      const bridge = new FlexibleFakeBridge((req) => {
        capturedInputs.push(req.input);
        return { text: '## Summary\nImplemented cleanly.\n## Artifacts\n- src/out.ts' };
      });
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProvider(app);

      // 1) Normal goal + versioned checkpoints (must inject LATEST checkpoint only)
      const ws1 = app.workSessions.createWorkSession({
        title: 'Checkpoint brief test',
        goal: '实现 S-169 Worker 简报直传，保留用户原话与硬约束。',
        cwd: dir,
        useWorktree: false,
      });
      app.checkpoints.saveCheckpoint(ws1.id, {
        stage: 'waiting',
        confirmedIntent: 'OLD_INTENT_V1',
        criterion: 'OLD_CRITERION_V1',
        decisions: ['OLD_DECISION_V1'],
        blockers: ['OLD_BLOCKER_V1'],
        nextAction: 'refine plan',
        contextSummary: 'v1',
      });
      app.checkpoints.saveCheckpoint(ws1.id, {
        stage: 'active',
        confirmedIntent: 'CONFIRMED_INTENT_V2: Keep SQLite schema untouched',
        criterion: 'CRITERION_V2: pnpm typecheck && pnpm test 100% green',
        decisions: ['DECISION_A: Use clipHeadTail <= 1200 chars', 'DECISION_B: Zero-token preflight'],
        blockers: ['BLOCKER_X: Avoid touching T3 files'],
        nextAction: 'run T2',
        contextSummary: 'v2',
      });
      app.sessionTasks.upsertTask('work_session', ws1.id, {
        key: 'T1',
        title: 'Implement core',
        objective: 'Write code',
        roleId: 'fixer',
      });

      await app.sessionTasks.runTask(ws1.id, 'T1');
      const brief1 = capturedInputs[0]!;
      expect(brief1).toContain('## User Original Request (Verbatim)');
      expect(brief1).toContain('实现 S-169 Worker 简报直传，保留用户原话与硬约束。');
      expect(brief1).toContain('## Confirmed Constraints & Decisions');
      expect(brief1).toContain('CONFIRMED_INTENT_V2: Keep SQLite schema untouched');
      expect(brief1).toContain('CRITERION_V2: pnpm typecheck && pnpm test 100% green');
      expect(brief1).toContain('DECISION_A: Use clipHeadTail <= 1200 chars');
      expect(brief1).toContain('DECISION_B: Zero-token preflight');
      expect(brief1).toContain('BLOCKER_X: Avoid touching T3 files');
      expect(brief1).not.toContain('OLD_INTENT_V1');
      expect(brief1).not.toContain('OLD_DECISION_V1');

      // 2) Super-long goal (>2500 chars): must clip head+tail to <=1200 chars preserving BOTH head and tail
      const longHead = 'HEAD_ANCHOR_REQUIREMENT: Build deterministic harness.';
      const longTail = 'TAIL_ANCHOR_CONSTRAINT: Zero schema migrations allowed.';
      const longGoal = `${longHead}\n${'middle context details. '.repeat(120)}\n${longTail}`;
      expect(longGoal.length).toBeGreaterThan(2500);

      const clipped = clipHeadTail(longGoal, 1200);
      expect(clipped.length).toBeLessThanOrEqual(1200);
      expect(clipped).toContain(longHead);
      expect(clipped).toContain(longTail);

      const ws2 = app.workSessions.createWorkSession({
        title: 'Long goal brief test',
        goal: longGoal,
        cwd: dir,
        useWorktree: false,
      });
      app.sessionTasks.upsertTask('work_session', ws2.id, {
        key: 'T1',
        title: 'Execute with long goal',
        objective: 'Check clipped goal injection',
        roleId: 'fixer',
      });
      await app.sessionTasks.runTask(ws2.id, 'T1');
      const brief2 = capturedInputs[1]!;
      const verbatimMatch =
        /## User Original Request \(Verbatim\)\n([\s\S]*?)(?=\n## |$)/u.exec(brief2);
      expect(verbatimMatch?.[1]).toBeTruthy();
      expect(verbatimMatch![1]!.trim().length).toBeLessThanOrEqual(1200);
      expect(verbatimMatch![1]).toContain(longHead);
      expect(verbatimMatch![1]).toContain(longTail);
    });
  });

  // ---------------------------------------------------------------------------
  // Item 2: ConcurrencySemaphore.yieldDuring & HarnixBridge approval slot yield
  // ---------------------------------------------------------------------------
  describe('Item 2: ConcurrencySemaphore.yieldDuring() & HarnixBridge approval slot release/timeout', () => {
    it('releases and re-acquires permits cleanly across normal yield, thrown errors, and AbortSignal cancellation without leaking activeCount', async () => {
      const sem = new ConcurrencySemaphore(1);

      // 2a) Normal yield lets queued Task B run immediately, then A re-acquires and finishes cleanly
      const order: string[] = [];
      const aYielded = new Deferred<void>();
      const allowAFinishYield = new Deferred<void>();

      const taskA = sem.run(async () => {
        order.push('A:start');
        expect(sem.activeCount).toBe(1);
        const val = await sem.yieldDuring(async () => {
          order.push('A:yielded');
          aYielded.resolve();
          await allowAFinishYield.promise;
          return 'approved';
        });
        order.push(`A:resumed:${val}`);
        expect(sem.activeCount).toBe(1);
        return val;
      });

      await aYielded.promise;
      expect(sem.activeCount).toBe(0);

      const taskB = sem.run(async () => {
        order.push('B:run');
        expect(sem.activeCount).toBe(1);
        return 'b-done';
      });
      expect(await taskB).toBe('b-done');
      expect(sem.activeCount).toBe(0);

      allowAFinishYield.resolve();
      expect(await taskA).toBe('approved');
      expect(sem.activeCount).toBe(0);
      expect(sem.waitingCount).toBe(0);
      expect(order).toEqual(['A:start', 'A:yielded', 'B:run', 'A:resumed:approved']);

      // 2b) Error thrown inside yieldDuring re-acquires and releases cleanly without leaking
      await expect(
        sem.run(async () => {
          await sem.yieldDuring(async () => {
            expect(sem.activeCount).toBe(0);
            throw new Error('boom inside yield');
          });
        }),
      ).rejects.toThrow('boom inside yield');
      expect(sem.activeCount).toBe(0);
      expect(sem.waitingCount).toBe(0);

      // 2c) AbortSignal cancelled while Task A is queued to re-acquire MUST NOT double-release Task B's slot
      const aInYield = new Deferred<void>();
      const aFinishYield = new Deferred<void>();
      const bRunning = new Deferred<void>();
      const bRelease = new Deferred<void>();
      const acA = new AbortController();

      const abortedA = sem.run(async () => {
        await sem.yieldDuring(async () => {
          aInYield.resolve();
          await aFinishYield.promise;
        }, acA.signal);
      }, acA.signal);

      await aInYield.promise;
      const runningB = sem.run(async () => {
        bRunning.resolve();
        await bRelease.promise;
        return 'b-intact';
      });
      await bRunning.promise;
      expect(sem.activeCount).toBe(1);

      // Let A exit fn and enter re-acquire wait queue behind B
      aFinishYield.resolve();
      await waitFor(() => sem.waitingCount === 1);

      // Abort A while queued -> A fails cleanly, B still owns the single active permit
      acA.abort();
      await expect(abortedA).rejects.toThrow(/cancelled/iu);
      expect(sem.activeCount).toBe(1);
      expect(sem.waitingCount).toBe(0);

      // Release B -> activeCount drops cleanly to 0 (no underflow / leak)
      bRelease.resolve();
      expect(await runningB).toBe('b-intact');
      expect(sem.activeCount).toBe(0);
      expect(sem.waitingCount).toBe(0);
    });

    it('handles parallel sibling yieldDuring calls on the same permit without premature re-acquire and rejects yieldDuring() called outside run()', async () => {
      const sem = new ConcurrencySemaphore(1);

      // Calling sem.yieldDuring() outside sem.run() must explicitly fail without corrupting activeCount
      const rawRelease = await sem.acquire();
      expect(sem.activeCount).toBe(1);
      await expect(sem.yieldDuring(async () => 'nope')).rejects.toThrow(
        /yieldDuring\(\) must be called inside run\(\) or via SemaphorePermit\.yieldDuring\(\)/u,
      );
      expect(sem.activeCount).toBe(1);
      rawRelease();
      expect(sem.activeCount).toBe(0);

      // Parallel sibling yields on the same ManagedSemaphorePermit:
      // Y1 enters first and exits first while Y2 is still blocked -> slot stays released until Y2 also exits!
      const y1Entered = new Deferred<void>();
      const y1Release = new Deferred<void>();
      const y2Entered = new Deferred<void>();
      const y2Release = new Deferred<void>();
      let acquireCallsDuringRun = 0;
      const origAcquire = sem.acquire.bind(sem);
      sem.acquire = async (signal?: AbortSignal) => {
        acquireCallsDuringRun += 1;
        return origAcquire(signal);
      };

      const runPromise = sem.run(async (permit) => {
        expect(sem.activeCount).toBe(1);
        const y1 = permit.yieldDuring(async () => {
          y1Entered.resolve();
          await y1Release.promise;
          return 'y1';
        });
        const y2 = permit.yieldDuring(async () => {
          y2Entered.resolve();
          await y2Release.promise;
          return 'y2';
        });

        await Promise.all([y1Entered.promise, y2Entered.promise]);
        expect(sem.activeCount).toBe(0);
        expect(permit.held).toBe(false);

        // Y1 exits FIRST while Y2 is still waiting: MUST NOT re-acquire yet!
        y1Release.resolve();
        expect(await y1).toBe('y1');
        expect(sem.activeCount).toBe(0);
        expect(permit.held).toBe(false);

        // Another task can still use the yielded slot while Y2 is blocked!
        const siblingB = await sem.run(async () => 'b-during-y2');
        expect(siblingB).toBe('b-during-y2');
        expect(sem.activeCount).toBe(0);

        // Now release Y2 -> single re-acquire restores permit
        y2Release.resolve();
        expect(await y2).toBe('y2');
        expect(sem.activeCount).toBe(1);
        expect(permit.held).toBe(true);
        return 'both-done';
      });

      expect(await runPromise).toBe('both-done');
      // 1 initial acquire for outer run + 1 for siblingB + 1 single re-acquire after both Y1 & Y2 exited = 3
      expect(acquireCallsDuringRun).toBe(3);
      expect(sem.activeCount).toBe(0);
      expect(sem.waitingCount).toBe(0);
    });

    it('yields ACP concurrency slot during onAskPermission wait (maxConcurrentSessions=1) so Session B runs immediately, while protecting Session A from eviction', async () => {
      const aAskEntered = new Deferred<void>();
      const aAskGate = new Deferred<'allow_once' | 'allow_kind' | 'deny'>();
      let aDecision: PermissionDecision | undefined;
      const events: string[] = [];

      const bridge = new HarnixBridge(new MemorySecretStore(), {
        defaultIdleTtlMs: 0,
        workerIdleTtlMs: 0,
        createAcpHarness: (params) =>
          makeFakeAcpHarness({
            maxConcurrentSessions: params.settings.acp.maxConcurrentSessions,
            onRun: async (req, runOptions) => {
              if (req.sessionId === 'ses_A') {
                events.push('A:start');
                aDecision = await runOptions?.onPermission?.(
                  {
                    requestId: 'perm_A_1',
                    toolName: 'write_file',
                    toolKind: 'edit',
                    title: 'Write src/a.ts',
                    input: { path: 'src/a.ts' },
                    options: [
                      { optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' },
                      { optionId: 'opt_deny', name: 'Deny', kind: 'reject_once' },
                    ],
                  },
                  runOptions.signal ?? new AbortController().signal,
                );
                events.push(`A:done:${aDecision?.outcome}`);
                return 'A-finished';
              }
              events.push('B:run');
              return 'B-finished';
            },
          }),
      });
      openBridges.push(bridge);

      const settings = makeAcpSettings(1);

      const execA = bridge.execute({
        concurrencyLane: 'default',
        sessionId: 'ses_A',
        cwd: '/tmp',
        input: 'run A',
        binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'ask' },
        settings,
        onAskPermission: async () => {
          aAskEntered.resolve();
          return aAskGate.promise;
        },
      });

      await aAskEntered.promise;

      // While A is blocked on human approval: slot is released (activeCount===0) yet A remains inFlight
      expect(bridge.getAcpSemaphoreStats('antigravity', 'default')?.activeCount).toBe(0);
      expect(bridge.getPoolStats('antigravity').inFlightConnections).toBe(1);

      // Session B immediately acquires the yielded slot and finishes while A is still waiting!
      const resB = await bridge.execute({
        concurrencyLane: 'default',
        sessionId: 'ses_B',
        cwd: '/tmp',
        input: 'run B',
        binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
        settings,
      });
      expect(resB.result.text).toBe('B-finished');
      expect(bridge.getPoolStats('antigravity').evictedByCapacity).toBe(0);
      expect(bridge.getPoolStats('antigravity').inFlightConnections).toBe(1);

      // Now approve A -> A re-acquires slot, receives allow decision, finishes cleanly, activeCount===0
      aAskGate.resolve('allow_once');
      const resA = await execA;
      expect(resA.result.text).toBe('A-finished');
      expect(aDecision?.outcome).toBe('allow');
      expect(events).toEqual(['A:start', 'B:run', 'A:done:allow']);
      expect(bridge.getAcpSemaphoreStats('antigravity', 'default')?.activeCount).toBe(0);
      expect(bridge.getAcpSemaphoreStats('antigravity', 'default')?.waitingCount).toBe(0);
      expect(bridge.getPoolStats('antigravity').inFlightConnections).toBe(0);
    });

    it('fails closed with reason approval_wait_timeout when approvalWaitTimeoutMs expires (bridge default and per-request override)', async () => {
      const observedDecisions: PermissionDecision[] = [];

      const bridge = new HarnixBridge(new MemorySecretStore(), {
        defaultIdleTtlMs: 0,
        approvalWaitTimeoutMs: 35,
        createAcpHarness: (params) =>
          makeFakeAcpHarness({
            maxConcurrentSessions: params.settings.acp.maxConcurrentSessions,
            onRun: async (_req, runOptions) => {
              const decision = await runOptions?.onPermission?.(
                {
                  requestId: 'perm_timeout',
                  toolName: 'execute_command',
                  toolKind: 'execute',
                  title: 'Run shell',
                  input: { command: 'rm -rf tmp' },
                  options: [
                    { optionId: 'allow_1', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
                  ],
                },
                runOptions.signal ?? new AbortController().signal,
              );
              if (decision) observedDecisions.push(decision);
              return `decision:${decision?.outcome}:${decision?.reason ?? ''}`;
            },
          }),
      });
      openBridges.push(bridge);

      const settings = makeAcpSettings(1);

      // 1) Bridge-level default approvalWaitTimeoutMs
      const res1 = await bridge.execute({
        sessionId: 'ses_timeout_default',
        cwd: '/tmp',
        input: 'needs approval',
        binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'ask' },
        settings,
        onAskPermission: () => new Promise(() => {}),
      });
      expect(res1.result.text).toBe('decision:deny:approval_wait_timeout');
      expect(observedDecisions[0]).toEqual({
        outcome: 'deny',
        optionId: 'deny_1',
        reason: 'approval_wait_timeout',
      });
      expect(bridge.getAcpSemaphoreStats('antigravity', 'default')?.activeCount).toBe(0);

      // 2) Per-request approvalWaitTimeoutMs override
      const res2 = await bridge.execute({
        sessionId: 'ses_timeout_req',
        cwd: '/tmp',
        input: 'needs approval with override',
        binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'ask' },
        settings,
        approvalWaitTimeoutMs: 25,
        onAskPermission: () => new Promise(() => {}),
      });
      expect(res2.result.text).toBe('decision:deny:approval_wait_timeout');
      expect(observedDecisions[1]?.outcome).toBe('deny');
      expect(observedDecisions[1]?.reason).toBe('approval_wait_timeout');
      expect(bridge.getAcpSemaphoreStats('antigravity', 'default')?.activeCount).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Item 3: detectTruncatedOutput, runDeliveryPreflightCheck, runTask continuation & preflightWarnings
  // ---------------------------------------------------------------------------
  describe('Item 3: Zero-token delivery preflight check & L0 single-shot truncation continuation', () => {
    it('detectTruncatedOutput() catches max_tokens and unclosed code fences without false positives on normal text', () => {
      expect(detectTruncatedOutput('partial output', 'max_tokens')).toMatchObject({
        truncated: true,
        reason: 'max_tokens',
      });
      expect(
        detectTruncatedOutput('Here is the patch:\n```ts\nexport function f() {\n  return 1;', 'completed'),
      ).toMatchObject({
        truncated: true,
        reason: 'unclosed_code_fence',
      });
      expect(
        detectTruncatedOutput('Config:\n~~~yaml\nfoo: bar\n', 'completed'),
      ).toMatchObject({
        truncated: true,
        reason: 'unclosed_code_fence',
      });

      // Normal outputs must NOT trigger false positives
      expect(
        detectTruncatedOutput(
          'All done.\nInline ```code``` works.\n```ts\nconst x = 1;\n```\n````md\n```ts\nconst y = 2;\n```\n````\n',
          'completed',
        ).truncated,
      ).toBe(false);
      expect(detectTruncatedOutput('Simple plain summary without code blocks.', 'completed').truncated).toBe(
        false,
      );
    });

    it('runDeliveryPreflightCheck() flags missing repo files & strong placeholders, skips URLs/globs/deleted annotations, and honors checkFilesystem=false', () => {
      const dir = makeTempDir('orc-s169-preflight-');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/real.ts'), 'export const real = 1;\n', 'utf8');

      const replyWithPlaceholders = [
        '## Summary',
        'Updated handlers:',
        '```ts',
        '// ... existing code ...',
        '/* ... rest of file ... */',
        '```',
        '```py',
        '# ... rest of implementation ...',
        '```',
      ].join('\n');

      const res = runDeliveryPreflightCheck({
        cwd: dir,
        replyText: replyWithPlaceholders,
        declaredArtifacts: [
          'src/real.ts',
          'src/ghost.ts',
          'https://example.com/docs/spec',
          'src/**/*.ts',
          'src/legacy.ts (deleted)',
          'src/removed.ts — removed',
        ],
        checkFilesystem: true,
      });

      expect(res.truncated).toBe(false);
      expect(res.missingArtifacts).toEqual(['src/ghost.ts']);
      expect(res.placeholderHits.length).toBeGreaterThanOrEqual(3);
      expect(res.warnings.some((w) => w.includes('src/ghost.ts'))).toBe(true);
      expect(res.warnings.some((w) => w.includes('truncation placeholder'))).toBe(true);

      // Readonly role skips filesystem existence check
      const readonlyRes = runDeliveryPreflightCheck({
        cwd: dir,
        replyText: '## Summary\n// Handle existing code path cleanly.\nAll reviewed.',
        declaredArtifacts: ['src/ghost.ts'],
        checkFilesystem: false,
      });
      expect(readonlyRes.missingArtifacts).toEqual([]);
      expect(readonlyRes.placeholderHits).toEqual([]);
      expect(readonlyRes.warnings).toEqual([]);
    });

    it('runTask() silently continues at most 1 time on the same workerSessionId when truncated, propagates preflightWarnings to TaskWaveTaskReport, and skips disk checks for readonly roles', async () => {
      const dir = makeTempDir('orc-s169-item3-run-');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/continued.ts'), 'export const c = 1;\n', 'utf8');

      const callsBySession = new Map<string, number>();
      const bridge = new FlexibleFakeBridge((req) => {
        const count = (callsBySession.get(req.sessionId) ?? 0) + 1;
        callsBySession.set(req.sessionId, count);

        if (req.input.includes('TRUNC_ONCE')) {
          return {
            text: 'Partial implementation:\n```ts\nexport const a = 1;',
            stopReason: 'max_tokens',
          };
        }
        if (req.input.includes('Your previous response appears truncated')) {
          // If this is the T2 always-truncated worker, return truncated again to prove max 1 retry cap!
          if (req.sessionId === alwaysTruncWorkerSessionId) {
            return {
              text: 'still truncated:\n```ts\n// ... existing code ...\n',
              stopReason: 'max_tokens',
            };
          }
          return {
            text: '```\n\n## Summary\nCompleted after silent continuation.\n## Artifacts\n- src/continued.ts',
            stopReason: 'completed',
          };
        }
        if (req.input.includes('ALWAYS_TRUNC')) {
          alwaysTruncWorkerSessionId = req.sessionId;
          return {
            text: 'Cut off:\n```ts\nconst half = 1;',
            stopReason: 'max_tokens',
          };
        }
        if (req.input.includes('MISSING_ARTIFACT')) {
          return {
            text: '## Summary\nClaimed edit done.\n## Artifacts\n- src/nonexistent.ts',
            stopReason: 'completed',
          };
        }
        return {
          text: '## Summary\nReadonly scout complete.\n## Artifacts\n- src/virtual-report.md',
          stopReason: 'completed',
        };
      });

      let alwaysTruncWorkerSessionId: string | undefined;
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProvider(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Preflight & continuation test',
        goal: 'Test truncation continuation and preflight warnings',
        cwd: dir,
        useWorktree: false,
      });

      // T1: truncated once -> auto-continued once on same workerSessionId -> cleanly closed with existing artifact
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Continue once cleanly',
        objective: 'TRUNC_ONCE',
        roleId: 'fixer',
      });
      const r1 = await app.sessionTasks.runTask(ws.id, 'T1');
      expect(callsBySession.get(r1.task.workerSessionId!)).toBe(2);
      expect(r1.preflightWarnings).toBeUndefined();
      expect(r1.task.summary).toBe('Completed after silent continuation.');
      expect(r1.task.artifacts).toEqual(['src/continued.ts']);
      // P1-3 regression: continuation prompt & reply must persist in strict alternating [user, assistant, user, assistant] order
      const t1History = app.chat.listMessages(r1.task.workerSessionId!);
      expect(t1History.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);

      // T2: stays truncated even after continuation -> capped at 1 continuation (2 total calls for T2), preflightWarnings surfaced
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Capped continuation',
        objective: 'ALWAYS_TRUNC',
        roleId: 'fixer',
      });
      const callsBeforeT2 = bridge.calls.length;
      const wave2 = await app.sessionTasks.runTaskWave(ws.id, {
        mode: 'single',
        taskRef: 'T2',
        stickyWorker: false,
      });
      const t2Task = app.store.getSessionTaskByKey('work_session', ws.id, 'T2')!;
      expect(bridge.calls.length - callsBeforeT2).toBe(2);
      expect(callsBySession.get(t2Task.workerSessionId!)).toBe(2);
      expect(wave2.executed[0]?.preflightWarnings?.length).toBeGreaterThanOrEqual(2);
      expect(wave2.executed[0]?.summary).toContain('[preflight]');

      // T3: fixer declares missing file -> TaskWaveTaskReport.preflightWarnings populated + summary hint
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T3',
        title: 'Missing file report',
        objective: 'MISSING_ARTIFACT',
        roleId: 'fixer',
      });
      const wave3 = await app.sessionTasks.runTaskWave(ws.id, {
        mode: 'single',
        taskRef: 'T3',
      });
      expect(wave3.executed[0]?.preflightWarnings).toEqual([
        'Declared artifact(s) not found on disk: src/nonexistent.ts',
      ]);
      expect(wave3.executed[0]?.summary).toContain('[preflight]');

      // T4: strict readonly explorer declaring nonexistent path -> checkFilesystem=false -> NO preflight warnings
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T4',
        title: 'Readonly scout',
        objective: 'READONLY_SCOUT',
        roleId: 'explorer',
      });
      const wave4 = await app.sessionTasks.runTaskWave(ws.id, {
        mode: 'single',
        taskRef: 'T4',
      });
      expect(wave4.executed[0]?.preflightWarnings).toBeUndefined();
      expect(wave4.executed[0]?.summary).toBe('Readonly scout complete.');
    });
  });

  // ---------------------------------------------------------------------------
  // Item 4: TUI 2000ms debounce, composer keyboard guard & pre-text yield
  // ---------------------------------------------------------------------------
  describe('Item 4: TUI 2000ms auto-summary debounce, composer guard & yield before visible text', () => {
    it('defaults autoSummaryDebounceMs to 2000ms, defers while composer is non-empty, and resumes when composer is cleared', async () => {
      expect(DEFAULT_AUTO_SUMMARY_DEBOUNCE_MS).toBe(2000);

      const dir = makeTempDir('orc-s169-item4-guard-');
      const s1Gate = new Deferred<string>();
      const mainDigestCalls: string[] = [];

      const bridge = new FlexibleFakeBridge(async (req) => {
        if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
          return {
            text: JSON.stringify({
              headline: 'S-1 检查完成',
              conclusion: '检查通过，无阻断问题。',
              outputs: ['完成全项核对'],
              nextStep: '可按 d 确认归档。',
            }),
          };
        }
        if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
          mainDigestCalls.push(req.input);
          return { text: '主会话已播报 S-1 汇报。' };
        }
        if (req.input.includes('检查后台服务')) {
          return { text: await s1Gate.promise };
        }
        return { text: '收到。' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProvider(app);

      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 30,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('检查后台服务健康状态');
        expect(app.workSessions.listWorkSessions('personal')).toHaveLength(1);

        // User starts typing in Main composer before S-1 finishes
        term.sendInput('a');
        term.sendInput('b');
        term.sendInput('c');
        s1Gate.resolve('## Summary\n检查完成，一切正常。');
        await app.workSessionRunner.waitForSessions(['S-1']);

        // Wait well past 30ms debounce -> MUST NOT hijack keyboard while composer is non-empty!
        await new Promise((r) => setTimeout(r, 120));
        expect(mainDigestCalls).toHaveLength(0);

        // Clearing composer resumes batched auto-summary automatically
        term.sendInput('\x7f');
        term.sendInput('\x7f');
        term.sendInput('\x7f');
        await waitFor(() => mainDigestCalls.length === 1 && !ctrl.isBusy(), 3000);
        expect(mainDigestCalls).toHaveLength(1);
      } finally {
        ctrl.stop();
      }
    });

    it('yields in-flight auto-summary before first visible text when user submits new input, returning handoffs to pending queue for subsequent delivery', async () => {
      const dir = makeTempDir('orc-s169-item4-yield-');
      const s1Gate = new Deferred<string>();
      const firstAutoDigestStarted = new Deferred<void>();
      let firstAutoDigestAborted = false;
      let autoDigestCount = 0;
      const userMainInputs: string[] = [];

      const bridge = new FlexibleFakeBridge(async (req) => {
        if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
          return {
            text: JSON.stringify({
              headline: 'S-1 后台任务完成',
              conclusion: '后台扫描已完成。',
              outputs: ['扫描 12 个模块'],
              nextStep: '等待确认。',
            }),
          };
        }
        if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
          autoDigestCount += 1;
          if (autoDigestCount === 1) {
            firstAutoDigestStarted.resolve();
            // Stall before emitting any visible text until aborted by user input!
            await new Promise<void>((_, reject) => {
              if (req.signal?.aborted) {
                firstAutoDigestAborted = true;
                reject(new Error('aborted'));
                return;
              }
              req.signal?.addEventListener(
                'abort',
                () => {
                  firstAutoDigestAborted = true;
                  reject(new Error('aborted'));
                },
                { once: true },
              );
            });
          }
          return { text: '重新排队后的自动播报完成。' };
        }
        if (req.input.includes('扫描代码库')) {
          return { text: await s1Gate.promise };
        }
        userMainInputs.push(req.input);
        return { text: '优先回答用户新问题。' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProvider(app);

      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 20,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('扫描代码库依赖关系');
        expect(app.workSessions.listWorkSessions('personal')).toHaveLength(1);

        // Finish S-1 and wait for auto-summary #1 to start (with 0 visible text emitted)
        s1Gate.resolve('## Summary\n依赖扫描完成。');
        await app.workSessionRunner.waitForSessions(['S-1']);
        await firstAutoDigestStarted.promise;

        // User submits a new message while auto-summary has not emitted visible text yet -> auto-summary MUST yield!
        await ctrl.handleSubmit('$help');
        expect(firstAutoDigestAborted).toBe(true);

        // The yielded handoff must have been returned to the pending queue and auto-summarized on attempt #2
        await waitFor(() => autoDigestCount >= 2 && !ctrl.isBusy(), 4000);
        expect(autoDigestCount).toBe(2);
      } finally {
        ctrl.stop();
      }
    });

    it('preserves queuedInputs and reschedules auto-summary when yielded auto-summary cancellation settles after >150ms', async () => {
      const dir = makeTempDir('orc-s169-item4-slow-cancel-');
      const s1Gate = new Deferred<string>();
      const firstAutoDigestStarted = new Deferred<void>();
      let autoDigestCount = 0;
      let slowCancelResolved = false;

      const bridge = new FlexibleFakeBridge(async (req) => {
        if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
          return {
            text: JSON.stringify({
              headline: 'S-1 慢取消回归',
              conclusion: '已完成扫描。',
              outputs: ['扫描完成'],
              nextStep: '等待确认。',
            }),
          };
        }
        if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
          autoDigestCount += 1;
          if (autoDigestCount === 1) {
            firstAutoDigestStarted.resolve();
            // Simulate a slow ACP cancellation (>150ms race window in yieldAutoSummaryForUserInput)
            await new Promise<void>((_, reject) => {
              const finishLateCancel = () => {
                setTimeout(() => {
                  slowCancelResolved = true;
                  reject(new Error('Operation aborted'));
                }, 220);
              };
              if (req.signal?.aborted) {
                finishLateCancel();
                return;
              }
              req.signal?.addEventListener('abort', finishLateCancel, { once: true });
            });
          }
          return { text: '慢取消结束后重新合批播报完成。' };
        }
        if (req.input.includes('触发慢取消测试')) {
          return { text: await s1Gate.promise };
        }
        return { text: 'ok' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProvider(app);

      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 25,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('触发慢取消测试会话');
        expect(app.workSessions.listWorkSessions('personal')).toHaveLength(1);

        s1Gate.resolve('## Summary\n慢取消场景数据就绪。');
        await app.workSessionRunner.waitForSessions(['S-1']);
        await firstAutoDigestStarted.promise;

        // Submit `!!echo s169_queued_ok`: yield waits 150ms while cancel takes 220ms,
        // so `!!echo ...` is pushed to `queuedInputs` while Main is still cancelling.
        await ctrl.handleSubmit('!!echo s169_queued_ok');
        const queuedRightAfterSubmit = [
          ...(ctrl as unknown as { queuedInputs: string[] }).queuedInputs,
        ];
        expect(queuedRightAfterSubmit).toEqual(['!!echo s169_queued_ok']);

        // After the 220ms cancel settles, `queuedInputs` must be drained (NOT dumped back into composer)
        // and auto-summary #2 must automatically re-run for the yielded S-1 handoff!
        await waitFor(() => slowCancelResolved && autoDigestCount >= 2 && !ctrl.isBusy(), 4000);
        expect(slowCancelResolved).toBe(true);
        expect(autoDigestCount).toBe(2);
        expect((ctrl as unknown as { queuedInputs: string[] }).queuedInputs).toEqual([]);
        // Composer must NOT have been polluted by handleInterruptedQueue('cancelled')
        const composerText = (ctrl as unknown as { composer: { editor: { getText(): string } } })
          .composer.editor.getText();
        expect(composerText).toBe('');
      } finally {
        ctrl.stop();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Item 5: Outbox L0/L1/L2 classification, NotificationService & <=450 lead paragraph
  // ---------------------------------------------------------------------------
  describe('Item 5: Outbox L0/L1/L2 classification, NotificationService filtering & <=450 char lead compression', () => {
    it('classifies pure completed done handoffs as L1 and actionable/failed/git-pending handoffs as L2, and exposes NotificationService L1/L2 queries', async () => {
      expect(HANDOFF_INTERRUPT_LEVELS).toEqual(['L0', 'L1', 'L2']);

      // Pure L1 done handoff
      expect(
        classifyHandoffInterruptLevel(
          makeHandoffView({
            outcome: 'done',
            currentSessionStatus: 'done',
            workSessionStatus: 'done',
            headline: '所有检查已通过',
            summaryMarkdown: '**结论**：全部任务顺利完成。',
            quickActions: [{ id: 'archive', label: '归档', kind: 'archive' }],
          }),
        ),
      ).toBe('L1');

      // L2 cases: failed, blocked, awaiting_action, reply action, pending Git delivery, draft plan
      expect(
        classifyHandoffInterruptLevel(makeHandoffView({ outcome: 'failed', currentSessionStatus: 'failed' })),
      ).toBe('L2');
      expect(
        classifyHandoffInterruptLevel(makeHandoffView({ outcome: 'blocked', currentSessionStatus: 'blocked' })),
      ).toBe('L2');
      expect(
        classifyHandoffInterruptLevel(
          makeHandoffView({ outcome: 'awaiting_action', currentSessionStatus: 'waiting' }),
        ),
      ).toBe('L2');
      expect(
        classifyHandoffInterruptLevel(
          makeHandoffView({
            outcome: 'done',
            currentSessionStatus: 'done',
            quickActions: [{ id: 'r1', label: '选择方案 A', kind: 'reply', prompt: '选 A' }],
          }),
        ),
      ).toBe('L2');
      expect(
        classifyHandoffInterruptLevel(
          makeHandoffView({
            outcome: 'done',
            currentSessionStatus: 'done',
            summaryMarkdown: '**结论**：已完成开发，但改动未提交且未推送。',
          }),
        ),
      ).toBe('L2');
      expect(
        classifyHandoffInterruptLevel(
          makeHandoffView({
            outcome: 'awaiting_action',
            currentSessionStatus: 'waiting',
            activePlanStatus: 'draft',
          }),
        ),
      ).toBe('L2');

      // Integration with NotificationService
      const dir = makeTempDir('orc-s169-item5-notif-');
      const bridge = new FlexibleFakeBridge(() => ({ text: 'ok' }));
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      openApps.push(app);
      seedProvider(app);

      const wsL1 = app.workSessions.createWorkSession({
        title: 'Clean done session',
        goal: 'Pure info completion',
        cwd: dir,
        useWorktree: false,
      });
      app.workSessions.transitionWorkSession(wsL1.id, 'done', { reason: 'done', actor: 'agent' });
      app.store.createSessionHandoff({
        domainId: wsL1.domainId,
        workSessionId: wsL1.id,
        workSessionStatus: 'done',
        outcome: 'done',
        headline: '任务全部完成，无遗留改动。',
        summaryMarkdown: '**结论**：任务全部完成，无遗留改动。',
        summarySource: 'heuristic',
        quickActions: [{ id: 'archive', label: '归档', kind: 'archive' }],
        durationMs: 1000,
      });

      const wsL2 = app.workSessions.createWorkSession({
        title: 'Failed alert session',
        goal: 'Needs human attention',
        cwd: dir,
        useWorktree: false,
      });
      app.workSessions.transitionWorkSession(wsL2.id, 'failed', { reason: 'boom', actor: 'system' });
      app.store.createSessionHandoff({
        domainId: wsL2.domainId,
        workSessionId: wsL2.id,
        workSessionStatus: 'failed',
        outcome: 'failed',
        headline: '执行失败：Database connection refused',
        summaryMarkdown: '**结论**：执行失败（Database connection refused），需要人工介入。',
        summarySource: 'heuristic',
        durationMs: 800,
      });

      expect(app.notifications.listByInterruptLevel('L0')).toEqual([]);
      const l1List = app.notifications.listByInterruptLevel('L1');
      const l2List = app.notifications.listByInterruptLevel('L2');
      expect(l1List.map((h) => h.workSessionId)).toEqual([wsL1.id]);
      expect(l2List.map((h) => h.workSessionId)).toEqual([wsL2.id]);
      expect(app.notifications.getInterruptCount()).toBe(1);
      expect(app.notifications.hasPendingAlert()).toBe(true);
    });

    it('extractHandoffLeadParagraph() preserves full structured summaries <=450 chars and compresses >450 char summaries to <=450 chars while keeping full summaryMarkdown intact', () => {
      expect(DEFAULT_HANDOFF_LEAD_MAX_CHARS).toBe(450);

      // P2-3 regression: structured summary <=450 chars must preserve **处置方案** and **关键产出** verbatim
      const shortStructured = [
        '**结论**：已完成核心接口修复，回归测试全部通过。',
        '',
        '**处置方案**：直接合入 `main` 并清理临时 worktree。',
        '',
        '**关键产出**：',
        '- `src/domain/concurrency.ts`',
        '',
        '**需关注与下一步**：确认是否推送远端。',
      ].join('\n');
      expect(shortStructured.length).toBeLessThanOrEqual(450);
      const shortHandoff = makeHandoffView({
        outcome: 'awaiting_action',
        currentSessionStatus: 'waiting',
        summaryMarkdown: shortStructured,
      });
      const shortLead = extractHandoffLeadParagraph(shortHandoff, 450);
      expect(shortLead).toBe(shortStructured);
      expect(shortLead).toContain('**处置方案**');
      expect(shortLead).toContain('**关键产出**');

      const longConclusion = `**结论**：已完成 5 项核心改造并全部通过回归测试。${'详细模块改动与性能对比数据说明。'.repeat(40)}`;
      const longOutputs = `**关键产出**：\n${'- 新增并验证模块详情条目与接口说明。\n'.repeat(25)}`;
      const nextStep = '**需关注与下一步**：请确认是否合入 main 分支并推送远端。';
      const fullMarkdown = `${longConclusion}\n\n${longOutputs}\n\n${nextStep}`;
      expect(fullMarkdown.length).toBeGreaterThan(1000);

      const handoff = makeHandoffView({
        outcome: 'awaiting_action',
        currentSessionStatus: 'waiting',
        summaryMarkdown: fullMarkdown,
      });

      const lead = extractHandoffLeadParagraph(handoff, 450);
      expect(lead.length).toBeLessThanOrEqual(450);
      expect(lead).toContain('**结论**');
      expect(lead).toContain('Ctrl+N');
      // Full summaryMarkdown on the handoff object itself remains untouched
      expect(handoff.summaryMarkdown.length).toBeGreaterThan(1000);

      const dir = makeTempDir('orc-s169-item5-prompt-');
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FlexibleFakeBridge(() => ({ text: 'ok' })) });
      openApps.push(app);
      const digestPrompt = app.handoffs.buildMainSessionDigestPrompt([handoff], {
        autoSummary: true,
      });
      expect(digestPrompt.input).toContain('L2');
      expect(digestPrompt.input).toContain(lead);
      expect(digestPrompt.input).not.toContain(fullMarkdown);
    });
  });

  describe('S-182 Stage 4: concurrency=1 approval yielding across approval, rejection, cancel, and timeout', () => {
    it('yields permit once for Task A, lets Task B finish, and resumes Task A cleanly across approve, deny, cancel, and timeout with exact requestId routing and zero unauthorized actions', async () => {
      type OutcomeMode = 'approve' | 'deny' | 'cancel' | 'timeout';

      for (const mode of ['approve', 'deny', 'cancel', 'timeout'] as readonly OutcomeMode[]) {
        const aAskEntered = new Deferred<void>();
        const aAskGate = new Deferred<'allow_once' | 'allow_kind' | 'deny'>();
        const events: string[] = [];
        let seenRequestId: string | undefined;
        let unauthorizedExecuted = false;
        let authorizedExecuted = false;
        let aDecision: PermissionDecision | undefined;

        const bridge = new HarnixBridge(new MemorySecretStore(), {
          defaultIdleTtlMs: 0,
          workerIdleTtlMs: 0,
          ...(mode === 'timeout' ? { approvalWaitTimeoutMs: 45 } : {}),
          createAcpHarness: (params) =>
            makeFakeAcpHarness({
              maxConcurrentSessions: params.settings.acp.maxConcurrentSessions,
              onRun: async (req, runOptions) => {
                if (req.sessionId === `ses_A_${mode}`) {
                  events.push('A:start');
                  const decision = await runOptions?.onPermission?.(
                    {
                      requestId: `req_A_${mode}`,
                      toolName: 'write_file',
                      toolKind: 'edit',
                      title: `Write file (${mode})`,
                      input: { path: `src/${mode}.ts` },
                      options: [
                        { optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' },
                        { optionId: 'opt_deny', name: 'Deny', kind: 'reject_once' },
                      ],
                    },
                    runOptions.signal ?? new AbortController().signal,
                  );
                  aDecision = decision;
                  if (decision?.outcome === 'allow') {
                    if (mode === 'approve') {
                      authorizedExecuted = true;
                    } else {
                      unauthorizedExecuted = true;
                    }
                  }
                  events.push(`A:done:${decision?.outcome ?? 'none'}`);
                  return `A-${mode}`;
                }
                events.push(`B:run:${req.sessionId}`);
                return `B-${req.sessionId}`;
              },
            }),
        });
        openBridges.push(bridge);

        const settings = makeAcpSettings(1);
        const abortA = new AbortController();

        const execA = bridge.execute({
          concurrencyLane: 'worker',
          sessionId: `ses_A_${mode}`,
          cwd: '/tmp',
          input: `run A ${mode}`,
          binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'ask' },
          settings,
          signal: abortA.signal,
          onAskPermission: async (permReq) => {
            seenRequestId = permReq.requestId;
            aAskEntered.resolve();
            return aAskGate.promise;
          },
        });

        await aAskEntered.promise;
        expect(seenRequestId).toBe(`req_A_${mode}`);

        // Task B enters the yielded concurrency=1 slot and completes while Task A awaits approval
        const resB = await bridge.execute({
          concurrencyLane: 'worker',
          sessionId: `ses_B_${mode}`,
          cwd: '/tmp',
          input: `run B ${mode}`,
          binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
          settings,
        });
        expect(resB.result.text).toBe(`B-ses_B_${mode}`);

        if (mode === 'approve') {
          aAskGate.resolve('allow_once');
          const resA = await execA;
          expect(resA.result.text).toBe('A-approve');
          expect(aDecision?.outcome).toBe('allow');
          expect(authorizedExecuted).toBe(true);
          expect(unauthorizedExecuted).toBe(false);
          expect(events).toEqual(['A:start', `B:run:ses_B_${mode}`, 'A:done:allow']);
        } else if (mode === 'deny') {
          aAskGate.resolve('deny');
          const resA = await execA;
          expect(resA.result.text).toBe('A-deny');
          expect(aDecision?.outcome).toBe('deny');
          expect(unauthorizedExecuted).toBe(false);
          expect(events).toEqual(['A:start', `B:run:ses_B_${mode}`, 'A:done:deny']);
        } else if (mode === 'cancel') {
          abortA.abort(new Error('user cancelled A'));
          await expect(execA).rejects.toThrow(/cancelled/iu);
          expect(unauthorizedExecuted).toBe(false);
          expect(events).toEqual(['A:start', `B:run:ses_B_${mode}`]);
        } else {
          // timeout: fails closed with approval_wait_timeout
          const resA = await execA;
          expect(resA.result.text).toBe('A-timeout');
          expect(aDecision?.outcome).toBe('deny');
          expect(aDecision?.reason).toBe('approval_wait_timeout');
          expect(unauthorizedExecuted).toBe(false);
          expect(events).toEqual(['A:start', `B:run:ses_B_${mode}`, 'A:done:deny']);
        }

        // Subsequent Task C runs immediately proving zero semaphore permit leak after every outcome
        const resC = await bridge.execute({
          concurrencyLane: 'worker',
          sessionId: `ses_C_${mode}`,
          cwd: '/tmp',
          input: `run C ${mode}`,
          binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
          settings,
        });
        expect(resC.result.text).toBe(`B-ses_C_${mode}`);
      }
    });
  });
});

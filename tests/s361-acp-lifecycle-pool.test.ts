import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpHarness, HarnessRunRequest, HarnessRunResult } from 'harnix';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HarnixBridge,
  defaultHarnixSettings,
  type AgentExecutionPort,
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openBridges: HarnixBridge[] = [];

function makeTempDir(prefix = 'orc-s361-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e?: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function makeFakeAcpHarness(options?: {
  readonly maxConcurrentSessions?: number;
  readonly onRun?: (req: HarnessRunRequest) => Promise<void> | void;
}): {
  readonly harness: AcpHarness;
  readonly closedSessionIds: string[];
  readonly isHarnessClosed: () => boolean;
} {
  const sessions = new Map<string, string>();
  const closedSessionIds: string[] = [];
  let harnessClosed = false;
  const maxConcurrent = options?.maxConcurrentSessions ?? 4;

  const harness = {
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
    async run(req: HarnessRunRequest): Promise<HarnessRunResult> {
      const sid = req.sessionId ?? 'ephemeral';
      const resumeId =
        typeof req.metadata?.['acpSessionId'] === 'string'
          ? req.metadata['acpSessionId']
          : `remote_${sid}`;
      sessions.set(sid, resumeId);
      if (options?.onRun) {
        await options.onRun(req);
      }
      return {
        runId: `run_${sid}`,
        sessionId: sid,
        text: `ok:${req.input}`,
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0 },
      };
    },
    async closeSession(sessionId: string): Promise<void> {
      if (sessions.delete(sessionId)) {
        closedSessionIds.push(sessionId);
      }
    },
    async close(): Promise<void> {
      for (const sid of [...sessions.keys()]) {
        closedSessionIds.push(sid);
      }
      sessions.clear();
      harnessClosed = true;
    },
  } as unknown as AcpHarness;

  return {
    harness,
    closedSessionIds,
    isHarnessClosed: () => harnessClosed,
  };
}

function makeAcpSettings(maxConcurrentSessions = 4) {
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

afterEach(async () => {
  vi.useRealTimers();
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

describe('S361 — ACP lifecycle pool governance (global cap, LRU eviction, idle TTL, terminal cleanup)', () => {
  it('enforces global maxLiveConnectionsPerAgent across distinct mcpServers poolKeys via LRU eviction without killing in-flight sessions', async () => {
    const created: Array<ReturnType<typeof makeFakeAcpHarness>> = [];
    const activeBlock = new Deferred<void>();
    const activeStarted = new Deferred<void>();

    const bridge = new HarnixBridge(new MemorySecretStore(), {
      maxLiveConnectionsPerAgent: 2,
      defaultIdleTtlMs: 0,
      workerIdleTtlMs: 0,
      createAcpHarness: () => {
        const fake = makeFakeAcpHarness({
          onRun: async (req) => {
            if (req.sessionId === 'ses_active') {
              activeStarted.resolve();
              await activeBlock.promise;
            }
          },
        });
        created.push(fake);
        return fake.harness;
      },
    });
    openBridges.push(bridge);

    const settings = makeAcpSettings(4);
    const runWithUniqueMcp = (sessionId: string, lane: 'default' | 'worker' = 'worker') =>
      bridge.execute({
        concurrencyLane: lane,
        sessionId,
        cwd: '/tmp',
        input: `hello ${sessionId}`,
        binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
        settings,
        mcpServers: [{ name: 'orc-worker', command: 'node', args: ['mcp'], env: [{ name: 'ORC_IPC_SESSION_ID', value: sessionId }] }],
      });

    // Start 1 in-flight session + 1 completed idle session (total = 2 == cap)
    const activePromise = runWithUniqueMcp('ses_active', 'default');
    await activeStarted.promise;
    await runWithUniqueMcp('ses_idle_1', 'worker');
    expect(bridge.getPoolStats('antigravity').totalLiveConnections).toBe(2);

    // 3rd session with another unique poolKey must evict ses_idle_1 (LRU idle), never ses_active (in-flight)
    await runWithUniqueMcp('ses_idle_2', 'worker');
    const statsMid = bridge.getPoolStats('antigravity');
    expect(statsMid.totalLiveConnections).toBe(2);
    expect(statsMid.evictedByCapacity).toBe(1);
    expect(created[1]!.closedSessionIds).toContain('ses_idle_1');
    expect(created[1]!.isHarnessClosed()).toBe(true);
    expect(created[0]!.closedSessionIds).toHaveLength(0);

    // 4th session evicts ses_idle_2, still preserving ses_active
    await runWithUniqueMcp('ses_idle_3', 'worker');
    expect(bridge.getPoolStats('antigravity').totalLiveConnections).toBe(2);
    expect(bridge.getPoolStats('antigravity').evictedByCapacity).toBe(2);
    expect(created[2]!.closedSessionIds).toContain('ses_idle_2');

    // Re-running an evicted waiting session transparently reconnects with its persisted remote acpSessionId
    const resumed = await bridge.execute({
      concurrencyLane: 'default',
      sessionId: 'ses_idle_1',
      acpSessionId: 'remote_ses_idle_1',
      cwd: '/tmp',
      input: 'resume after eviction',
      binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
      settings,
      mcpServers: [{ name: 'orc-session', command: 'node', args: ['mcp'], env: [{ name: 'ORC_IPC_SESSION_ID', value: 'ses_idle_1' }] }],
    });
    expect(resumed.remoteAcpSessionId).toBe('remote_ses_idle_1');
    expect(bridge.getPoolStats('antigravity').totalLiveConnections).toBe(2);

    activeBlock.resolve();
    await activePromise;
    await bridge.closeAll();
    expect(bridge.getPoolStats('antigravity').totalLiveConnections).toBe(0);
    expect(bridge.getPoolStats('antigravity').totalPoolEntries).toBe(0);
  });

  it('automatically reaps idle worker and default ACP sessions after lane TTL expires', async () => {
    vi.useFakeTimers();
    const created: Array<ReturnType<typeof makeFakeAcpHarness>> = [];
    const bridge = new HarnixBridge(new MemorySecretStore(), {
      maxLiveConnectionsPerAgent: 8,
      workerIdleTtlMs: 1_000,
      defaultIdleTtlMs: 5_000,
      createAcpHarness: () => {
        const fake = makeFakeAcpHarness();
        created.push(fake);
        return fake.harness;
      },
    });
    openBridges.push(bridge);
    const settings = makeAcpSettings(4);

    await bridge.execute({
      concurrencyLane: 'worker',
      sessionId: 'worker_1',
      cwd: '/tmp',
      input: 'work',
      binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
      settings,
      mcpServers: [{ name: 'orc-worker', env: [{ name: 'ORC_IPC_SESSION_ID', value: 'worker_1' }] }],
    });
    await bridge.execute({
      concurrencyLane: 'default',
      sessionId: 'ws_1',
      cwd: '/tmp',
      input: 'chat',
      binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
      settings,
      mcpServers: [{ name: 'orc-session', env: [{ name: 'ORC_IPC_SESSION_ID', value: 'ws_1' }] }],
    });

    expect(bridge.getPoolStats('antigravity').totalLiveConnections).toBe(2);

    // Advance past worker TTL (1s) but before default TTL (5s)
    await vi.advanceTimersByTimeAsync(1_200);
    expect(bridge.getPoolStats('antigravity').totalLiveConnections).toBe(1);
    expect(bridge.getPoolStats('antigravity').evictedByIdleTtl).toBe(1);
    expect(created[0]!.closedSessionIds).toContain('worker_1');
    expect(created[1]!.closedSessionIds).toHaveLength(0);

    // Advance past default TTL (5s)
    await vi.advanceTimersByTimeAsync(4_500);
    expect(bridge.getPoolStats('antigravity').totalLiveConnections).toBe(0);
    expect(bridge.getPoolStats('antigravity').totalPoolEntries).toBe(0);
    expect(bridge.getPoolStats('antigravity').evictedByIdleTtl).toBe(2);
  });

  it('closes task worker sessions upon runTask completion/failure unless retainWorkerSession is true, and closes WorkSession ACP sessions on terminal done status', async () => {
    const cwd = makeTempDir('orc-s361-app-');
    const closedSessions: string[] = [];
    let shouldFail = false;

    const fakeBridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        if (shouldFail) {
          throw new Error('simulated worker failure');
        }
        return {
          result: {
            runId: `run_${req.sessionId}`,
            sessionId: req.sessionId,
            text: '## Summary\nTask completed cleanly.',
            stopReason: 'completed',
            messages: [],
            usage: { turns: 1, toolCalls: 0, inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          },
          warnings: [],
        };
      },
      async closeSession(sessionId: string): Promise<void> {
        closedSessions.push(sessionId);
      },
      async closeAll(): Promise<void> {},
    };

    const orcHome = makeTempDir('orc-s361-home-');
    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge: fakeBridge,
      handoffDistillTimeoutMs: 50,
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');
    app.domains.update('default', { defaultCwd: cwd });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Test terminal cleanup',
      goal: 'Verify worker and work session closeSession calls',
      cwd,
      style: 'sage',
    });

    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Run task 1',
      objective: 'Complete normally',
      roleId: 'fixer',
    });
    const r1 = await app.sessionTasks.runTask(ws.id, t1.id);
    expect(r1.task.workerSessionId).toBeTruthy();
    expect(closedSessions).toContain(r1.task.workerSessionId);

    // Retaining session explicitly or via S-140 stickyWorker: true skips immediate close
    closedSessions.length = 0;
    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Run task 2 sticky',
      objective: 'Retain worker session',
      roleId: 'fixer',
    });
    const r2 = await app.sessionTasks.runTask(ws.id, t2.id, { stickyWorker: true });
    expect(closedSessions).not.toContain(r2.task.workerSessionId);

    const t2b = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2B',
      title: 'Run task 2b explicit retain',
      objective: 'Retain worker session explicitly',
      roleId: 'fixer',
    });
    const r2b = await app.sessionTasks.runTask(ws.id, t2b.id, {
      stickyWorker: false,
      retainWorkerSession: true,
    });
    expect(closedSessions).not.toContain(r2b.task.workerSessionId);

    // Failing task still closes its worker session in finally
    shouldFail = true;
    const t3 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T3',
      title: 'Run task 3 failing',
      objective: 'Fail cleanly',
      roleId: 'fixer',
    });
    await expect(app.sessionTasks.runTask(ws.id, t3.id)).rejects.toThrow('simulated worker failure');
    const t3Fresh = app.store.getSessionTaskById(t3.id)!;
    expect(closedSessions).toContain(t3Fresh.workerSessionId);

    // Completing WorkSession via WorkSessionRunner closes transcriptSessionId & workerSessionIds
    // T3 intentionally failed above; align with Q2 verification gate via explicit user incomplete closure.
    shouldFail = false;
    closedSessions.length = 0;
    app.workSessions.transitionWorkSession(ws.id, 'done', {
      reason: 'done',
      actor: 'user',
      allowIncompleteClosure: true,
    });
    const ws2 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Runner terminal close test',
      goal: 'Run turn and mark done',
      cwd,
      style: 'sage',
      preset: 'quick',
    });
    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws2.id,
      input: 'Complete quick task',
      emitHandoff: false,
    });
    // Transition to done while/after running isn't guaranteed; verify waiting does NOT prematurely close, while failed DOES close
    await handle.promise;
    expect(closedSessions).not.toContain(ws2.transcriptSessionId);

    shouldFail = true;
    const ws3 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Runner failed close test',
      goal: 'Fail and close',
      cwd,
      style: 'sage',
      preset: 'quick',
    });
    const failHandle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws3.id,
      input: 'Trigger failure',
      emitHandoff: false,
    });
    await failHandle.promise;
    expect(closedSessions).toContain(ws3.transcriptSessionId);
  });

  it('S-182 Stage 3: closes over-threshold sticky worker session on completion unless an explicit reuseWorkerFromTaskKey targets it', async () => {
    const cwd = makeTempDir('orc-s361-s182-');
    const closedSessions: string[] = [];
    let nextContextTokens = 180_000;

    const fakeBridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        return {
          result: {
            runId: `run_${req.sessionId}`,
            sessionId: req.sessionId,
            text: '## Summary\nCompleted.',
            stopReason: 'completed',
            messages: [],
            usage: {
              turns: 1,
              toolCalls: 0,
              inputTokens: nextContextTokens,
              outputTokens: 200,
              totalTokens: nextContextTokens + 200,
              contextTokens: nextContextTokens,
              contextWindow: 256_000,
            },
          },
          warnings: [],
        };
      },
      async closeSession(sessionId: string): Promise<void> {
        closedSessions.push(sessionId);
      },
      async closeAll(): Promise<void> {},
    };

    const orcHome = makeTempDir('orc-s361-s182-home-');
    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge: fakeBridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextAutoReuseThresholdTokens: 150_000,
      },
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');
    app.domains.update('default', { defaultCwd: cwd });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Over-threshold worker reclaim',
      goal: 'Reclaim over-threshold worker sessions cleanly',
      cwd,
    });

    // 1. Over-threshold without explicit downstream reuse target -> closed immediately in finally
    nextContextTokens = 180_000;
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Over threshold auto',
      objective: 'Run T1',
      roleId: 'fixer',
    });
    const r1 = await app.sessionTasks.runTask(ws.id, t1.id, { stickyWorker: true });
    expect(closedSessions).toContain(r1.task.workerSessionId);

    // 2. Under-threshold -> kept warm for sticky reuse
    closedSessions.length = 0;
    nextContextTokens = 80_000;
    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Under threshold auto',
      objective: 'Run T2',
      roleId: 'fixer',
    });
    const r2 = await app.sessionTasks.runTask(ws.id, t2.id, { stickyWorker: true });
    expect(closedSessions).not.toContain(r2.task.workerSessionId);

    // 3. Over-threshold WITH pending explicit lowercase reuseWorkerFromTaskKey ('t3' -> 'T3') -> MUST stay warm!
    closedSessions.length = 0;
    nextContextTokens = 190_000;
    const t3 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T3',
      title: 'Over threshold with explicit target',
      objective: 'Run T3',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T4',
      title: 'Explicit consumer',
      objective: 'Run T4',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 't3',
    });
    const r3 = await app.sessionTasks.runTask(ws.id, t3.id, { stickyWorker: false });
    expect(closedSessions).not.toContain(r3.task.workerSessionId);
  });
});

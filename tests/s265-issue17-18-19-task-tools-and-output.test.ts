import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix = 'orc-s265-issues-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ScriptedBridge implements AgentExecutionPort {
  readonly calls: ExecuteAgentRequest[] = [];

  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{ text: string }> | { text: string } = () => ({
      text: '## Summary\nCompleted cleanly.\n## Artifacts\n- src/example.ts',
    }),
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.handler(request, idx);
    return {
      result: {
        runId: `run_${Date.now()}_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        thinking: '',
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0, inputTokens: 16, outputTokens: 16, totalTokens: 32 },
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

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s265',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  for (const role of ['fixer', 'reviewer', 'helper', 'explorer'] as const) {
    app.roles.setRoleBinding(role, {
      harnessKind: 'native',
      providerId: 'primary',
      model: role === 'reviewer' ? 'model-v2' : 'model-v1',
    });
  }
}

afterEach(async () => {
  while (openApps.length > 0) {
    try {
      await openApps.pop()!.close();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-265 Issue #17: task_insert and peer task mutation schema pairing & continuous scope', () => {
  it('documents authorizeForRunId + approveKeys pairing and continuous-only scope across full and slim schemas without provider-unsafe dependentRequired', async () => {
    const tmp = await makeTempDir('orc-s265-issue17-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new ScriptedBridge() });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const domain = app.domains.resolve('default');
    const ws = app.workSessions.createWorkSession({
      title: 'Issue 17 schema test',
      goal: 'Verify task_insert schema',
    });

    const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
    const ctx = {
      mode: 'work_session' as const,
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      getActiveWorkSessionId: () => ws.id,
      permissionMode: 'auto' as const,
    };

    const peerMutationTools = [
      'task_set_tree',
      'task_upsert',
      'task_remove',
      'task_assign_worker',
      'task_replan',
      'task_insert',
      'task_split',
      'task_skip',
      'task_adopt_proposal',
    ];

    const prevSlimEnv = process.env['ORC_EXP_TOOL_SCHEMA_SLIM'];
    try {
      for (const [slimEnv, expectedMode] of [
        ['1', 'slim'],
        ['0', 'full'],
      ] as const) {
        process.env['ORC_EXP_TOOL_SCHEMA_SLIM'] = slimEnv;
        const tools = plugin.createTools(ctx);
        for (const name of peerMutationTools) {
          const tool = tools.find((t) => t.name === name);
          expect(tool, `missing tool ${name} (${expectedMode})`).toBeDefined();
          const params = tool!.parameters as {
            dependentRequired?: unknown;
            properties?: Record<string, { description?: string }>;
          };
          // Provider compatibility: do not emit JSON Schema Draft 2019-09 dependentRequired
          expect(params.dependentRequired).toBeUndefined();

          const runIdDesc = params.properties?.['authorizeForRunId']?.description ?? '';
          const approveKeysDesc = params.properties?.['approveKeys']?.description ?? '';
          expect(runIdDesc.length, `${name} (${expectedMode}) authorizeForRunId desc`).toBeGreaterThan(0);
          expect(approveKeysDesc.length, `${name} (${expectedMode}) approveKeys desc`).toBeGreaterThan(0);
          expect(runIdDesc.toLowerCase()).toContain('continuous');
          expect(runIdDesc).toContain('approveKeys');
          expect(approveKeysDesc.toLowerCase()).toContain('continuous');
          expect(approveKeysDesc).toContain('authorizeForRunId');
          if (expectedMode === 'full') {
            expect(runIdDesc).toContain('next_wave/single/batch');
            expect(approveKeysDesc).toContain('next_wave/single/batch');
          } else {
            expect(runIdDesc).toContain('MUST pair with approveKeys');
            expect(approveKeysDesc).toContain('never pass alone');
          }
        }
      }
    } finally {
      if (prevSlimEnv === undefined) {
        delete process.env['ORC_EXP_TOOL_SCHEMA_SLIM'];
      } else {
        process.env['ORC_EXP_TOOL_SCHEMA_SLIM'] = prevSlimEnv;
      }
    }

    // Passing approveKeys alone on task_insert returns INVALID_CONTINUOUS_ARGS with clear continuous-only hint
    const tools = plugin.createTools(ctx);
    const taskInsert = tools.find((t) => t.name === 'task_insert')!;
    const res = await taskInsert.execute({
      key: 'DELIVER',
      title: 'Deliver changes',
      taskKind: 'delivery',
      roleId: 'helper',
      approveKeys: ['DELIVER'],
    });
    expect(res.isError).toBe(true);
    const parsed = JSON.parse(res.content) as { ok: boolean; code: string; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('INVALID_CONTINUOUS_ARGS');
    expect(parsed.error).toContain('authorizeForRunId and approveKeys must be provided together as a pair');
    expect(parsed.error).toContain('mode="continuous"');
  });
});

describe('S-265 Issue #18: governance-blocked delivery task error surfacing & dependency clearing', () => {
  it('surfaces D3 verification_pending error in recordSettledTask (single/batch) and next_wave idle dispatch instead of 1ms silent no-op', async () => {
    const tmp = await makeTempDir('orc-s265-issue18-d3-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new ScriptedBridge() });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Issue 18 D3 test',
      goal: 'Verify D3 governance block error surfacing',
    });

    // Pending reviewer verification task blocks delivery tasks under Rule D3
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Review implementation',
      objective: 'Independent code review',
      roleId: 'reviewer',
    });
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'DELIVER',
      title: 'Commit and deliver changes',
      objective: 'Commit and push verified changes',
      taskKind: 'delivery',
      roleId: 'helper',
    });

    // 1. runTaskWave(mode='single') must surface the pre-claim DynamicDagError instead of silent error=undefined
    const singleWave = await app.sessionTasks.runTaskWave(ws.id, {
      mode: 'single',
      taskRef: 'DELIVER',
    });
    expect(singleWave.failedKeys).toContain('DELIVER');
    expect(singleWave.executed).toHaveLength(1);
    expect(singleWave.executed[0]!.key).toBe('DELIVER');
    expect(singleWave.executed[0]!.error).toBeDefined();
    expect(singleWave.executed[0]!.error).toContain('verification_pending');
    expect(singleWave.adaptationGuidance).toContain('verification_pending');

    // 2. runTaskWave(mode='batch') also preserves the pre-claim rejection error
    const batchWave = await app.sessionTasks.runTaskWave(ws.id, {
      mode: 'batch',
      taskKeys: ['DELIVER'],
    });
    expect(batchWave.failedKeys).toContain('DELIVER');
    expect(batchWave.executed[0]!.error).toContain('verification_pending');

    // 2b. dispatchWave(mode='single') + waitForDispatch + formatCompactWaitResult surfaces failedKeys=['DELIVER'] and error
    const singleDispatch = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'single',
      taskRef: 'DELIVER',
    });
    const waitedSingle = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: singleDispatch.runId,
      maxWaitMs: 5000,
    });
    expect(waitedSingle.failedKeys).toContain('DELIVER');
    const compactSingle = app.sessionTasks.formatCompactWaitResult(ws.id, waitedSingle);
    expect(compactSingle.failedKeys).toEqual(['DELIVER']);
    expect(compactSingle.completed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'DELIVER',
          status: 'failed',
          error: expect.stringContaining('verification_pending'),
        }),
      ]),
    );

    // 3. When only the governance-blocked delivery task is DAG-runnable (REV-1 in_progress),
    // next_wave must surface DELIVER in blockedKeys / adaptationGuidance (runTaskWave)
    // and blockedReasons / waitingReason (dispatchWave) instead of silent idle.
    const revTask = app.store.listSessionTasks('work_session', ws.id).find((t) => t.key === 'REV-1')!;
    app.store.updateSessionTask(revTask.id, { status: 'in_progress' });

    const nextWave = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    expect(nextWave.executed).toHaveLength(0);
    expect(nextWave.nextRunnableKeys).toEqual([]);
    expect(nextWave.blockedKeys).toContain('DELIVER');
    expect(nextWave.adaptationGuidance).toContain('DELIVER');
    expect(nextWave.adaptationGuidance).toContain('verification_pending');

    const dispatched = await app.sessionTasks.dispatchWave(ws.id, { mode: 'next_wave' });
    expect(dispatched.status).toBe('idle');
    expect(dispatched.dispatchedKeys).toEqual([]);
    expect(dispatched.blockedReasons?.some((b) => b.key === 'DELIVER' && b.detail?.includes('verification_pending'))).toBe(true);
    expect(dispatched.waitingReason).toContain('DELIVER');
    expect(dispatched.waitingReason).toContain('verification_pending');
  });

  it('surfaces D2 unresolved_review_findings error on single wave and next_wave idle dispatch', async () => {
    const tmp = await makeTempDir('orc-s265-issue18-d2-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new ScriptedBridge() });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Issue 18 D2 test',
      goal: 'Verify D2 unresolved review findings surfacing',
    });

    const revTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Review implementation',
      objective: 'Independent code review',
      roleId: 'reviewer',
    });
    app.store.updateSessionTask(revTask.id, { status: 'done' });
    app.store.upsertReviewFinding({
      findingId: `${ws.id}:REV-1:1:F-1`,
      workSessionId: ws.id,
      sourceTaskId: revTask.id,
      sourceAttempt: 1,
      localId: 'F-1',
      severity: 'P1',
      status: 'open',
      summary: 'Missing null guard in handler',
      targetKeys: ['IMPL-1'],
      caseIds: [],
    });

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'DELIVER',
      title: 'Commit and deliver changes',
      objective: 'Commit and push verified changes',
      taskKind: 'delivery',
      roleId: 'helper',
    });

    const singleWave = await app.sessionTasks.runTaskWave(ws.id, {
      mode: 'single',
      taskRef: 'DELIVER',
    });
    expect(singleWave.failedKeys).toContain('DELIVER');
    expect(singleWave.executed[0]!.error).toContain('unresolved_review_findings');
    expect(singleWave.adaptationGuidance).toContain('unresolved_review_findings');

    const singleDispatchD2 = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'single',
      taskRef: 'DELIVER',
    });
    const waitedD2 = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: singleDispatchD2.runId,
      maxWaitMs: 5000,
    });
    expect(waitedD2.failedKeys).toContain('DELIVER');
    const compactD2 = app.sessionTasks.formatCompactWaitResult(ws.id, waitedD2);
    expect(compactD2.failedKeys).toEqual(['DELIVER']);
    expect(compactD2.completed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'DELIVER',
          status: 'failed',
          error: expect.stringContaining('unresolved_review_findings'),
        }),
      ]),
    );

    const dispatched = await app.sessionTasks.dispatchWave(ws.id, { mode: 'next_wave' });
    expect(dispatched.status).toBe('idle');
    expect(dispatched.blockedReasons?.some((b) => b.key === 'DELIVER' && b.detail?.includes('unresolved_review_findings'))).toBe(true);
    expect(dispatched.waitingReason).toContain('unresolved_review_findings');
  });

  it('makes dynamically inserted tasks runnable after afterTaskKeys upstream completes or dependsOn is cleared via task_upsert', async () => {
    const tmp = await makeTempDir('orc-s265-issue18-deps-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new ScriptedBridge() });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Issue 18 dependency resolution test',
      goal: 'Verify afterTaskKeys and dependsOn clearing',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Upstream task',
      objective: 'Do upstream work',
      roleId: 'fixer',
    });
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'T2',
      title: 'Downstream task',
      objective: 'Runs after T1 completes',
      afterTaskKeys: ['T1'],
      roleId: 'fixer',
    });

    // Wave 1 runs T1 only (T2 waits on T1)
    const wave1 = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    expect(wave1.executed.map((e) => e.key)).toEqual(['T1']);
    expect(wave1.nextRunnableKeys).toEqual(['T2']);

    // Wave 2 runs T2 cleanly once T1 is done
    const wave2 = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    expect(wave2.executed.map((e) => e.key)).toEqual(['T2']);
    expect(wave2.executed[0]!.status).toBe('done');

    // Now insert T3 blocked on pending T4, then clear T3's dependsOn via task_upsert({ dependsOn: [] })
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T4',
      title: 'Separate pending task',
      objective: 'Pending blocker',
      roleId: 'fixer',
    });
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'T3',
      title: 'Detached task',
      objective: 'Cleared dependency should become runnable',
      afterTaskKeys: ['T4'],
      roleId: 'fixer',
    });

    const cleared = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T3',
      dependsOn: [],
    });
    expect(cleared.dependsOn).toEqual([]);

    const wave3 = await app.sessionTasks.runTaskWave(ws.id, {
      mode: 'next_wave',
      concurrency: 2,
    });
    expect(wave3.executed.map((e) => e.key).sort()).toEqual(['T3', 'T4']);
    expect(wave3.executed.every((e) => e.status === 'done')).toBe(true);
  });
});

describe('S-265 Issue #19b: resolveTaskFullAssistantOutput scoping on reused worker sessions', () => {
  it('returns empty output (never leaking prior completed task output) when an in_progress/waiting_approval task has a brief on a reused worker session with no assistant messages yet', async () => {
    const tmp = await makeTempDir('orc-s265-issue19b-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new ScriptedBridge() });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const domain = app.domains.resolve('default');
    const ws = app.workSessions.createWorkSession({
      title: 'Issue 19b output scoping test',
      goal: 'Prevent cross-task output leakage on reused worker session',
    });

    const workerSession = app.store.createSession({
      domainId: domain.id,
      kind: 'task_worker',
      workSessionId: ws.id,
      title: `Worker ${ws.code} shared`,
      cwd: tmp,
    });

    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Completed prior task',
      objective: 'First task',
      roleId: 'fixer',
    });
    const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Paused approval task',
      objective: 'Second task reusing T1 worker',
      roleId: 'fixer',
      dependsOn: ['T1'],
      reuseWorkerFromTaskKey: 'T1',
    });
    const t3 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T3',
      title: 'Task without brief yet',
      objective: 'Third task sharing worker session before brief is appended',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'T1',
    });

    app.store.updateSessionTask(t1.id, {
      status: 'done',
      workerSessionId: workerSession.id,
      summary: 'T1 summary',
    });
    app.store.updateSessionTask(t2.id, {
      status: 'waiting_approval',
      workerSessionId: workerSession.id,
    });
    app.store.updateSessionTask(t3.id, {
      status: 'in_progress',
      workerSessionId: workerSession.id,
      summary: 'T3 own summary',
    });

    // Populate shared worker session transcript: T1 brief + T1 assistant output, then T2 brief with NO assistant output yet
    app.store.appendMessage({
      sessionId: workerSession.id,
      role: 'user',
      content: `# Task Execution Brief: ${ws.code} · T1 — Completed prior task\nDo T1.`,
    });
    app.store.appendMessage({
      sessionId: workerSession.id,
      role: 'assistant',
      content: 'T1_PRIOR_OUTPUT_MUST_NOT_LEAK',
    });
    app.store.appendMessage({
      sessionId: workerSession.id,
      role: 'user',
      content: `# Task Execution Brief: ${ws.code} · T2 — Paused approval task\nDo T2.`,
    });

    // Case 1: T2 has a matching brief but 0 assistant messages after it -> returns '' (NEVER leaks T1)
    const outT2 = app.sessionTasks.getTaskOutput(ws.code, 'T2');
    expect(outT2.output).toBe('');
    expect(outT2.totalChars).toBe(0);
    expect(outT2.output).not.toContain('T1_PRIOR_OUTPUT_MUST_NOT_LEAK');

    // Case 2: T1 still returns its own output cleanly
    const outT1 = app.sessionTasks.getTaskOutput(ws.code, 'T1');
    expect(outT1.output).toBe('T1_PRIOR_OUTPUT_MUST_NOT_LEAK');

    // Case 3: T3 shares the worker session (which has briefs for T1/T2) but has NO matching brief -> falls back to T3.summary, NEVER leaks T1
    const outT3 = app.sessionTasks.getTaskOutput(ws.code, 'T3');
    expect(outT3.output).toBe('T3 own summary');
    expect(outT3.output).not.toContain('T1_PRIOR_OUTPUT_MUST_NOT_LEAK');

    // Case 4: Once T2 produces its own assistant output, T2 returns only its own output
    app.store.appendMessage({
      sessionId: workerSession.id,
      role: 'assistant',
      content: 'T2_OWN_OUTPUT_ONLY',
    });
    const outT2After = app.sessionTasks.getTaskOutput(ws.code, 'T2');
    expect(outT2After.output).toBe('T2_OWN_OUTPUT_ONLY');
    expect(outT2After.output).not.toContain('T1_PRIOR_OUTPUT_MUST_NOT_LEAK');

    // Case 5: Legacy/single-task worker session with NO task briefs still falls back to all assistant messages
    const legacyWorker = app.store.createSession({
      domainId: domain.id,
      kind: 'task_worker',
      workSessionId: ws.id,
      title: `Worker ${ws.code} legacy`,
      cwd: tmp,
    });
    const tLegacy = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T_LEGACY',
      title: 'Legacy worker task',
      objective: 'No brief header in transcript',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(tLegacy.id, {
      status: 'done',
      workerSessionId: legacyWorker.id,
    });
    app.store.appendMessage({
      sessionId: legacyWorker.id,
      role: 'user',
      content: 'Plain legacy prompt without execution brief header',
    });
    app.store.appendMessage({
      sessionId: legacyWorker.id,
      role: 'assistant',
      content: 'LEGACY_ASSISTANT_OUTPUT',
    });

    const outLegacy = app.sessionTasks.getTaskOutput(ws.code, 'T_LEGACY');
    expect(outLegacy.output).toBe('LEGACY_ASSISTANT_OUTPUT');
  });
});

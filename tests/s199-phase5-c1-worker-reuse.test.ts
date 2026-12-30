import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessUsage } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  compareContextReuseStrategies,
  selectWorkerContextStrategy,
  type ContextReuseCandidateInput,
} from '../src/domain/context-reuse-selector.js';
import {
  DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
  resolveCrossBatchContextPolicy,
} from '../src/domain/efficiency-flags.js';
import type { SessionTask } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s199-c1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
  for (const roleId of ['fixer', 'helper', 'reviewer', 'explorer'] as const) {
    app.roles.setRoleBinding(roleId, {
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-5',
    });
  }
}

class C1UsageBridge extends FakeBridge {
  constructor(
    private readonly fn: (
      req: ExecuteAgentRequest,
      idx: number,
    ) => Promise<{
      readonly text: string;
      readonly usage?: HarnessUsage;
      readonly throwError?: Error;
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.fn(request, idx);
    if (out.throwError) {
      throw out.throwError;
    }
    return {
      result: {
        runId: `run_s199_c1_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: out.usage ?? {
          turns: 1,
          toolCalls: 1,
          inputTokens: 10_000,
          outputTokens: 500,
          totalTokens: 10_500,
          contextTokens: 10_000,
          contextWindow: 1_000_000,
        },
      },
      warnings: [],
    };
  }
}

function taskKeyFromPrompt(prompt: string): string {
  const m = /# Task Execution Brief:\s*[^\s]+\s*·\s*([A-Z0-9_-]+)/u.exec(prompt);
  return m?.[1] ?? 'UNK';
}

function makeFakeTask(overrides: Partial<SessionTask> & { readonly key: string }): SessionTask {
  const now = '2026-12-30T10:00:00.000Z';
  return {
    id: `tsk_${overrides.key}`,
    scopeType: 'work_session',
    scopeId: 'ws_1',
    key: overrides.key,
    position: 1,
    title: overrides.title ?? `Task ${overrides.key}`,
    objective: overrides.objective ?? `Execute ${overrides.key}`,
    acceptance: overrides.acceptance ?? 'Tests pass',
    dependsOn: overrides.dependsOn ?? [],
    roleId: overrides.roleId ?? 'fixer',
    status: overrides.status ?? 'done',
    artifacts: overrides.artifacts ?? [],
    attempts: overrides.attempts ?? 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(async () => {
  while (openApps.length > 0) {
    try {
      await openApps.pop()!.close();
    } catch {
      // ignore cleanup
    }
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-199 Phase 5 C1 (G6): Exact 199999/200000/200001 token boundaries & cross-batch vs same-batch policy', () => {
  it('enforces exact 199,999 / 200,000 / 200,001 thresholds across new batches (compact_handoff for dependent, fresh for unrelated) and preserves same-batch warm reuse when window is ample', () => {
    const depTask = makeFakeTask({
      key: 'NEXT_DEP',
      objective: 'Update src/core/engine.ts follow-up',
      dependsOn: ['PREV_1'],
      stepId: 'implement',
      status: 'pending',
    });
    const unrelatedTask = makeFakeTask({
      key: 'NEXT_UNREL',
      objective: 'Update docs/guide.md',
      dependsOn: [],
      stepId: 'implement',
      status: 'pending',
    });

    const buildCand = (
      trustedContextTokens: number,
      opts?: { readonly contextWindow?: number; readonly batchId?: string; readonly stepId?: string },
    ): ContextReuseCandidateInput => ({
      workerSessionId: 'sid_prev_1',
      representativeTask: makeFakeTask({
        key: 'PREV_1',
        objective: 'Implement src/core/engine.ts',
        artifacts: ['src/core/engine.ts'],
        stepId: opts?.stepId ?? 'implement',
      }),
      historyTaskKeys: ['PREV_1'],
      touchedFiles: ['src/core/engine.ts'],
      trustedContextTokens,
      ...(opts?.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
      batchId: opts?.batchId ?? 'batch_1',
      stepId: opts?.stepId ?? 'implement',
      lastFinishedAtMs: Date.parse('2026-12-30T10:00:00.000Z'),
      lastPosition: 1,
    });

    // 1) Cross-batch boundaries with 1,000,000 window AND with omitted contextWindow
    for (const contextWindow of [1_000_000, undefined]) {
      // 199,999 < 200,000 -> continues warmly, metricsMissing MUST be false!
      const d199999 = selectWorkerContextStrategy({
        task: depTask,
        candidates: [buildCand(199_999, { contextWindow, batchId: 'batch_1' })],
        phase2ThresholdEnabled: true,
        phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
        currentBatchId: 'batch_2',
      });
      expect(d199999.mode).toBe('continue');
      expect(d199999.selectedWorkerSessionId).toBe('sid_prev_1');
      expect(d199999.metricsMissing).toBe(false);
      expect(d199999.rankedCandidates[0]?.windowPressure).toBe('low');

      // 200,000 >= 200,000 in NEW batch -> compact_handoff for dependent, fresh for unrelated
      const d200000Dep = selectWorkerContextStrategy({
        task: depTask,
        candidates: [buildCand(200_000, { contextWindow, batchId: 'batch_1' })],
        phase2ThresholdEnabled: true,
        phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
        currentBatchId: 'batch_2',
        hasStructuredUpstreamHandoff: true,
      });
      expect(d200000Dep.mode).toBe('compact_handoff');
      expect(d200000Dep.useCompactHandoff).toBe(true);
      expect(d200000Dep.crossBatchThresholdTriggered).toBe(true);
      expect(d200000Dep.selectedWorkerSessionId).toBeUndefined();

      const d200000Unrel = selectWorkerContextStrategy({
        task: unrelatedTask,
        candidates: [buildCand(200_000, { contextWindow, batchId: 'batch_1' })],
        phase2ThresholdEnabled: true,
        phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
        currentBatchId: 'batch_2',
      });
      expect(d200000Unrel.mode).toBe('fresh');
      expect(d200000Unrel.useCompactHandoff).toBe(false);
      expect(d200000Unrel.crossBatchThresholdTriggered).toBe(true);

      // 200,001 >= 200,000 in NEW batch -> compact_handoff for dependent, fresh for unrelated
      const d200001Dep = selectWorkerContextStrategy({
        task: depTask,
        candidates: [buildCand(200_001, { contextWindow, batchId: 'batch_1' })],
        phase2ThresholdEnabled: true,
        phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
        currentBatchId: 'batch_2',
        hasStructuredUpstreamHandoff: true,
      });
      expect(d200001Dep.mode).toBe('compact_handoff');
      expect(d200001Dep.crossBatchThresholdTriggered).toBe(true);

      const d200001Unrel = selectWorkerContextStrategy({
        task: unrelatedTask,
        candidates: [buildCand(200_001, { contextWindow, batchId: 'batch_1' })],
        phase2ThresholdEnabled: true,
        phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
        currentBatchId: 'batch_2',
      });
      expect(d200001Unrel.mode).toBe('fresh');
      expect(d200001Unrel.crossBatchThresholdTriggered).toBe(true);
    }

    // 2) Same-batch direct dependency / file overlap with ample remaining window (205k / 1M -> 795k remaining) continues warmly!
    const sameBatchAmple = selectWorkerContextStrategy({
      task: depTask,
      candidates: [buildCand(205_000, { contextWindow: 1_000_000, batchId: 'batch_1', stepId: 'implement' })],
      phase2ThresholdEnabled: true,
      phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
      currentBatchId: 'batch_1',
      currentStepId: 'implement',
    });
    expect(sameBatchAmple.mode).toBe('continue');
    expect(sameBatchAmple.selectedWorkerSessionId).toBe('sid_prev_1');
    expect(sameBatchAmple.rankedCandidates[0]?.sameBatch).toBe(true);
    expect(sameBatchAmple.rankedCandidates[0]?.windowPressure).toBe('low');

    // Same batch but stepId changed (new phase!) -> treated as cross-batch -> rotates to compact_handoff!
    const phaseChanged = selectWorkerContextStrategy({
      task: { ...depTask, stepId: 'verify' },
      candidates: [buildCand(205_000, { contextWindow: 1_000_000, batchId: 'batch_1', stepId: 'implement' })],
      phase2ThresholdEnabled: true,
      phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
      currentBatchId: 'batch_1',
      currentStepId: 'verify',
    });
    expect(phaseChanged.mode).toBe('compact_handoff');
    expect(phaseChanged.rankedCandidates[0]?.sameBatch).toBe(false);
    expect(phaseChanged.crossBatchThresholdTriggered).toBe(true);

    // Same batch with tight window (185k / 200k -> 15k remaining) -> compact_handoff!
    const sameBatchTight = selectWorkerContextStrategy({
      task: depTask,
      candidates: [buildCand(185_000, { contextWindow: 200_000, batchId: 'batch_1', stepId: 'implement' })],
      phase2ThresholdEnabled: true,
      phase2ThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
      currentBatchId: 'batch_1',
      currentStepId: 'implement',
    });
    expect(sameBatchTight.mode).toBe('compact_handoff');
    expect(sameBatchTight.rankedCandidates[0]?.windowPressure).toBe('tight');

    // Policy helper & strategy comparison check
    expect(resolveCrossBatchContextPolicy({ env: {} })).toEqual({
      smartContextReuseEnabled: true,
      crossBatchThresholdEnabled: false,
      crossBatchThresholdTokens: 200_000,
    });
    expect(
      resolveCrossBatchContextPolicy({ env: { ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD: '200000' } }),
    ).toEqual({
      smartContextReuseEnabled: true,
      crossBatchThresholdEnabled: true,
      crossBatchThresholdTokens: 200_000,
    });

    const cmp = compareContextReuseStrategies({
      task: depTask,
      candidates: [buildCand(200_000, { contextWindow: 1_000_000, batchId: 'batch_1' })],
      phase2ThresholdEnabled: true,
      phase2ThresholdTokens: 200_000,
      currentBatchId: 'batch_2',
      hasStructuredUpstreamHandoff: true,
    });
    expect(cmp.mru.mode).toBe('continue');
    expect(cmp.mru.estimatedWarmCacheReadTokens).toBe(200_000);
    expect(cmp.phase2Threshold.mode).toBe('fresh');
    expect(cmp.smartC1.mode).toBe('compact_handoff');
    expect(cmp.smartC1.estimatedColdStartCostTokens).toBeLessThan(
      cmp.phase2Threshold.estimatedColdStartCostTokens,
    );
  });
});

describe('S-199 Phase 5 C1 (G6): End-to-end OrcApp boundaries, isolation, missing metrics & stale handoff invalidation', () => {
  it('enforces 199,999 / 200,000 / 200,001 end-to-end with 6-field compact handoff, preserved originals, and stale artifact invalidation', async () => {
    const dir = await makeTempDir('orc-s199-c1-e2e-');
    const engineFile = path.join(dir, 'src/core/engine.ts');
    const billingFile = path.join(dir, 'src/billing/calc.ts');
    await fsp.mkdir(path.dirname(engineFile), { recursive: true });
    await fsp.mkdir(path.dirname(billingFile), { recursive: true });
    await fsp.writeFile(engineFile, 'export function runEngine() { return 1; }\n', 'utf8');
    await fsp.writeFile(billingFile, 'export function calcTotal() { return 10; }\n', 'utf8');

    const capturedBriefs = new Map<string, string>();
    const tokenByKey: Record<string, number> = {
      B1_199999: 199_999,
      B2_CONT: 200_000,
      B3_200001_SEED: 200_001,
      STALE_SEED: 45_000,
    };

    const bridge = new C1UsageBridge(async (req) => {
      const key = taskKeyFromPrompt(req.input);
      capturedBriefs.set(key, req.input);
      const ctxTokens = tokenByKey[key] ?? 25_000;
      if (key === 'B1_199999' || key === 'B2_CONT') {
        return {
          text: [
            '## Summary',
            `Completed ${key} on engine with full trace.`,
            '## Verification',
            '- vitest run tests/engine.test.ts passed (0 errors)',
            '## Unresolved',
            '- Pending edge case check for negative timeout values',
            '## Artifacts',
            '- src/core/engine.ts:L1-L1',
          ].join('\n'),
          usage: {
            turns: 2,
            toolCalls: 3,
            inputTokens: ctxTokens,
            outputTokens: 1_200,
            totalTokens: ctxTokens + 1_200,
            contextTokens: ctxTokens,
            contextWindow: 1_000_000,
          },
        };
      }
      if (key === 'STALE_SEED') {
        return {
          text: [
            '## Summary',
            'Analyzed billing calc v1 (ORIGINAL_BILLING_EVIDENCE).',
            '## Verification',
            '- vitest run tests/billing.test.ts passed',
            '## Artifacts',
            '- src/billing/calc.ts:L1-L1',
          ].join('\n'),
          usage: {
            turns: 1,
            toolCalls: 2,
            inputTokens: 45_000,
            outputTokens: 600,
            totalTokens: 45_600,
            contextTokens: 45_000,
            contextWindow: 1_000_000,
          },
        };
      }
      return {
        text: `## Summary\nFinished ${key}.\n## Artifacts\n- src/core/engine.ts:L1-L1`,
        usage: {
          turns: 1,
          toolCalls: 1,
          inputTokens: ctxTokens,
          outputTokens: 400,
          totalTokens: ctxTokens + 400,
          contextTokens: ctxTokens,
          contextWindow: 1_000_000,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextAutoReuseThresholdTokens: 200_000,
      },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G6 boundaries & compact handoff',
      goal: 'Verify 199999/200000/200001 and stale invalidation',
      cwd: dir,
    });
    app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'active',
      confirmedIntent: 'Keep engine deterministic',
      criterion: 'All G6 assertions pass',
      decisions: ['Use bounded symbol reads'],
      blockers: ['Never drop approval gates'],
      nextAction: 'Harden timeout validation',
      contextSummary: 'active',
    });

    // 1) B1 finishes at 199,999 contextTokens (< 200,000) -> B2_CONT in a NEW batch continues on SAME worker!
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B1_199999',
      title: 'Engine pass 1',
      objective: 'Update src/core/engine.ts pass 1',
      roleId: 'fixer',
    });
    const rB1 = await app.sessionTasks.runTask(ws.id, 'B1_199999', {
      stickyWorker: true,
      batchId: 'batch_1',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B2_CONT',
      title: 'Engine pass 2',
      objective: 'Refine src/core/engine.ts pass 2',
      dependsOn: ['B1_199999'],
      roleId: 'fixer',
    });
    const rB2 = await app.sessionTasks.runTask(ws.id, 'B2_CONT', {
      stickyWorker: true,
      batchId: 'batch_2',
    });
    expect(rB2.task.workerSessionId).toBe(rB1.task.workerSessionId);
    expect(rB2.contextReuseDecision?.mode).toBe('continue');
    expect(rB2.contextReuseDecision?.metricsMissing).toBe(false);

    // 2) B2_CONT finishes at EXACTLY 200,000 contextTokens:
    //    - Dependent task in SAME batch ('batch_2') with ample 1M window continues warmly!
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B2_SAME_BATCH',
      title: 'Same-batch engine tweak',
      objective: 'Tweak src/core/engine.ts in same batch',
      dependsOn: ['B2_CONT'],
      roleId: 'fixer',
    });
    // Temporarily keep B2_CONT's worker at 200,000 by running B2_SAME_BATCH on batch_2
    const rSameBatch = await app.sessionTasks.runTask(ws.id, 'B2_SAME_BATCH', {
      stickyWorker: true,
      batchId: 'batch_2',
    });
    expect(rSameBatch.task.workerSessionId).toBe(rB2.task.workerSessionId);
    expect(rSameBatch.contextReuseDecision?.mode).toBe('continue');

    //    - Now seed a 200,001 worker on batch_3 and verify NEW batch ('batch_4'):
    //      (a) dependent task gets compact_handoff with all 6 required fields + preserved originals
    //      (b) unrelated task gets fresh
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B3_200001_SEED',
      title: 'Heavy seed at 200001',
      objective: 'Inspect src/core/engine.ts',
      roleId: 'fixer',
    });
    const rSeed = await app.sessionTasks.runTask(ws.id, 'B3_200001_SEED', {
      stickyWorker: false,
      batchId: 'batch_3',
    });
    // Force only rSeed to be eligible in a fresh session for clean 200,001 check
    const ws2 = app.workSessions.createWorkSession({
      title: 'G6 200001 cross-batch check',
      goal: 'Verify 200001 compact_handoff vs fresh',
      cwd: dir,
    });
    app.checkpoints.saveCheckpoint(ws2.id, {
      stage: 'active',
      confirmedIntent: 'Zero context bloat across batches',
      criterion: 'Verify all 6 compact handoff fields',
      decisions: ['Keep originals via task_get_output'],
      blockers: ['Preserve gate constraint'],
      nextAction: 'Apply follow-up patch',
      contextSummary: 'active',
    });
    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'B2_CONT',
      title: 'Seed 200000 worker',
      objective: 'Implement src/core/engine.ts',
      roleId: 'fixer',
    });
    const rWs2Seed = await app.sessionTasks.runTask(ws2.id, 'B2_CONT', {
      stickyWorker: false,
      batchId: 'batch_a',
    });
    expect(rSeed.task.status).toBe('done');

    // Cross-batch dependent task -> compact_handoff with 6 structured fields!
    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'DEP_200K',
      title: 'Dependent after 200k',
      objective: 'Fix timeout edge case in src/core/engine.ts',
      acceptance: 'Engine timeout tests pass',
      dependsOn: ['B2_CONT'],
      roleId: 'fixer',
    });
    const rDep200k = await app.sessionTasks.runTask(ws2.id, 'DEP_200K', {
      stickyWorker: true,
      batchId: 'batch_b',
    });
    expect(rDep200k.task.workerSessionId).not.toBe(rWs2Seed.task.workerSessionId);
    expect(rDep200k.contextReuseDecision?.mode).toBe('compact_handoff');
    expect(rDep200k.contextReuseDecision?.crossBatchThresholdTriggered).toBe(true);

    const compactBrief = capturedBriefs.get('DEP_200K') ?? '';
    expect(compactBrief).toContain('## Compact Handoff Context');
    expect(compactBrief).toContain('- Goal:');
    expect(compactBrief).toContain('- Constraints:');
    expect(compactBrief).toContain('Preserve gate constraint');
    expect(compactBrief).toContain('- Unresolved Findings:');
    expect(compactBrief).toContain('negative timeout values');
    expect(compactBrief).toContain('- Files & Versions:');
    expect(compactBrief).toContain('src/core/engine.ts [v=');
    expect(compactBrief).toContain('- Verification Results:');
    expect(compactBrief).toContain('tests/engine.test.ts passed');
    expect(compactBrief).toContain('- Next Step:');
    expect(compactBrief).toContain('task_get_output({ taskRef: "B2_CONT" })');

    // Original upstream worker output remains completely preserved and retrievable!
    const origOutput = app.sessionTasks.getTaskOutput(ws2.id, 'B2_CONT');
    expect(origOutput.output).toContain('Completed B2_CONT on engine with full trace.');

    // Cross-batch UNRELATED task against 200,001 worker -> fresh!
    const ws3 = app.workSessions.createWorkSession({
      title: 'G6 unrelated 200001 fresh',
      goal: 'Verify unrelated task rotates to fresh',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws3.id, {
      key: 'B3_200001_SEED',
      title: 'Seed 200001 worker',
      objective: 'Work on src/core/engine.ts',
      roleId: 'fixer',
    });
    const rWs3Seed = await app.sessionTasks.runTask(ws3.id, 'B3_200001_SEED', {
      stickyWorker: false,
      batchId: 'batch_x',
    });
    app.sessionTasks.upsertTask('work_session', ws3.id, {
      key: 'UNREL_200001',
      title: 'Unrelated docs task',
      objective: 'Update docs/changelog.md',
      roleId: 'fixer',
    });
    const rUnrel = await app.sessionTasks.runTask(ws3.id, 'UNREL_200001', {
      stickyWorker: true,
      batchId: 'batch_y',
    });
    expect(rUnrel.task.workerSessionId).not.toBe(rWs3Seed.task.workerSessionId);
    expect(rUnrel.contextReuseDecision?.mode).toBe('fresh');
    expect(rUnrel.contextReuseDecision?.crossBatchThresholdTriggered).toBe(true);
    expect(capturedBriefs.get('UNREL_200001')).not.toContain('## Compact Handoff Context');

    // 3) Stale artifact invalidation: modify src/billing/calc.ts on disk AFTER STALE_SEED finishes
    //    -> pre-selection freshness check refuses stale warm reuse AND brief marks file stale=true!
    const wsStale = app.workSessions.createWorkSession({
      title: 'G6 stale artifact invalidation',
      goal: 'Refuse stale warm context and invalidate changed handoff file',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', wsStale.id, {
      key: 'STALE_SEED',
      title: 'Billing v1',
      objective: 'Analyze src/billing/calc.ts',
      roleId: 'fixer',
    });
    const rStaleSeed = await app.sessionTasks.runTask(wsStale.id, 'STALE_SEED', {
      stickyWorker: true,
      batchId: 'batch_s1',
    });

    // Mutate src/billing/calc.ts on disk so STALE_SEED's captured contentVersion is now stale!
    await fsp.writeFile(
      billingFile,
      'export function calcTotal() { return 999; /* modified externally */ }\n',
      'utf8',
    );

    app.sessionTasks.upsertTask('work_session', wsStale.id, {
      key: 'STALE_FOLLOW',
      title: 'Billing follow-up after disk change',
      objective: 'Update src/billing/calc.ts rounding',
      dependsOn: ['STALE_SEED'],
      roleId: 'fixer',
    });
    const rStaleFollow = await app.sessionTasks.runTask(wsStale.id, 'STALE_FOLLOW', {
      stickyWorker: true,
      batchId: 'batch_s1', // Even in same batch with low 45k tokens, stale artifact prevents trusting warm context!
    });
    expect(rStaleFollow.task.workerSessionId).not.toBe(rStaleSeed.task.workerSessionId);
    expect(rStaleFollow.contextReuseDecision?.mode).toBe('compact_handoff');
    expect(rStaleFollow.contextReuseDecision?.basis).toBe('stale_artifact_rotate');
    expect(rStaleFollow.contextReuseDecision?.staleArtifactAvoided).toBe(true);

    const staleBrief = capturedBriefs.get('STALE_FOLLOW') ?? '';
    expect(staleBrief).toContain('stale=true');
    expect(staleBrief).toContain('Stale Handoff Invalidation');
    expect(staleBrief).toContain('src/billing/calc.ts');
    expect(app.sessionTasks.getContextReuseStats().staleArtifactAvoidedCount).toBeGreaterThanOrEqual(
      1,
    );
  });

  it('preserves legal explicit reuse and same-task retry priority while blocking ALL cross-domain, cross-worktree, cross-role, cross-binding, and active-worker isolation violations', async () => {
    const dir = await makeTempDir('orc-s199-c1-iso-');
    const wtA = await makeTempDir('orc-s199-c1-wta-');
    const wtB = await makeTempDir('orc-s199-c1-wtb-');

    let failOnce = true;
    const bridge = new C1UsageBridge(async (req) => {
      const key = taskKeyFromPrompt(req.input);
      if (key === 'RETRY_TASK' && failOnce) {
        failOnce = false;
        return {
          text: '',
          throwError: new Error('transient network timeout'),
        };
      }
      return {
        text: `## Summary\nCompleted ${key}.`,
        usage: {
          turns: 2,
          toolCalls: 2,
          inputTokens: 215_000,
          outputTokens: 1_000,
          totalTokens: 216_000,
          contextTokens: 215_000, // Over 200k threshold!
          contextWindow: 1_000_000,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextAutoReuseThresholdTokens: 200_000,
      },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const domA = app.domains.create({ name: 'Domain Alpha', slug: 'dom-alpha', cwd: wtA });
    const domB = app.domains.create({ name: 'Domain Beta', slug: 'dom-beta', cwd: wtA });

    const wsA = app.workSessions.createWorkSession({
      domainSlug: domA.slug,
      title: 'Session in Domain A',
      goal: 'Isolation & priority tests',
      cwd: wtA,
    });

    // 1) Legal explicit reuse over 215k threshold keeps priority
    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'HEAVY_A',
      title: 'Heavy task A',
      objective: 'Work on src/a.ts',
      roleId: 'fixer',
    });
    const rHeavyA = await app.sessionTasks.runTask(wsA.id, 'HEAVY_A', { stickyWorker: false });

    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'EXPLICIT_OK',
      title: 'Legal explicit reuse',
      objective: 'Continue src/a.ts',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'HEAVY_A',
    });
    const rExplicitOk = await app.sessionTasks.runTask(wsA.id, 'EXPLICIT_OK', {
      stickyWorker: true,
    });
    expect(rExplicitOk.task.workerSessionId).toBe(rHeavyA.task.workerSessionId);
    expect(rExplicitOk.contextReuseDecision?.basis).toBe('explicit_reuse');

    // 2) Illegal explicit reuse across roles (helper asking to reuse fixer's HEAVY_A) MUST be blocked!
    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'EXPLICIT_WRONG_ROLE',
      title: 'Cross-role explicit attempt',
      objective: 'Try reusing fixer worker as helper',
      roleId: 'helper',
      reuseWorkerFromTaskKey: 'HEAVY_A',
    });
    const rWrongRole = await app.sessionTasks.runTask(wsA.id, 'EXPLICIT_WRONG_ROLE', {
      stickyWorker: true,
    });
    expect(rWrongRole.task.workerSessionId).not.toBe(rHeavyA.task.workerSessionId);

    // 3) Same-task retry retains worker session even over 215k threshold when isolation holds
    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'RETRY_TASK',
      title: 'Retryable task',
      objective: 'Run retryable op',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'HEAVY_A',
    });
    await expect(app.sessionTasks.runTask(wsA.id, 'RETRY_TASK', { stickyWorker: true })).rejects.toThrow(
      'transient network timeout',
    );
    const rRetriedSameRole = await app.sessionTasks.retryTask(wsA.id, 'RETRY_TASK');
    expect(rRetriedSameRole.task.workerSessionId).toBe(rHeavyA.task.workerSessionId);
    expect(rRetriedSameRole.contextReuseDecision?.basis).toBe('same_task_retry');

    // 4) Same-task retry MUST NOT break role isolation when roleId is changed on retry!
    app.store.updateSessionTask(rRetriedSameRole.task.id, { status: 'failed' });
    const rRetriedDiffRole = await app.sessionTasks.retryTask(wsA.id, 'RETRY_TASK', {
      roleId: 'helper',
    });
    expect(rRetriedDiffRole.task.workerSessionId).not.toBe(rHeavyA.task.workerSessionId);

    // 5) Cross-worktree isolation: switching session worktree MUST reject BOTH auto AND explicit reuse of wtA worker!
    app.store.updateWorkSession(wsA.id, {
      worktree: {
        sourceCwd: wtA,
        repoRoot: dir,
        worktreePath: wtB,
        worktreeCwd: wtB,
        branch: 'feat/wt-b',
        baseBranch: 'main',
        baseCommit: '0000000000000000000000000000000000000000',
        status: 'active',
        createdAt: new Date().toISOString(),
      },
    });
    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'EXPLICIT_CROSS_WT',
      title: 'Cross-worktree explicit attempt',
      objective: 'Continue src/a.ts in wtB',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'HEAVY_A',
    });
    const rCrossWt = await app.sessionTasks.runTask(wsA.id, 'EXPLICIT_CROSS_WT', {
      stickyWorker: true,
    });
    expect(rCrossWt.task.workerSessionId).not.toBe(rHeavyA.task.workerSessionId);

    // 6) Cross-domain isolation: session in Domain B NEVER reuses Domain A worker even with same cwd & explicit key!
    const wsB = app.workSessions.createWorkSession({
      domainSlug: domB.slug,
      title: 'Session in Domain B',
      goal: 'Verify zero cross-domain reuse',
      cwd: wtA,
    });
    app.sessionTasks.upsertTask('work_session', wsB.id, {
      key: 'DOM_B_TASK',
      title: 'Domain B fixer',
      objective: 'Work on src/a.ts',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'HEAVY_A',
    });
    const rDomB = await app.sessionTasks.runTask(wsB.id, 'DOM_B_TASK', { stickyWorker: true });
    expect(rDomB.task.workerSessionId).not.toBe(rHeavyA.task.workerSessionId);

    // 7) Binding mismatch isolation (gpt-5 vs gpt-5-mini) blocks explicit reuse too
    app.sessionTasks.upsertTask('work_session', wsB.id, {
      key: 'DOM_B_MINI',
      title: 'Domain B mini binding',
      objective: 'Work on src/a.ts with mini',
      roleId: 'fixer',
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5-mini' },
      reuseWorkerFromTaskKey: 'DOM_B_TASK',
    });
    const rDomBMini = await app.sessionTasks.runTask(wsB.id, 'DOM_B_MINI', { stickyWorker: true });
    expect(rDomBMini.task.workerSessionId).not.toBe(rDomB.task.workerSessionId);

    // 8) Active-status isolation: if target worker session has an in_progress or waiting_approval task,
    //    BOTH auto and explicit reuse MUST refuse to share the busy worker session
    const busyTask = app.sessionTasks.upsertTask('work_session', wsB.id, {
      key: 'BUSY_HOLDER',
      title: 'Holds DOM_B_TASK worker busy',
      objective: 'Busy task',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(busyTask.id, {
      status: 'waiting_approval',
      workerSessionId: rDomB.task.workerSessionId!,
    });
    app.sessionTasks.upsertTask('work_session', wsB.id, {
      key: 'EXPLICIT_WHILE_BUSY',
      title: 'Attempt reuse of busy worker',
      objective: 'Work on src/a.ts',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'DOM_B_TASK',
    });
    const rWhileBusy = await app.sessionTasks.runTask(wsB.id, 'EXPLICIT_WHILE_BUSY', {
      stickyWorker: true,
    });
    expect(rWhileBusy.task.workerSessionId).not.toBe(rDomB.task.workerSessionId);
  });

  it('never treats cumulative totalTokens or externalContext as trusted contextTokens, falls back to original reuse, and records missing metrics separately', async () => {
    const dir = await makeTempDir('orc-s199-c1-missing-metrics-');
    const bridge = new C1UsageBridge(async (req) => {
      const key = taskKeyFromPrompt(req.input);
      if (key === 'TOTAL_ONLY') {
        // Huge totalTokens = 500,000, NO contextTokens -> MUST NOT rotate!
        return {
          text: '## Summary\nCompleted with totalTokens only.',
          usage: {
            turns: 5,
            toolCalls: 8,
            inputTokens: 480_000,
            outputTokens: 20_000,
            totalTokens: 500_000,
          },
        };
      }
      if (key === 'EXT_ONLY') {
        // externalContext = true -> untrusted -> MUST NOT rotate!
        return {
          text: '## Summary\nCompleted with externalContext.',
          usage: {
            turns: 2,
            toolCalls: 2,
            inputTokens: 320_000,
            outputTokens: 2_000,
            totalTokens: 322_000,
            contextTokens: 320_000,
            contextWindow: 400_000,
            externalContext: true,
          },
        };
      }
      return { text: '## Summary\nFollow-up done.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextAutoReuseThresholdTokens: 200_000,
      },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    // 1) totalTokens-only run -> trusted contextTokens is undefined -> falls back to original continue + records missing metrics
    const ws1 = app.workSessions.createWorkSession({
      title: 'Missing contextTokens fallback',
      goal: 'Never use totalTokens as window occupancy',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'TOTAL_ONLY',
      title: 'Total tokens only',
      objective: 'Run heavy multi-turn op',
      roleId: 'fixer',
    });
    const rTotal = await app.sessionTasks.runTask(ws1.id, 'TOTAL_ONLY', {
      stickyWorker: true,
      batchId: 'batch_m1',
    });
    expect(app.sessionTasks.getLatestTrustedContextTokens(rTotal.task.workerSessionId!)).toBeUndefined();

    app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'AFTER_TOTAL_ONLY',
      title: 'Follow-up after totalTokens-only',
      objective: 'Continue work',
      roleId: 'fixer',
    });
    const rAfterTotal = await app.sessionTasks.runTask(ws1.id, 'AFTER_TOTAL_ONLY', {
      stickyWorker: true,
      batchId: 'batch_m2',
    });
    expect(rAfterTotal.task.workerSessionId).toBe(rTotal.task.workerSessionId);
    expect(rAfterTotal.contextReuseDecision?.mode).toBe('continue');
    expect(rAfterTotal.contextReuseDecision?.metricsMissing).toBe(true);
    expect(app.sessionTasks.getContextReuseStats().missingMetricsFallbackCount).toBeGreaterThanOrEqual(
      1,
    );
    expect(app.sessionTasks.getAutoReuseThresholdStats().fallbackMissingContextTokens).toBe(1);
    expect(app.sessionTasks.getAutoReuseThresholdStats().skippedOverThreshold).toBe(0);

    // 2) externalContext=true run -> treated as untrusted/missing -> falls back cleanly
    const ws2 = app.workSessions.createWorkSession({
      title: 'ExternalContext untrusted fallback',
      goal: 'Ignore externalContext metrics',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'EXT_ONLY',
      title: 'External context task',
      objective: 'Run external delegation',
      roleId: 'fixer',
    });
    const rExt = await app.sessionTasks.runTask(ws2.id, 'EXT_ONLY', {
      stickyWorker: true,
      batchId: 'batch_e1',
    });
    expect(app.sessionTasks.getLatestTrustedContextTokens(rExt.task.workerSessionId!)).toBeUndefined();

    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'AFTER_EXT_ONLY',
      title: 'Follow-up after externalContext',
      objective: 'Continue work',
      roleId: 'fixer',
    });
    const rAfterExt = await app.sessionTasks.runTask(ws2.id, 'AFTER_EXT_ONLY', {
      stickyWorker: true,
      batchId: 'batch_e2',
    });
    expect(rAfterExt.task.workerSessionId).toBe(rExt.task.workerSessionId);
    expect(rAfterExt.contextReuseDecision?.metricsMissing).toBe(true);
    expect(app.sessionTasks.getAutoReuseThresholdStats().fallbackMissingContextTokens).toBe(2);
  });

  it('blocks auto-reuse on ANY stale captured artifact (even unrelated target files), injects Stale Handoff Invalidation on explicit reuse/retry, persists effectiveWorktreeRoot across restart, and records real observed metrics bucketed by reuse mode', async () => {
    const dir = await makeTempDir('orc-s199-c1-remediation-');
    const dbPath = path.join(dir, 'orc-c1-rem.sqlite');
    const wtA = await makeTempDir('orc-s199-c1-rem-wta-');
    const wtB = await makeTempDir('orc-s199-c1-rem-wtb-');

    const billingFile = path.join(wtA, 'src/billing/calc.ts');
    const otherFile = path.join(wtA, 'src/other/util.ts');
    await fsp.mkdir(path.dirname(billingFile), { recursive: true });
    await fsp.mkdir(path.dirname(otherFile), { recursive: true });
    await fsp.writeFile(billingFile, 'export const v = 1;\n', 'utf8');
    await fsp.writeFile(otherFile, 'export const u = 1;\n', 'utf8');

    const capturedBriefs = new Map<string, string>();
    const bridge = new C1UsageBridge(async (req) => {
      const key = taskKeyFromPrompt(req.input);
      capturedBriefs.set(key, req.input);

      if (key === 'SEED_STALE') {
        await req.onEvent?.({
          type: 'tool.started',
          toolCallId: 'tc_read_1',
          toolName: 'read_file',
          title: 'src/billing/calc.ts',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          toolCallId: 'tc_read_1',
          toolName: 'read_file',
          content: 'export const v = 1;',
          isError: false,
        });
        return {
          text: '## Summary\nRead billing v1.\n## Artifacts\n- src/billing/calc.ts:L1-L1',
          usage: {
            turns: 1,
            toolCalls: 1,
            inputTokens: 12_000,
            cacheReadTokens: 0,
            outputTokens: 400,
            totalTokens: 12_400,
            contextTokens: 12_000,
            contextWindow: 1_000_000,
          },
        };
      }
      if (key === 'EXPLICIT_STALE') {
        return {
          text: '## Summary\nRe-read live billing after invalidation.\n## Artifacts\n- src/billing/calc.ts:L1-L1',
          usage: {
            turns: 1,
            toolCalls: 0,
            inputTokens: 14_000,
            cacheReadTokens: 10_000,
            outputTokens: 300,
            totalTokens: 14_300,
            contextTokens: 14_000,
            contextWindow: 1_000_000,
          },
        };
      }
      if (key === 'UNMEASURED_RUN') {
        return {
          text: '## Summary\nCompleted without token usage.',
          usage: {
            turns: 1,
            toolCalls: 0,
          },
        };
      }
      await req.onEvent?.({
        type: 'tool.started',
        toolCallId: `tc_outline_${key}`,
        toolName: 'code_outline',
        title: 'src/other/util.ts',
      });
      await req.onEvent?.({
        type: 'tool.completed',
        toolCallId: `tc_outline_${key}`,
        toolName: 'code_outline',
        content: 'u: number',
        isError: false,
      });
      return {
        text: `## Summary\nDone ${key}.\n## Artifacts\n- src/other/util.ts:L1-L1`,
        usage: {
          turns: 1,
          toolCalls: 1,
          inputTokens: 6_000,
          cacheReadTokens: 2_000,
          outputTokens: 250,
          totalTokens: 6_250,
          contextTokens: 6_000,
          contextWindow: 1_000_000,
        },
      };
    });

    const app1 = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextAutoReuseThresholdTokens: 200_000,
      },
    });
    seedProvidersAndRoles(app1);

    const ws = app1.workSessions.createWorkSession({
      title: 'C-REMEDIATION C1 checks',
      goal: 'Verify P1-3, P2-1, P2-2',
      cwd: dir,
    });
    app1.store.updateWorkSession(ws.id, {
      worktree: {
        sourceCwd: dir,
        repoRoot: dir,
        worktreePath: wtA,
        worktreeCwd: wtA,
        branch: 'feat/wt-a',
        baseBranch: 'main',
        baseCommit: '0000000000000000000000000000000000000000',
        status: 'active',
        createdAt: new Date().toISOString(),
      },
    });

    // 1) SEED_STALE runs in wtA -> task_worker session MUST persist cwd = wtA (effectiveWorktreeRoot)!
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SEED_STALE',
      title: 'Seed billing artifact',
      objective: 'Analyze src/billing/calc.ts',
      roleId: 'fixer',
    });
    const rSeed = await app1.sessionTasks.runTask(ws.id, 'SEED_STALE', {
      stickyWorker: true,
      batchId: 'b_rem_1',
    });
    expect(app1.store.getSession(rSeed.task.workerSessionId!)?.cwd).toBe(wtA);

    // Mutate src/billing/calc.ts on disk -> SEED_STALE now has stale captured artifact!
    await fsp.writeFile(billingFile, 'export const v = 2; // externally modified\n', 'utf8');

    // 2) P1-3 ①: Unrelated target file (src/other/util.ts) MUST NOT auto-continue stale SEED_STALE!
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'UNREL_AFTER_STALE',
      title: 'Unrelated task after stale artifact',
      objective: 'Edit src/other/util.ts',
      roleId: 'fixer',
    });
    const rUnrelStale = await app1.sessionTasks.runTask(ws.id, 'UNREL_AFTER_STALE', {
      stickyWorker: true,
      batchId: 'b_rem_1',
    });
    expect(rUnrelStale.task.workerSessionId).not.toBe(rSeed.task.workerSessionId);
    expect(rUnrelStale.contextReuseDecision?.mode).toBe('fresh');
    expect(rUnrelStale.contextReuseDecision?.basis).toBe('stale_artifact_rotate');
    expect(rUnrelStale.contextReuseDecision?.staleArtifactAvoided).toBe(true);

    // 3) P1-3 ②: Explicit reuseWorkerFromTaskKey keeps reusing SEED_STALE, AND injects Stale Handoff Invalidation into ## Sticky Worker Continuation!
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'EXPLICIT_STALE',
      title: 'Explicit reuse of stale worker',
      objective: 'Update src/billing/calc.ts',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'SEED_STALE',
    });
    const rExplicitStale = await app1.sessionTasks.runTask(ws.id, 'EXPLICIT_STALE', {
      stickyWorker: true,
    });
    expect(rExplicitStale.task.workerSessionId).toBe(rSeed.task.workerSessionId);
    expect(rExplicitStale.contextReuseDecision?.basis).toBe('explicit_reuse');
    const explicitBrief = capturedBriefs.get('EXPLICIT_STALE') ?? '';
    expect(explicitBrief).toContain('## Sticky Worker Continuation');
    expect(explicitBrief).toContain('Stale Handoff Invalidation: src/billing/calc.ts');

    // 4) P2-2: Run one unmeasured task (missing token usage) and verify observedByMode buckets!
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'UNMEASURED_RUN',
      title: 'Unmeasured usage run',
      objective: 'Run without usage tokens',
      roleId: 'helper',
    });
    await app1.sessionTasks.runTask(ws.id, 'UNMEASURED_RUN', { stickyWorker: false });

    const stats = app1.sessionTasks.getContextReuseStats();
    expect(stats.observedByMode.fresh.runs).toBeGreaterThanOrEqual(3);
    expect(stats.observedByMode.fresh.measuredRuns).toBeGreaterThanOrEqual(2);
    expect(stats.observedByMode.fresh.unmeasuredRuns).toBe(1);
    expect(stats.observedByMode.fresh.inputTokens).toBeGreaterThanOrEqual(18_000);
    expect(stats.observedByMode.fresh.readFileToolCalls).toBeGreaterThanOrEqual(2);
    expect(stats.observedByMode.continue.runs).toBe(1);
    expect(stats.observedByMode.continue.measuredRuns).toBe(1);
    expect(stats.observedByMode.continue.cacheReadTokens).toBe(10_000);
    expect(stats.observedByMode.continue.readFileToolCalls).toBe(0);

    await app1.close();

    // 5) P2-1: Restart with fresh OrcApp (empty in-memory workerSessionWorktreeById) & switch worktree to wtB:
    //    Persisted sess.cwd (wtA) !== wtB MUST block even explicit reuse of SEED_STALE!
    const app2 = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge,
    });
    openApps.push(app2);
    seedProvidersAndRoles(app2);

    app2.store.updateWorkSession(ws.id, {
      worktree: {
        sourceCwd: dir,
        repoRoot: dir,
        worktreePath: wtB,
        worktreeCwd: wtB,
        branch: 'feat/wt-b',
        baseBranch: 'main',
        baseCommit: '0000000000000000000000000000000000000000',
        status: 'active',
        createdAt: new Date().toISOString(),
      },
    });
    app2.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'AFTER_RESTART_WTB',
      title: 'Post-restart task in wtB',
      objective: 'Edit src/other/util.ts in wtB',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'SEED_STALE',
    });
    const rRestartWtB = await app2.sessionTasks.runTask(ws.id, 'AFTER_RESTART_WTB', {
      stickyWorker: true,
    });
    expect(rRestartWtB.task.workerSessionId).not.toBe(rSeed.task.workerSessionId);
    expect(app2.store.getSession(rRestartWtB.task.workerSessionId!)?.cwd).toBe(wtB);
  });
});

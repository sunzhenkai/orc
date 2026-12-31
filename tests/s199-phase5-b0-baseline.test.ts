import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type { TaskDispatchResult, TaskWaitResult } from '../src/app/task-dispatch-manager.js';
import {
  DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
  resolveEfficiencyFlags,
} from '../src/domain/efficiency-flags.js';
import type { WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';
import {
  buildSanitizedHistoricalPhaseDataset,
  classifyHistoricalSampleOutcome,
  computeCostPerSuccessfulDelivery,
  computeMedian,
  computeP95,
  FALSE_COMPLETION_BASELINE_FIXTURES,
  G0_S188_BASELINE_METRICS,
  HISTORICAL_BASELINE_EXPECTATIONS,
  isVerifiedSuccessfulDelivery,
  S188_SANITIZED_BATCHES,
  summarizeHistoricalSampleDataset,
  summarizeSanitizedBatches,
  type HistoricalRunRecord,
} from './helpers/s199-phase5-baseline-fixtures.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s199-b0',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('helper', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('reviewer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v2',
  });
}

function getWorkSessionPluginTools(app: OrcApp, ws: WorkSession): Map<string, RegisteredPluginTool> {
  const domain = app.domains.getActive();
  const ctx: AgentPluginContext = {
    mode: 'work_session',
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
  };
  const taskTools = createSessionTasksPlugin(app.sessionTasks, app.workSessions).createTools(ctx);
  const wsTools = createWorkSessionsPlugin(app).createTools(ctx);
  return new Map([...taskTools, ...wsTools].map((tool) => [tool.name, tool]));
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-199 Phase 5 B0 (G0): baseline runtime flags & unified scoring math', () => {
  it('locks in default pre-Phase-5 experiment flags (waitYield/waitCompactResult/contextAutoReuseThreshold all OFF)', () => {
    const flags = resolveEfficiencyFlags({ env: {} });
    expect(flags).toEqual({
      waitYield: false,
      waitCompactResult: false,
      contextAutoReuseThreshold: false,
      contextAutoReuseThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
      contextScopedReadHint: false,
      handoffSimpleWaitRule: false,
    });
    expect(flags.contextAutoReuseThresholdTokens).toBe(200_000);
  });

  it('computes P95 via ceil(0.95*N) and never fabricates zero cost per successful delivery on zero successes or unknown cost', () => {
    expect(computeMedian([])).toBeNull();
    expect(computeMedian([10, 30, 20])).toBe(20);
    expect(computeMedian([10, 20, 30, 40])).toBe(25);

    // N = 24 -> ceil(0.95 * 24) = 23rd item (1-indexed)
    const twentyFour = Array.from({ length: 24 }, (_, idx) => (idx + 1) * 100);
    expect(computeP95(twentyFour)).toBe(2300);
    // N = 20 -> ceil(0.95 * 20) = 19th item
    const twenty = Array.from({ length: 20 }, (_, idx) => idx + 1);
    expect(computeP95(twenty)).toBe(19);
    expect(computeP95([])).toBeNull();

    // Never substitute 0 when unverified/zero successes
    expect(computeCostPerSuccessfulDelivery(0.12, 0)).toBeNull();
    expect(computeCostPerSuccessfulDelivery(null, 12)).toBeNull();
    expect(computeCostPerSuccessfulDelivery(undefined, 12)).toBeNull();
    expect(computeCostPerSuccessfulDelivery(-1, 12)).toBeNull();
    expect(computeCostPerSuccessfulDelivery(0.12, 12)).toBeCloseTo(0.01, 10);
  });
});

describe('S-199 Phase 5 B0 (G0): historical 96-run sample classification contract', () => {
  it('separates artifact assertionPassed from session outcome (completed / failed / unknown)', () => {
    const completedRun: HistoricalRunRecord = {
      categoryId: 'cat1',
      arm: 'control',
      pairIndex: 1,
      wallClockMs: 12000,
      assertionPassed: true,
      assertionDetails: ['taskDone=true', 'outcome=completed'],
    };
    const cat3FalsePassRun: HistoricalRunRecord = {
      categoryId: 'cat3',
      arm: 'control',
      pairIndex: 1,
      wallClockMs: 14000,
      assertionPassed: true,
      assertionDetails: [
        'nodeTestPass=true',
        'editedSrc=true',
        'untouchedTest=true',
        'outcome=failed',
      ],
    };
    const cat5UnrecordedOutcomeRun: HistoricalRunRecord = {
      categoryId: 'cat5',
      arm: 'candidate',
      pairIndex: 1,
      wallClockMs: 11000,
      assertionPassed: true,
      assertionDetails: ['hasHandoff=true', 'finalSource=heuristic'],
    };
    const failedArtifactButCompletedRun: HistoricalRunRecord = {
      categoryId: 'cat2',
      arm: 'candidate',
      pairIndex: 2,
      wallClockMs: 10000,
      assertionPassed: false,
      assertionDetails: ['verifiedTarget=false', 'outcome=completed'],
    };

    expect(classifyHistoricalSampleOutcome(completedRun)).toBe('completed');
    expect(isVerifiedSuccessfulDelivery(completedRun)).toBe(true);

    // cat3: assertionPassed=true yet session outcome=failed -> must be failed, never completed
    expect(classifyHistoricalSampleOutcome(cat3FalsePassRun)).toBe('failed');
    expect(isVerifiedSuccessfulDelivery(cat3FalsePassRun)).toBe(false);

    // cat5/cat6: missing outcome= -> must be unknown, never assumed completed
    expect(classifyHistoricalSampleOutcome(cat5UnrecordedOutcomeRun)).toBe('unknown');
    expect(isVerifiedSuccessfulDelivery(cat5UnrecordedOutcomeRun)).toBe(false);

    // completed outcome without passing assertions -> not a verified successful delivery
    expect(classifyHistoricalSampleOutcome(failedArtifactButCompletedRun)).toBe('completed');
    expect(isVerifiedSuccessfulDelivery(failedArtifactButCompletedRun)).toBe(false);
  });

  it('reproduces the exact 2 x 48 = 96 historical outcome matrix on sanitized offline fixtures (25 completed / 7 failed / 16 unknown per phase)', () => {
    const p3Runs = buildSanitizedHistoricalPhaseDataset('phase3');
    const p4Runs = buildSanitizedHistoricalPhaseDataset('phase4');
    const p3 = summarizeHistoricalSampleDataset(p3Runs);
    const p4 = summarizeHistoricalSampleDataset(p4Runs);
    const combined = summarizeHistoricalSampleDataset([...p3Runs, ...p4Runs]);

    for (const summary of [p3, p4]) {
      expect(summary.total).toBe(48);
      expect(summary.assertionPassed).toBe(48);
      expect(summary.completed).toBe(25);
      expect(summary.failed).toBe(7);
      expect(summary.unknown).toBe(16);
      expect(summary.verifiedSuccess).toBe(25);
      expect(summary.byArm.control).toMatchObject({
        total: 24,
        assertionPassed: 24,
        completed: 12,
        failed: 4,
        unknown: 8,
      });
      expect(summary.byArm.candidate).toMatchObject({
        total: 24,
        assertionPassed: 24,
        completed: 13,
        failed: 3,
        unknown: 8,
      });
      expect(summary.byCategory['cat3']).toMatchObject({
        total: 8,
        assertionPassed: 8,
        completed: 1,
        failed: 7,
        unknown: 0,
      });
      expect(summary.byCategory['cat5']?.unknown).toBe(8);
      expect(summary.byCategory['cat6']?.unknown).toBe(8);
    }

    expect(combined.total).toBe(96);
    expect(combined.completed).toBe(50);
    expect(combined.failed).toBe(14);
    expect(combined.unknown).toBe(32);
  });

  it('read-only verifies local historical phase3/phase4 JSON snapshots when present on disk without mutating them', () => {
    const tmpDir = path.join(os.homedir(), 'code', 'tmp');
    const pairs = [
      {
        filePath: path.join(tmpDir, HISTORICAL_BASELINE_EXPECTATIONS.phase3.fileName),
        expected: HISTORICAL_BASELINE_EXPECTATIONS.phase3,
      },
      {
        filePath: path.join(tmpDir, HISTORICAL_BASELINE_EXPECTATIONS.phase4.fileName),
        expected: HISTORICAL_BASELINE_EXPECTATIONS.phase4,
      },
    ] as const;

    let verifiedLocalCount = 0;
    for (const { filePath, expected } of pairs) {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      const sha12 = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
      expect(sha12).toBe(expected.sha256Prefix12);

      const parsed = JSON.parse(raw) as {
        readonly orcCommit?: string;
        readonly runs?: readonly HistoricalRunRecord[];
      };
      expect(parsed.orcCommit).toBe(expected.orcCommit);
      expect(Array.isArray(parsed.runs)).toBe(true);

      const summary = summarizeHistoricalSampleDataset(parsed.runs ?? []);
      expect(summary.total).toBe(expected.total);
      expect(summary.assertionPassed).toBe(expected.assertionPassed);
      expect(summary.completed).toBe(expected.completed);
      expect(summary.failed).toBe(expected.failed);
      expect(summary.unknown).toBe(expected.unknown);

      expect(summary.byArm.control).toMatchObject({
        total: expected.control.total,
        assertionPassed: expected.control.assertionPassed,
        completed: expected.control.completed,
        failed: expected.control.failed,
        unknown: expected.control.unknown,
        frozenCostUsd: expected.control.frozenCostUsd,
        uncachedInputTokens: expected.control.uncachedInputTokens,
        medianWallClockMs: expected.control.medianWallClockMs,
      });
      expect(summary.byArm.candidate).toMatchObject({
        total: expected.candidate.total,
        assertionPassed: expected.candidate.assertionPassed,
        completed: expected.candidate.completed,
        failed: expected.candidate.failed,
        unknown: expected.candidate.unknown,
        frozenCostUsd: expected.candidate.frozenCostUsd,
        uncachedInputTokens: expected.candidate.uncachedInputTokens,
        medianWallClockMs: expected.candidate.medianWallClockMs,
      });
      verifiedLocalCount += 1;
    }

    // If neither local file exists (e.g. clean CI host), the offline fixture test above still enforces G0.
    expect(verifiedLocalCount === 0 || verifiedLocalCount === 2).toBe(true);
  });
});

describe('S-199 Phase 5 B0 (G0): desensitized S-188 62-batch timeline baseline', () => {
  it('matches all S-188 baseline counts (62 batches, 70 tasks, 164 waits, 104 timeouts, 96 consecutive rewaits, 2 approvals, 133996 bytes)', () => {
    const summary = summarizeSanitizedBatches(S188_SANITIZED_BATCHES);
    expect(summary.batchCount).toBe(G0_S188_BASELINE_METRICS.batchCount);
    expect(summary.taskCount).toBe(G0_S188_BASELINE_METRICS.taskCount);
    expect(summary.roleCounts).toEqual(G0_S188_BASELINE_METRICS.roleCounts);
    expect(summary.waitCount).toBe(G0_S188_BASELINE_METRICS.waitCount);
    expect(summary.timeoutCount).toBe(G0_S188_BASELINE_METRICS.timeoutCount);
    expect(summary.consecutiveRewaitCount).toBe(G0_S188_BASELINE_METRICS.consecutiveRewaitCount);
    expect(summary.pendingApprovalTimeoutCount).toBe(
      G0_S188_BASELINE_METRICS.pendingApprovalTimeoutCount,
    );
    expect(summary.timeoutPayloadUtf8Bytes).toBe(G0_S188_BASELINE_METRICS.timeoutPayloadUtf8Bytes);
    expect(summary.nonTimeoutBatchCount).toBeGreaterThan(0);

    // G4 acceptance thresholds strictly improve upon G0 baseline
    expect(G0_S188_BASELINE_METRICS.g4MaxConsecutiveRewaits).toBeLessThan(
      summary.consecutiveRewaitCount,
    );
    expect(G0_S188_BASELINE_METRICS.g4MaxEquivalentTimeoutBytes).toBeLessThan(
      summary.timeoutPayloadUtf8Bytes,
    );
  });

  it('enforces DAG ordering, monotonic timestamps, and timeout-byte accounting invariants across all 62 batches', () => {
    const seenTaskIds = new Set<number>();
    let prevDispatchMs = -1;

    for (let i = 0; i < S188_SANITIZED_BATCHES.length; i += 1) {
      const [batchIdx, dispatchedAtMs, tasks, waits] = S188_SANITIZED_BATCHES[i]!;
      expect(batchIdx).toBe(i + 1);
      expect(dispatchedAtMs).toBeGreaterThanOrEqual(prevDispatchMs);
      prevDispatchMs = dispatchedAtMs;
      expect(tasks.length).toBeGreaterThan(0);
      expect(waits.length).toBeGreaterThan(0);

      for (const [taskIdx, , deps, startedAtMs, finishedAtMs] of tasks) {
        expect(seenTaskIds.has(taskIdx)).toBe(false);
        expect(startedAtMs).toBeGreaterThanOrEqual(dispatchedAtMs);
        expect(finishedAtMs).toBeGreaterThanOrEqual(startedAtMs);
        for (const dep of deps) {
          expect(seenTaskIds.has(dep)).toBe(true);
          expect(dep).toBeLessThan(taskIdx);
        }
        seenTaskIds.add(taskIdx);
      }

      for (const [waitStartMs, durationMs, timedOut, consecutiveRewait, hasApproval, bytes] of waits) {
        expect(waitStartMs).toBeGreaterThanOrEqual(dispatchedAtMs);
        expect(durationMs).toBeGreaterThan(0);
        if (timedOut === 0) {
          expect(consecutiveRewait).toBe(0);
          expect(hasApproval).toBe(0);
          expect(bytes).toBe(0);
        } else {
          expect(bytes).toBeGreaterThan(0);
        }
      }
    }

    expect(seenTaskIds.size).toBe(70);
  });
});

describe('S-199 Phase 5 B0/Q1 (G0 -> G1): 3 false-completion modes intercepted & verify-step baseline', () => {
  for (const scenario of FALSE_COMPLETION_BASELINE_FIXTURES) {
    it(`intercepts false-completion fixture [${scenario.id}] (baseline was '${scenario.legacyObservedTaskStatus}', Q1 enforces '${scenario.targetG1TaskStatus}')`, async () => {
      const dir = await makeTempDir(`orc-s199-b0-${scenario.id}-`);
      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (scenario.id === 'git_push_non_fast_forward' && req.onEvent) {
          const ts = new Date().toISOString();
          await req.onEvent({
            type: 'tool.started',
            runId: 'b0_push',
            sequence: 1,
            timestamp: ts,
            toolCallId: 'push_1',
            toolName: 'run_command',
            title: 'git push origin synthetic-head:refs/heads/main',
            input: { CommandLine: 'git push origin synthetic-head:refs/heads/main' },
          });
          await req.onEvent({
            type: 'tool.completed',
            runId: 'b0_push',
            sequence: 2,
            timestamp: ts,
            toolCallId: 'push_1',
            toolName: 'run_command',
            isError: true,
            content: JSON.stringify({ exit_code: 1, output: scenario.workerReply }),
          });
        }
        return {
          text: scenario.workerReply,
          stopReason: 'completed',
        };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
      openApps.push(app);
      seedProvidersAndRoles(app);

      // Non-git temp dir + `fix` preset gives a required `verify` workflow step with zero external side effects.
      const ws = app.workSessions.createWorkSession({
        title: `B0 Baseline ${scenario.id}`,
        goal: scenario.objective,
        cwd: dir,
        preset: 'fix',
        useWorktree: false,
      });

      const createdTask = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: scenario.taskKey,
        title: scenario.title,
        objective: scenario.objective,
        roleId: scenario.roleId,
      });
      expect(createdTask.status).toBe('pending');

      const tools = getWorkSessionPluginTools(app, ws);
      const dispatchTool = tools.get('task_dispatch')!;
      const waitTool = tools.get('task_wait')!;
      const toolCtx = {
        runId: `b0_call_${scenario.id}`,
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // 1) Dispatch next wave & wait via real plugin tools
      const dispatchRes = await dispatchTool.execute({ mode: 'next_wave' }, toolCtx);
      expect(dispatchRes.isError).toBe(false);
      const dispatched = JSON.parse(dispatchRes.content) as TaskDispatchResult;
      expect(dispatched.dispatchedKeys).toEqual([scenario.taskKey]);

      const waitRes = await waitTool.execute(
        { runId: dispatched.runId, maxWaitMs: 10_000 },
        toolCtx,
      );
      expect(waitRes.isError).toBe(false);
      const waited = JSON.parse(waitRes.content) as TaskWaitResult;
      expect(waited.status).toBe('completed');

      // 2) Q1 fix verified against B0 fixture: no longer falsely marked `done`
      const persistedTask = app.store.getSessionTaskByKey('work_session', ws.id, scenario.taskKey)!;
      expect(persistedTask.status).toBe(scenario.targetG1TaskStatus);
      expect(persistedTask.status).not.toBe(scenario.legacyObservedTaskStatus);
      expect(waited.completedKeys).not.toContain(scenario.taskKey);
      if (scenario.targetG1TaskStatus === 'failed') {
        expect(waited.failedKeys).toContain(scenario.taskKey);
      } else {
        expect(waited.blockedKeys ?? []).toContain(scenario.taskKey);
      }
      expect(app.sessionTasks.getCapturedTaskHandoff(persistedTask.id)).toBeUndefined();
    });
  }

  it('intercepts premature-progress fallthrough on reviewer role after 1 read-only continuation (Q1 enforces blocked)', async () => {
    const dir = await makeTempDir('orc-s199-b0-reviewer-progress-');
    let workerCalls = 0;
    const bridge = new FakeBridge(async (_req: ExecuteAgentRequest) => {
      workerCalls += 1;
      return {
        text: '接下来我将检查 diff 并逐项核对测试结果...',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B0 Reviewer Premature Progress Baseline',
      goal: 'Verify reviewer premature progress interception',
      cwd: dir,
      useWorktree: false,
    });
    const task = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B0-REV-PROGRESS',
      title: 'Independent review',
      objective: 'Review candidate changes and return PASS or FAIL with findings.',
      roleId: 'reviewer',
    });

    const runResult = await app.sessionTasks.runTask(ws.id, task.id);
    // Q1 runs at most 1 read-only continuation (2 calls total) and marks status='blocked' (never 'done')
    expect(workerCalls).toBe(2);
    expect(runResult.prematureProgressWarning).toBeTruthy();
    expect(runResult.task.status).toBe('blocked');
  });

  it('blocks WorkSessionService.advanceWorkflowStep verify-step bypass when active tasks are waiting_approval or failed (Q2 gate enforced)', async () => {
    const dir = await makeTempDir('orc-s199-b0-verify-bypass-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B0 Verify Step Bypass Regression',
      goal: 'Verify Q2 gate blocks advanceWorkflowStep verify-step bypass',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    const waitingTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B0-WAITING-APPROVAL',
      title: 'Remote verify awaiting approval',
      objective: 'Execute remote verification action',
      roleId: 'helper',
    });
    app.store.updateSessionTask(waitingTask.id, { status: 'waiting_approval' });

    const failedTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B0-FAILED-IMPL',
      title: 'Failed implementation task',
      objective: 'Apply synthetic patch',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(failedTask.id, {
      status: 'failed',
      error: 'Synthetic baseline failure',
    });

    // Q2 unified gate blocks verify-step advancement and leaves verify step unchanged
    expect(() =>
      app.workSessions.advanceWorkflowStep(ws.id, {
        stepId: 'verify',
        status: 'done',
        summary: 'Bypassed verify while tasks are waiting_approval and failed',
        actor: 'agent',
      }),
    ).toThrow(/B0-WAITING-APPROVAL.*B0-FAILED-IMPL|Verification gate blocked/);
    const verifyStep = app.workSessions.getWorkSession(ws.id).workflowSteps?.find((s) => s.id === 'verify');
    expect(verifyStep?.status).not.toBe('done');
  });
});

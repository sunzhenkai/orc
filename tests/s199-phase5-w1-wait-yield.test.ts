import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type {
  CompactTaskWaitResult,
  TaskDispatchResult,
  TaskWaitResult,
  YieldWaitAcceptedResult,
} from '../src/app/task-dispatch-manager.js';
import type { WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';
import {
  G0_S188_BASELINE_METRICS,
  S188_SANITIZED_BATCHES,
  summarizeSanitizedBatches,
} from './helpers/s199-phase5-baseline-fixtures.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s199-w1',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  for (const roleId of ['fixer', 'helper', 'reviewer', 'explorer'] as const) {
    app.roles.setRoleBinding(roleId, {
      harnessKind: 'native',
      providerId: 'primary',
      model: 'model-v1',
    });
  }
}

function buildPluginCtx(
  app: OrcApp,
  ws: WorkSession,
  mode: 'work_session' | 'main' = 'work_session',
): AgentPluginContext {
  const domain = app.domains.getActive();
  return {
    mode,
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
    getActiveWorkSessionId: () => ws.id,
  };
}

function getSessionTaskTools(
  app: OrcApp,
  ws: WorkSession,
  mode: 'work_session' | 'main' = 'work_session',
): Map<string, RegisteredPluginTool> {
  const ctx = buildPluginCtx(app, ws, mode);
  return new Map(
    createSessionTasksPlugin(app.sessionTasks, app.workSessions, app.roles)
      .createTools(ctx)
      .map((t) => [t.name, t]),
  );
}

/**
 * Counts consecutive same-runId `task_wait` calls following a timeout (G4 metric),
 * expanding `call_mcp_tool` envelopes to match the S-188 96-rewait baseline definition.
 */
function countAdjacentRepeatWaits(
  toolCallSequence: readonly {
    readonly name: string;
    readonly args: Record<string, unknown>;
    readonly timedOut?: boolean;
  }[],
): number {
  const normalized = toolCallSequence.map((call) => {
    if (call.name === 'call_mcp_tool') {
      const innerName = String(call.args['ToolName'] ?? call.args['toolName'] ?? '');
      const innerArgs =
        (call.args['Arguments'] as Record<string, unknown> | undefined) ??
        (call.args['arguments'] as Record<string, unknown> | undefined) ??
        {};
      return { name: innerName, args: innerArgs, timedOut: call.timedOut };
    }
    return call;
  });

  let repeats = 0;
  for (let i = 0; i < normalized.length - 1; i += 1) {
    const cur = normalized[i]!;
    const next = normalized[i + 1]!;
    if (
      cur.name === 'task_wait' &&
      cur.timedOut === true &&
      next.name === 'task_wait' &&
      typeof cur.args['runId'] === 'string' &&
      cur.args['runId'] === next.args['runId']
    ) {
      repeats += 1;
    }
  }
  return repeats;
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

describe('S-199 Phase 5 W1 (G4): Compact timeout payloads & 62-batch replay metrics', () => {
  it('compresses all 104 equivalent timeout payloads to <= 40,198 UTF-8 bytes while preserving both pending approvals, errors, proposals, first-terminal refs, and explicit full query', async () => {
    const dir = await makeTempDir('orc-s199-w1-compact-104-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: '## Summary\nDone.' })),
      efficiencyFlags: { waitCompactResult: true, waitYield: false },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G4 104-timeout payload measurement',
      goal: 'Measure compact vs full UTF-8 bytes on all 104 S-188 timeout snapshots',
      cwd: dir,
      permissionMode: 'auto',
    });

    // Seed synthetic tasks mirroring S-188 remaining-task density so full vs compact comparison is realistic
    for (let i = 1; i <= 12; i += 1) {
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: `T${i}`,
        title: `Synthetic task ${i} implementation and verification`,
        objective: `Execute synthetic step ${i} across workspace modules and verify outputs`,
        roleId: i % 5 === 0 ? 'reviewer' : i % 2 === 0 ? 'fixer' : 'helper',
      });
    }

    let timeoutCount = 0;
    let compactTotalUtf8Bytes = 0;
    let fullTotalUtf8Bytes = 0;
    let visiblePendingApprovals = 0;

    for (const [batchIdx, , tasks, waits] of S188_SANITIZED_BATCHES) {
      const runId = `run_b${String(batchIdx).padStart(2, '0')}`;
      const runningKeys = tasks.map(([tIdx]) => `T${((tIdx - 1) % 12) + 1}`);
      for (const [, , timedOut, , hasPendingApproval] of waits) {
        if (timedOut !== 1) continue;
        timeoutCount += 1;

        const approvalKey = runningKeys[0]!;
        const remainingTasks = Array.from({ length: 8 }, (_, idx) => {
          const k = `T${idx + 1}`;
          const isApproval = hasPendingApproval === 1 && k === approvalKey;
          return {
            key: k,
            title: `Synthetic task ${idx + 1} implementation and verification`,
            status: isApproval
              ? ('waiting_approval' as const)
              : runningKeys.includes(k)
                ? ('in_progress' as const)
                : ('pending' as const),
            attempts: runningKeys.includes(k) ? 1 : 0,
            dependsOn: idx > 0 ? [`T${idx}`] : [],
            ...(isApproval
              ? {
                  pendingApproval: {
                    requestId: `req_approval_b${batchIdx}`,
                    toolName: 'run_shell',
                    toolKind: 'execute',
                    title: 'Run shell verification command',
                    commandSummary: `pnpm vitest run tests/batch_${batchIdx}.test.ts`,
                    requestedAt: '2026-12-30T10:00:00.000Z',
                  },
                }
              : {}),
          };
        });

        const rawWaitResult: TaskWaitResult = {
          runId,
          sessionCode: ws.code,
          status: 'running',
          timedOut: true,
          completedKeys: [],
          runningKeys,
          failedKeys: [],
          remainingTasks,
          nextRunnableKeys: [],
          hint: 'Background tasks are still running. Call task_wait again (or inspect remainingTasks) instead of re-dispatching the same tasks.',
        };

        const fullJson = JSON.stringify(rawWaitResult, null, 2);
        const compactObj = app.sessionTasks.formatCompactWaitResult(ws.id, rawWaitResult, {
          markDeltaReported: false,
        });
        const compactJson = JSON.stringify(compactObj);

        fullTotalUtf8Bytes += Buffer.byteLength(fullJson, 'utf8');
        compactTotalUtf8Bytes += Buffer.byteLength(compactJson, 'utf8');

        expect(compactObj.runId).toBe(runId);
        expect(compactObj.timedOut).toBe(true);
        expect(compactObj.runningKeys).toEqual(runningKeys);
        expect(compactObj.nextAction).toBe(
          hasPendingApproval === 1 ? 'await_user_approval' : 'wait_or_yield',
        );

        if (hasPendingApproval === 1) {
          expect(compactObj.waitingApprovalTasks?.length).toBe(1);
          const appr = compactObj.waitingApprovalTasks![0]!;
          expect(appr.key).toBe(approvalKey);
          expect(appr.pendingApproval?.requestId).toBe(`req_approval_b${batchIdx}`);
          expect(appr.pendingApproval?.commandSummary).toContain(`batch_${batchIdx}`);
          visiblePendingApprovals += 1;
        }
      }
    }

    expect(timeoutCount).toBe(G0_S188_BASELINE_METRICS.timeoutCount); // 104
    expect(visiblePendingApprovals).toBe(G0_S188_BASELINE_METRICS.pendingApprovalTimeoutCount); // 2
    expect(compactTotalUtf8Bytes).toBeLessThanOrEqual(
      G0_S188_BASELINE_METRICS.g4MaxEquivalentTimeoutBytes,
    ); // <= 40,198 bytes
    expect(compactTotalUtf8Bytes).toBeLessThan(fullTotalUtf8Bytes * 0.25);

    // Verify first terminal result preserves errors, reviewer FAIL findings, pending proposals, and retrievable refs
    const tFail = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    app.store.updateSessionTask(tFail.id, {
      status: 'failed',
      attempts: 1,
      error: 'Synthetic failure with diagnostic trace',
    });
    const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Remediation proposal from reviewer',
      objective: 'Fix finding',
      proposedByTaskRef: 'T1',
    });
    expect(prop.taskKind).toBe('proposal');

    const terminalRes: TaskWaitResult = {
      runId: 'run_terminal_1',
      sessionCode: ws.code,
      status: 'completed',
      timedOut: false,
      completedKeys: ['T2'],
      runningKeys: [],
      failedKeys: ['T1'],
      remainingTasks: [],
      nextRunnableKeys: [],
    };
    const terminalCompact = app.sessionTasks.formatCompactWaitResult(ws.id, terminalRes, {
      markDeltaReported: false,
    });
    expect(terminalCompact.failedKeys).toEqual(['T1']);
    expect(terminalCompact.completed.find((c) => c.key === 'T1')?.outputRef).toContain(
      'task_get_output',
    );
    expect(terminalCompact.completed.find((c) => c.key === 'T2')?.outputRef).toContain(
      'task_get_output',
    );
    expect(terminalCompact.pendingProposals?.some((p) => p.title.includes('Remediation'))).toBe(
      true,
    );

    // Explicit detail="full" query and legacy flag-OFF caller both still retrieve full TaskWaitResult payload
    const wsTools = getSessionTaskTools(app, ws, 'work_session');
    const fullQuery = await wsTools.get('task_wait')!.execute(
      { detail: 'full' },
      { runId: 'w-full', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(fullQuery.isError).toBe(false);
    expect(fullQuery.content).toContain('"remainingTasks"');

    const legacyApp = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: '## Summary\nDone.' })),
      efficiencyFlags: { waitCompactResult: false, waitYield: false },
    });
    openApps.push(legacyApp);
    seedProvidersAndRoles(legacyApp);
    const legacyWs = legacyApp.workSessions.createWorkSession({
      title: 'Legacy wait contract',
      goal: 'Verify flag-OFF default returns full payload',
      cwd: dir,
      permissionMode: 'auto',
    });
    const legacyTools = getSessionTaskTools(legacyApp, legacyWs, 'work_session');
    const legacyQuery = await legacyTools.get('task_wait')!.execute(
      {},
      { runId: 'w-legacy', sessionId: legacyWs.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(legacyQuery.isError).toBe(false);
    expect(legacyQuery.content).toContain('"remainingTasks"');
  });

  it('reduces fixed 62-batch adjacent repeat waits from 96 to <= 19 via real OrcApp + TaskDispatchManager + task_wait auto-yield (non-timeout, partial-completion, 2 waiting_approval batches, zero short-batch yields, and detail drilldown bytes)', async () => {
    const dir = await makeTempDir('orc-s199-w1-62batch-real-');

    const controlCalls: Array<{
      readonly name: string;
      readonly args: Record<string, unknown>;
      readonly timedOut?: boolean;
    }> = [];
    for (const [batchIdx, , , waits] of S188_SANITIZED_BATCHES) {
      const runId = `run_ctrl_b${batchIdx}`;
      for (const [, , timedOut, consecutiveRewait] of waits) {
        controlCalls.push({
          name: 'call_mcp_tool',
          args: { ToolName: 'task_wait', Arguments: { runId } },
          timedOut: timedOut === 1,
        });
        if (timedOut === 1 && consecutiveRewait === 0) {
          controlCalls.push({ name: 'task_list', args: { view: 'summary' } });
        }
      }
      controlCalls.push({ name: 'task_dispatch', args: { mode: 'next_wave' } });
    }
    const controlRepeatWaits = countAdjacentRepeatWaits(controlCalls);
    expect(controlRepeatWaits).toBe(G0_S188_BASELINE_METRICS.consecutiveRewaitCount); // 96

    // Build deterministic per-task gates for all 70 tasks across all 62 S-188 batches
    const taskStarted = new Map<string, Deferred<void>>();
    const taskRelease = new Map<string, Deferred<void>>();
    const taskFinished = new Map<string, Deferred<void>>();
    const approvalRequestedByTask = new Map<string, Deferred<void>>();
    const approvalDecisionByTask = new Map<string, Deferred<'allow_once' | 'deny'>>();
    const approvalTaskKeys = new Set<string>();
    const taskRoleByKey = new Map<string, string>();
    const taskBatchByKey = new Map<string, number>();

    for (const [batchIdx, , tasks, waits] of S188_SANITIZED_BATCHES) {
      const batchHasApproval = waits.some(([, , , , hasAppr]) => hasAppr === 1);
      for (let i = 0; i < tasks.length; i += 1) {
        const [tIdx, roleId] = tasks[i]!;
        const key = `T${tIdx}`;
        taskStarted.set(key, createDeferred());
        taskRelease.set(key, createDeferred());
        taskFinished.set(key, createDeferred());
        taskRoleByKey.set(key, roleId);
        taskBatchByKey.set(key, batchIdx);
        if (batchHasApproval && i === 0) {
          approvalTaskKeys.add(key);
          approvalRequestedByTask.set(key, createDeferred());
          approvalDecisionByTask.set(key, createDeferred());
        }
      }
    }

    const bridge = new FakeBridge(async (req) => {
      const m = /REPLAY_TASK_KEY=(T\d+)/u.exec(req.input);
      const key = m?.[1] ?? 'UNKNOWN';
      const batchIdx = taskBatchByKey.get(key) ?? 0;
      const roleId = taskRoleByKey.get(key) ?? 'helper';
      taskStarted.get(key)?.resolve();

      if (approvalTaskKeys.has(key) && req.onAskPermission) {
        await req.onAskPermission(
          {
            requestId: `req-approval-b${batchIdx}`,
            toolName: 'run_shell',
            toolKind: 'execute',
            title: `Run shell verification for batch ${batchIdx}`,
            input: { command: `pnpm vitest run tests/batch_${batchIdx}.test.ts` },
          },
          'execute',
        );
      }

      await taskRelease.get(key)?.promise;

      if (roleId === 'reviewer') {
        // Reviewers produce >240-char summaries so compact wait results carry outputRef and trigger real task_get_output drilldowns
        return {
          text: `## Summary\nIndependent review for ${key} (batch ${batchIdx}) verified all acceptance checks and edge cases cleanly. ${'review_evidence_note '.repeat(14)}\n## Artifacts\n- src/review_b${batchIdx}.ts`,
        };
      }
      return {
        text: `## Summary\nCompleted ${key} in batch ${batchIdx}.\n## Artifacts\n- src/b${batchIdx}_${key.toLowerCase()}.ts`,
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G4 real 62-batch OrcApp replay',
      goal: 'Drive all 62 S-188 batches through real TaskDispatchManager + task_wait',
      cwd: dir,
      permissionMode: 'ask',
    });

    const baseCtx = buildPluginCtx(app, ws, 'work_session');
    const replayCtx: AgentPluginContext = {
      ...baseCtx,
      permissionMode: 'ask',
      onAskPermission: async (req) => {
        const m = /batch_(\d+)/u.exec(JSON.stringify(req.input ?? {}));
        const bIdx = m ? Number(m[1]) : 0;
        const matchedKey = Array.from(approvalTaskKeys).find((k) => taskBatchByKey.get(k) === bIdx);
        if (matchedKey) {
          approvalRequestedByTask.get(matchedKey)?.resolve();
          return await approvalDecisionByTask.get(matchedKey)!.promise;
        }
        return 'allow_once';
      },
      processControl: {
        onTaskFinish: (task) => {
          if (task.key) taskFinished.get(task.key)?.resolve();
        },
        onTaskError: (task) => {
          if (task.key) taskFinished.get(task.key)?.resolve();
        },
      },
    };
    const tools = new Map(
      createSessionTasksPlugin(app.sessionTasks, app.workSessions, app.roles)
        .createTools(replayCtx)
        .map((t) => [t.name, t]),
    );
    const execMeta = {
      runId: 'w1-62batch',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    const candidateCalls: Array<{
      readonly name: string;
      readonly args: Record<string, unknown>;
      readonly timedOut?: boolean;
    }> = [];
    let candidateYieldedBatches = 0;
    let shortBatchYields = 0;
    let nonTimeoutBatchCount = 0;
    let observedPartialCompletionNoYields = 0;
    let observedWaitingApprovalBatches = 0;
    let pureNoChangeNonYieldTimeouts = 0;
    let timeoutPayloadUtf8Bytes = 0;
    let detailReadUtf8Bytes = 0;
    let detailReadCount = 0;
    const inspectedDetailKeys = new Set<string>();

    const inspectDetailIfReferenced = async (snap: CompactTaskWaitResult): Promise<void> => {
      for (const item of snap.completed) {
        if (!item.outputRef || inspectedDetailKeys.has(item.key)) continue;
        inspectedDetailKeys.add(item.key);
        const outRes = await tools.get('task_get_output')!.execute(
          { taskRef: item.key, maxChars: 2000 },
          execMeta,
        );
        expect(outRes.isError).toBe(false);
        detailReadCount += 1;
        detailReadUtf8Bytes += Buffer.byteLength(outRes.content, 'utf8');
      }
    };

    for (const [batchIdx, , tasks, waits] of S188_SANITIZED_BATCHES) {
      const batchKeys: string[] = [];
      for (const [tIdx, roleId, depIndices] of tasks) {
        const key = `T${tIdx}`;
        batchKeys.push(key);
        app.sessionTasks.upsertTask('work_session', ws.id, {
          key,
          title: `Batch ${batchIdx} task ${key}`,
          objective: `REPLAY_TASK_KEY=${key} batch=${batchIdx} target=src/b${batchIdx}_${key.toLowerCase()}.ts`,
          roleId,
          dependsOn: depIndices.map((d) => `T${d}`),
        });
      }

      app.sessionTasks.setActiveRunnerTurn(ws.id, batchIdx);
      const dispRaw = await tools.get('task_dispatch')!.execute(
        { mode: 'next_wave', concurrency: Math.max(2, batchKeys.length) },
        execMeta,
      );
      expect(dispRaw.isError).toBe(false);
      const disp = JSON.parse(dispRaw.content) as TaskDispatchResult;
      const runId = disp.runId;

      await Promise.all(batchKeys.map((k) => taskStarted.get(k)!.promise));

      const batchHasAnyTimeout = waits.some(([, , t]) => t === 1);
      if (!batchHasAnyTimeout) nonTimeoutBatchCount += 1;

      const releasedKeys = new Set<string>();
      const releaseTaskAndWait = async (key: string): Promise<void> => {
        if (releasedKeys.has(key)) return;
        releasedKeys.add(key);
        if (approvalTaskKeys.has(key)) {
          approvalDecisionByTask.get(key)?.resolve('allow_once');
        }
        taskRelease.get(key)!.resolve();
        await taskFinished.get(key)!.promise;
      };

      let yielded = false;
      for (const [waitStartMs, waitDurMs, timedOut, , hasPendingApproval] of waits) {
        const waitEndMs = waitStartMs + waitDurMs;
        if (timedOut === 0) {
          // Non-timeout wait (short batch or terminal wait): release all remaining tasks so real task_wait settles cleanly
          for (const key of batchKeys) {
            if (!releasedKeys.has(key)) {
              releasedKeys.add(key);
              if (approvalTaskKeys.has(key)) {
                approvalDecisionByTask.get(key)?.resolve('allow_once');
              }
              taskRelease.get(key)!.resolve();
            }
          }
          const waitRaw = await tools.get('task_wait')!.execute(
            { runId, maxWaitMs: 2000 },
            execMeta,
          );
          expect(waitRaw.isError).toBe(false);
          const waitObj = JSON.parse(waitRaw.content) as CompactTaskWaitResult;
          candidateCalls.push({
            name: 'call_mcp_tool',
            args: { ToolName: 'task_wait', Arguments: { runId } },
            timedOut: waitObj.timedOut,
          });
          expect(waitObj.timedOut).toBe(false);
          expect(waitObj.yieldAccepted).toBeUndefined();
          expect(waitObj.status).toBe('completed');
          await inspectDetailIfReferenced(waitObj);
          break;
        }

        // Timed-out wait: first settle any tasks that finish within this wait window (partial-completion batches)
        for (const [tIdx, , , , finMs] of tasks) {
          const key = `T${tIdx}`;
          if (finMs <= waitEndMs) {
            await releaseTaskAndWait(key);
          }
        }
        if (hasPendingApproval === 1) {
          const apprKey = batchKeys.find((k) => approvalTaskKeys.has(k));
          expect(apprKey).toBeDefined();
          await approvalRequestedByTask.get(apprKey!)!.promise;
        }

        const waitRaw = await tools.get('task_wait')!.execute(
          { runId, maxWaitMs: 50 },
          execMeta,
        );
        expect(waitRaw.isError).toBe(false);
        const waitObj = JSON.parse(waitRaw.content) as CompactTaskWaitResult;
        timeoutPayloadUtf8Bytes += Buffer.byteLength(waitRaw.content, 'utf8');
        candidateCalls.push({
          name: 'call_mcp_tool',
          args: { ToolName: 'task_wait', Arguments: { runId } },
          timedOut: waitObj.timedOut,
        });

        // Decision is strictly driven by REAL task_wait response (`yieldAccepted`)
        if (waitObj.yieldAccepted === true) {
          yielded = true;
          candidateYieldedBatches += 1;
          if (!batchHasAnyTimeout) shortBatchYields += 1;

          // Simulate WorkSessionRunner waking once batch settles and delivering authoritative snapshot
          const pendingYield = app.sessionTasks.getPendingYieldWait(ws.id, batchIdx);
          expect(pendingYield?.runId).toBe(runId);
          for (const key of batchKeys) {
            if (!releasedKeys.has(key)) {
              releasedKeys.add(key);
              taskRelease.get(key)!.resolve();
            }
          }
          await pendingYield!.settledPromise;
          const consumed = app.sessionTasks.consumeYieldWait(ws.id, batchIdx, runId);
          expect(consumed).toBeDefined();
          const resumeSnap = await app.sessionTasks.getAuthoritativeYieldResumeSnapshot(ws.id, runId);
          await inspectDetailIfReferenced(resumeSnap);
          break;
        }

        // Did NOT yield: classify exact real reason returned by task_wait
        if ((waitObj.waitingApprovalTasks?.length ?? 0) > 0) {
          observedWaitingApprovalBatches += 1;
          expect(waitObj.nextAction).toBe('await_user_approval');
          const apprKey = waitObj.waitingApprovalTasks![0]!.key;
          approvalDecisionByTask.get(apprKey)?.resolve('allow_once');
        } else if (waitObj.completed.length > 0) {
          observedPartialCompletionNoYields += 1;
          await inspectDetailIfReferenced(waitObj);
        } else {
          pureNoChangeNonYieldTimeouts += 1;
        }
      }

      // Ensure all tasks in batch settle cleanly before advancing to next batch (e.g. Batch 25 ended right after approval timeout)
      for (const key of batchKeys) {
        if (!releasedKeys.has(key)) {
          releasedKeys.add(key);
          if (approvalTaskKeys.has(key)) {
            approvalDecisionByTask.get(key)?.resolve('allow_once');
          }
          taskRelease.get(key)!.resolve();
        }
      }
      await app.sessionTasks.waitForDispatch(ws.id, { runId, maxWaitMs: 2000 });
      if (!yielded) {
        const finalSnap = await app.sessionTasks.getCompactDispatchSnapshot(ws.id, runId);
        if (finalSnap) await inspectDetailIfReferenced(finalSnap);
      }
      app.sessionTasks.clearActiveRunnerTurn(ws.id, batchIdx);
      candidateCalls.push({ name: 'task_dispatch', args: { mode: 'next_wave' } });
    }

    const candidateRepeatWaits = countAdjacentRepeatWaits(candidateCalls);

    const baselineSummary = summarizeSanitizedBatches(S188_SANITIZED_BATCHES);
    expect(nonTimeoutBatchCount).toBe(baselineSummary.nonTimeoutBatchCount); // 20
    expect(observedWaitingApprovalBatches).toBe(G0_S188_BASELINE_METRICS.pendingApprovalTimeoutCount); // 2
    expect(observedPartialCompletionNoYields).toBeGreaterThanOrEqual(3); // Batches 2, 42, 59
    expect(candidateRepeatWaits).toBeLessThanOrEqual(
      G0_S188_BASELINE_METRICS.g4MaxConsecutiveRewaits,
    ); // <= 19
    expect(pureNoChangeNonYieldTimeouts).toBe(0);
    expect(shortBatchYields).toBe(0);
    expect(candidateYieldedBatches).toBeGreaterThanOrEqual(35);
    expect(detailReadCount).toBe(G0_S188_BASELINE_METRICS.roleCounts.reviewer); // 5 reviewer drilldowns
    expect(detailReadUtf8Bytes).toBeGreaterThan(0);
    expect(timeoutPayloadUtf8Bytes + detailReadUtf8Bytes).toBeLessThanOrEqual(
      G0_S188_BASELINE_METRICS.g4MaxEquivalentTimeoutBytes,
    ); // <= 40,198 UTF-8 bytes including ALL detail drilldown bytes!
  }, 30_000);
});

describe('S-199 Phase 5 W1 (G4): Auto-yield on first no-change timeout & eligibility guards', () => {
  it('auto-yields on first no-change timeout in WorkSessionRunner, resumes exactly once, and respects explicit yieldToRunner=false / waitFor=any / multi-batch / cross-session / no-runner guards', async () => {
    const dir = await makeTempDir('orc-s199-w1-auto-yield-');
    const workerGate = createDeferred();
    const workerStarted = createDeferred();
    let orchTurns = 0;
    let observedAutoYieldPayload: CompactTaskWaitResult | undefined;
    let resumeTurnPrompt = '';
    let appRef: OrcApp | undefined;

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('LONG_AUTO_YIELD_WORKER')) {
        workerStarted.resolve();
        await workerGate.promise;
        return { text: '## Summary\nLong worker completed cleanly.\n## Artifacts\n- src/w1.ts' };
      }

      orchTurns += 1;
      const ws = appRef!.workSessions.listWorkSessions()[0]!;
      const tools = getSessionTaskTools(appRef!, ws, 'work_session');

      if (orchTurns === 1) {
        // Dispatch long worker and call ORDINARY task_wait({ runId, maxWaitMs: 60 }) WITHOUT yieldToRunner!
        const disp = JSON.parse(
          (
            await tools.get('task_dispatch')!.execute(
              { mode: 'next_wave' },
              { runId: 'd1', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as TaskDispatchResult;
        await workerStarted.promise;

        // 1) Guard: explicit yieldToRunner: false MUST NOT auto-yield
        const disabledRes = JSON.parse(
          (
            await tools.get('task_wait')!.execute(
              { runId: disp.runId, maxWaitMs: 55, yieldToRunner: false },
              { runId: 'w-disabled', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as CompactTaskWaitResult;
        expect(disabledRes.timedOut).toBe(true);
        expect(disabledRes.yieldAccepted).toBeUndefined();

        // 2) Guard: waitFor: 'any' MUST NOT auto-yield
        const anyRes = JSON.parse(
          (
            await tools.get('task_wait')!.execute(
              { runId: disp.runId, maxWaitMs: 55, waitFor: 'any' },
              { runId: 'w-any', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as CompactTaskWaitResult;
        expect(anyRes.timedOut).toBe(true);
        expect(anyRes.yieldAccepted).toBeUndefined();

        // 3) Guard: omitted runId MUST NOT auto-yield
        const noRunIdRes = JSON.parse(
          (
            await tools.get('task_wait')!.execute(
              { maxWaitMs: 55 },
              { runId: 'w-norun', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as CompactTaskWaitResult;
        expect(noRunIdRes.timedOut).toBe(true);
        expect(noRunIdRes.yieldAccepted).toBeUndefined();

        // 4) Ordinary task_wait({ runId, maxWaitMs: 60 }) on first no-change timeout AUTO-YIELDS!
        const autoRes = JSON.parse(
          (
            await tools.get('task_wait')!.execute(
              { runId: disp.runId, maxWaitMs: 60 },
              { runId: 'w-auto', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as CompactTaskWaitResult;
        observedAutoYieldPayload = autoRes;
        expect(autoRes.yieldAccepted).toBe(true);
        expect(autoRes.autoYieldedOnTimeout).toBe(true);
        expect(autoRes.nextAction).toBe('end_turn_wait_for_runner_resume');

        // Release worker shortly after turn ends
        setTimeout(() => workerGate.resolve(), 30);
        return { text: '' };
      }

      // Turn 2: automatic runner resume after worker settles
      resumeTurnPrompt = req.input;
      return { text: 'Resumed once after auto-yield and verified settled output.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    appRef = app;
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Auto-yield runner integration',
      goal: 'Test auto-yield on first no-change timeout',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'LONG-1',
      title: 'Long worker task',
      objective: 'LONG_AUTO_YIELD_WORKER',
      roleId: 'fixer',
    });

    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'Run LONG-1 and wait',
    });
    await handle.promise;

    expect(observedAutoYieldPayload?.yieldAccepted).toBe(true);
    expect(orchTurns).toBe(2); // Turn 1 (auto-yield) + Turn 2 (exactly one resume)
    expect(resumeTurnPrompt).toContain('[Background dispatch settled:');
    expect(resumeTurnPrompt).toContain('LONG-1');
    expect(app.sessionTasks.getPendingYieldWait(ws.id)).toBeUndefined();

    // Cross-session yieldToRunner is rejected even with valid runId
    const ws2 = app.workSessions.createWorkSession({
      title: 'Other session',
      goal: 'Cross-session guard',
      cwd: dir,
      permissionMode: 'auto',
    });
    const ws2Tools = getSessionTaskTools(app, ws2, 'work_session');
    const crossRes = await ws2Tools.get('task_wait')!.execute(
      { sessionRef: ws.id, runId: observedAutoYieldPayload!.runId, yieldToRunner: true },
      { runId: 'w-cross', sessionId: ws2.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(crossRes.isError).toBe(true);
    expect(crossRes.content).toContain('Cross-session yieldToRunner is not allowed');
  });
});

describe('S-199 Phase 5 W1 (G4): Concurrency, lifecycle, recovery & prompt sync edge cases', () => {
  it('handles pause, cancel, user follow-up, permission denial (no grant leakage), missing snapshot, and process restart with at-most-once recovery', async () => {
    const dir = await makeTempDir('orc-s199-w1-lifecycle-');
    const dbPath = path.join(dir, 'orc-w1.sqlite');

    // -------------------------------------------------------------------------
    // Case A: Pause while yielded -> 0 resumes & 0 leaked completion listeners
    // -------------------------------------------------------------------------
    {
      const workerGate = createDeferred();
      const workerStarted = createDeferred();
      const yieldRegistered = createDeferred();
      let orchTurns = 0;
      let runIdCaptured = '';
      let appRef: OrcApp | undefined;

      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('PAUSE_WORKER')) {
          workerStarted.resolve();
          await workerGate.promise;
          return { text: '## Summary\nLate finish.' };
        }
        orchTurns += 1;
        const ws = appRef!.workSessions.listWorkSessions()[0]!;
        const tools = getSessionTaskTools(appRef!, ws, 'work_session');
        const disp = JSON.parse(
          (
            await tools.get('task_dispatch')!.execute(
              { mode: 'next_wave' },
              { runId: 'dp1', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as TaskDispatchResult;
        runIdCaptured = disp.runId;
        await workerStarted.promise;
        const y = JSON.parse(
          (
            await tools.get('task_wait')!.execute(
              { runId: disp.runId, yieldToRunner: true },
              { runId: 'wp1', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as YieldWaitAcceptedResult;
        expect(y.yieldAccepted).toBe(true);
        yieldRegistered.resolve();
        return { text: '' };
      });

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      appRef = app;
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Pause while yielded',
        goal: 'Ensure 0 resumes on pause',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'P1',
        title: 'P1',
        objective: 'PAUSE_WORKER',
        roleId: 'fixer',
      });

      const handle = app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'Go' });
      await yieldRegistered.promise;
      await new Promise((r) => setTimeout(r, 30));

      app.workSessionRunner.pauseOrCancelSession(ws.id, 'pause', 'User paused while waiting');
      workerGate.resolve();
      await handle.promise;

      expect(orchTurns).toBe(1); // 0 resumes after pause!
      expect(app.sessionTasks.getActiveDispatchCompletionListenerCount(runIdCaptured)).toBe(0);
    }

    // -------------------------------------------------------------------------
    // Case B: Cancel while yielded -> 0 resumes & 0 leaked completion listeners
    // -------------------------------------------------------------------------
    {
      const workerGate = createDeferred();
      const workerStarted = createDeferred();
      const yieldRegistered = createDeferred();
      let orchTurns = 0;
      let runIdCaptured = '';
      let appRef: OrcApp | undefined;

      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('CANCEL_WORKER')) {
          workerStarted.resolve();
          await workerGate.promise;
          return { text: '## Summary\nCancelled.' };
        }
        orchTurns += 1;
        const ws = appRef!.workSessions.listWorkSessions()[0]!;
        const tools = getSessionTaskTools(appRef!, ws, 'work_session');
        const disp = JSON.parse(
          (
            await tools.get('task_dispatch')!.execute(
              { mode: 'next_wave' },
              { runId: 'dc1', sessionId: req.sessionId, signal: req.signal! },
            )
          ).content,
        ) as TaskDispatchResult;
        runIdCaptured = disp.runId;
        await workerStarted.promise;
        await tools.get('task_wait')!.execute(
          { runId: disp.runId, yieldToRunner: true },
          { runId: 'wc1', sessionId: req.sessionId, signal: req.signal! },
        );
        yieldRegistered.resolve();
        return { text: '' };
      });

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      appRef = app;
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Cancel while yielded',
        goal: 'Ensure 0 resumes on cancel',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'C1',
        title: 'C1',
        objective: 'CANCEL_WORKER',
        roleId: 'fixer',
      });

      const handle = app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'Go' });
      await yieldRegistered.promise;
      await new Promise((r) => setTimeout(r, 30));

      app.workSessionRunner.pauseOrCancelSession(ws.id, 'cancel', 'User cancelled');
      workerGate.resolve();
      await handle.promise;

      expect(orchTurns).toBe(1); // 0 resumes after cancel!
      expect(app.sessionTasks.getActiveDispatchCompletionListenerCount(runIdCaptured)).toBe(0);
    }

    // -------------------------------------------------------------------------
    // Case C: User follow-up while yielded + permission denial + old turn grant NOT crossing turns
    // -------------------------------------------------------------------------
    {
      const workerGate = createDeferred();
      const workerStarted = createDeferred();
      const yieldRegistered = createDeferred();
      let orchTurns = 0;
      let turn2Input = '';
      let turn2GrantCount = -1;
      let appRef: OrcApp | undefined;

      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('FOLLOWUP_WORKER')) {
          workerStarted.resolve();
          await workerGate.promise;
          return { text: '## Summary\nSettled after user interruption.' };
        }
        orchTurns += 1;
        const ws = appRef!.workSessions.listWorkSessions()[0]!;
        if (orchTurns === 1) {
          // Seed a temporary dangerous grant on Turn 1 to verify it NEVER leaks into Turn 2
          appRef!.turnDangerGrants.grantForTurn(ws.id, [
            {
              category: 'remote_publish',
              allowedMatchers: ['git_push'],
              maxUses: 1,
              ttlMs: 60_000,
              reason: 'turn1-only',
            },
          ]);
          const tools = getSessionTaskTools(appRef!, ws, 'work_session');
          const disp = JSON.parse(
            (
              await tools.get('task_dispatch')!.execute(
                { mode: 'next_wave' },
                { runId: 'df1', sessionId: req.sessionId, signal: req.signal! },
              )
            ).content,
          ) as TaskDispatchResult;
          await workerStarted.promise;
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, yieldToRunner: true },
            { runId: 'wf1', sessionId: req.sessionId, signal: req.signal! },
          );
          yieldRegistered.resolve();
          return { text: '' };
        }
        turn2Input = req.input;
        turn2GrantCount = appRef!.turnDangerGrants.getActiveGrants(ws.id).length;
        return { text: 'Handled user interruption cleanly.' };
      });

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      appRef = app;
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'User follow-up while yielded',
        goal: 'Ensure immediate wake on follow-up and no grant leak',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'F1',
        title: 'F1',
        objective: 'FOLLOWUP_WORKER',
        roleId: 'fixer',
      });

      const handle = app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'Start' });
      await yieldRegistered.promise;
      await new Promise((r) => setTimeout(r, 30));

      // User interrupts while yielded!
      app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: '顺便把日志级别也检查一下',
      });
      await handle.promise;
      workerGate.resolve();
      await new Promise((r) => setTimeout(r, 40));

      expect(orchTurns).toBe(2); // Woke once on follow-up; late worker settle did NOT trigger a 3rd turn!
      expect(turn2Input).toContain('顺便把日志级别也检查一下');
      expect(turn2Input).toContain('[Background dispatch');
      expect(turn2GrantCount).toBe(0); // Turn 1 grant cleared and NEVER leaked into Turn 2!
    }

    // -------------------------------------------------------------------------
    // Case D: Worker permission denial while yielded -> resume surfaces hasPermissionDenial + no-replay guidance
    // -------------------------------------------------------------------------
    {
      const workerStarted = createDeferred();
      const workerGate = createDeferred();
      let orchTurns = 0;
      let resumePrompt = '';
      let appRef: OrcApp | undefined;

      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('DENY_WORKER')) {
          workerStarted.resolve();
          await workerGate.promise;
          req.onEvent?.({
            type: 'permission.requested',
            request: {
              requestId: 'req-w1-deny-1',
              toolName: 'run_shell',
              toolKind: 'execute',
              title: 'run_shell',
              input: { command: 'git push origin main' },
            },
          });
          req.onEvent?.({
            type: 'permission.resolved',
            requestId: 'req-w1-deny-1',
            decision: {
              outcome: 'deny',
              reason: 'git_push_scope_violation:floating_ref_push_forbidden',
            },
          });
          return { text: 'Blocked by permission policy.' };
        }
        orchTurns += 1;
        const ws = appRef!.workSessions.listWorkSessions()[0]!;
        if (orchTurns === 1) {
          const tools = getSessionTaskTools(appRef!, ws, 'work_session');
          const disp = JSON.parse(
            (
              await tools.get('task_dispatch')!.execute(
                { mode: 'next_wave' },
                { runId: 'dd1', sessionId: req.sessionId, signal: req.signal! },
              )
            ).content,
          ) as TaskDispatchResult;
          await workerStarted.promise;
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, yieldToRunner: true },
            { runId: 'wd1', sessionId: req.sessionId, signal: req.signal! },
          );
          setTimeout(() => workerGate.resolve(), 25);
          return { text: '' };
        }
        resumePrompt = req.input;
        return { text: 'Escalated permission denial to user without replaying.' };
      });

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      appRef = app;
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Permission denial while yielded',
        goal: 'Surface permission denial without replay',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'D1',
        title: 'D1',
        objective: 'DENY_WORKER',
        roleId: 'fixer',
      });

      const handle = app.workSessionRunner.dispatchTurn({ sessionRef: ws.id, input: 'Run D1' });
      await handle.promise;

      expect(orchTurns).toBe(2);
      expect(resumePrompt).toContain('"hasPermissionDenial":true');
      expect(resumePrompt).toContain('Do NOT auto-replay rejected actions');
    }

    // -------------------------------------------------------------------------
    // Case E: Process restart / missing snapshot -> authoritative SQLite fallback (never fake completed, never blind re-dispatch)
    // -------------------------------------------------------------------------
    {
      const app1 = createOrcApp({
        dbPath,
        homeDir: dir,
        bridge: new FakeBridge(async () => ({ text: 'ok' })),
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      seedProvidersAndRoles(app1);

      const ws = app1.workSessions.createWorkSession({
        title: 'Persisted session across restart',
        goal: 'Verify post-restart authoritative snapshot',
        cwd: dir,
        permissionMode: 'auto',
      });
      const tInProg = app1.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'STALE-1',
        title: 'Was in_progress before crash',
        objective: 'Execute mutation',
        roleId: 'fixer',
      });
      app1.store.updateSessionTask(tInProg.id, { status: 'in_progress', attempts: 1 });

      const tAppr = app1.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'APPR-1',
        title: 'Waiting approval before crash',
        objective: 'Needs confirmation',
        roleId: 'helper',
      });
      app1.store.updateSessionTask(tAppr.id, { status: 'waiting_approval', attempts: 1 });

      const tPending = app1.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'NEXT-1',
        title: 'Pending downstream task',
        objective: 'Wait for verification first',
        roleId: 'fixer',
      });
      expect(tPending.status).toBe('pending');
      await app1.close();

      // Simulate process restart with a brand new OrcApp on the same SQLite DB
      const app2 = createOrcApp({
        dbPath,
        homeDir: dir,
        bridge: new FakeBridge(async () => ({ text: 'ok' })),
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      openApps.push(app2);

      const snap = await app2.sessionTasks.getAuthoritativeYieldResumeSnapshot(
        ws.id,
        'run_lost_before_restart',
      );
      expect(snap.snapshotMissing).toBe(true);
      expect(snap.authoritativeFallback).toBe(true);
      expect(snap.status).toBe('unknown'); // NEVER fake 'completed' or 'running'!
      expect(snap.runningKeys).toBeUndefined();
      expect(snap.staleInProgressKeys).toEqual(['STALE-1']);
      expect(snap.waitingApprovalTasks?.map((t) => t.key)).toEqual(['APPR-1']);
      expect(snap.nextRunnableKeys).toBeUndefined(); // Do NOT blindly re-dispatch!
      expect(snap.hint).toContain('verification');
    }

    // -------------------------------------------------------------------------
    // Case F: Completed-before-register, simultaneous completion, duplicate consume, partial-completion delta + terminal settledRefs
    // -------------------------------------------------------------------------
    {
      const t1Gate = createDeferred();
      const t2Gate = createDeferred();
      const t1Started = createDeferred();
      const t2Started = createDeferred();
      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('PARTIAL_T1')) {
          t1Started.resolve();
          await t1Gate.promise;
          return { text: '## Summary\nPartial T1 finished.' };
        }
        t2Started.resolve();
        await t2Gate.promise;
        return { text: '## Summary\nPartial T2 finished.' };
      });
      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Partial & duplicate-consume edge cases',
        goal: 'Verify partial completion, already_completed, and at-most-once consume',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'PT1',
        title: 'PT1',
        objective: 'PARTIAL_T1',
        roleId: 'explorer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'PT2',
        title: 'PT2',
        objective: 'PARTIAL_T2',
        roleId: 'explorer',
      });

      const tools = getSessionTaskTools(app, ws, 'work_session');
      app.sessionTasks.setActiveRunnerTurn(ws.id, 1);

      const disp = JSON.parse(
        (
          await tools.get('task_dispatch')!.execute(
            { mode: 'next_wave', concurrency: 2 },
            { runId: 'dp-part', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
          )
        ).content,
      ) as TaskDispatchResult;
      await Promise.all([t1Started.promise, t2Started.promise]);

      // T1 finishes before timeout while T2 still runs -> timeout WITH partial delta MUST NOT auto-yield!
      t1Gate.resolve();
      await new Promise((r) => setTimeout(r, 25));
      const partialTimeout = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, maxWaitMs: 60 },
            { runId: 'wp-part1', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(partialTimeout.timedOut).toBe(true);
      expect(partialTimeout.yieldAccepted).toBeUndefined();
      expect(partialTimeout.completed.map((c) => c.key)).toEqual(['PT1']);

      // Next timeout has NO new change -> auto-yields!
      const noChangeTimeout = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, maxWaitMs: 60 },
            { runId: 'wp-part2', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(noChangeTimeout.yieldAccepted).toBe(true);
      expect(noChangeTimeout.autoYieldedOnTimeout).toBe(true);

      // Simultaneous completion + duplicate consume -> at-most-once per (workSessionId, runId, turnSeq)
      t2Gate.resolve();
      await app.sessionTasks.waitForDispatch(ws.id, { runId: disp.runId, maxWaitMs: 2000 });
      const firstConsume = app.sessionTasks.consumeYieldWait(ws.id, 1, disp.runId);
      const secondConsume = app.sessionTasks.consumeYieldWait(ws.id, 1, disp.runId);
      expect(firstConsume).toBeDefined();
      expect(secondConsume).toBeUndefined();

      // Completed-before-register: yieldToRunner: true on already-completed batch returns settled result (NO yieldAccepted)
      const afterDoneWait = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, yieldToRunner: true },
            { runId: 'wp-after', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(afterDoneWait.yieldAccepted).toBeUndefined();
      expect(afterDoneWait.status).toBe('completed');
      expect(afterDoneWait.completed.map((c) => c.key)).toEqual(['PT2']);

      // Calling task_wait again when deltas already drained still provides retrievable settledRefs
      const repeatTerminal = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId },
            { runId: 'wp-after2', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(repeatTerminal.status).toBe('completed');
      expect(repeatTerminal.settledRefs?.map((r) => r.key).sort()).toEqual(['PT1', 'PT2']);

      app.sessionTasks.clearActiveRunnerTurn(ws.id, 1);
    }
  });

  it('keeps slim and full prompts consistent with waitYield guidance (no contradictory polling loops)', async () => {
    const dir = await makeTempDir('orc-s199-w1-prompts-');

    for (const slim of [true, false]) {
      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge: new FakeBridge(async () => ({ text: 'ok' })),
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
        env: { ORC_EXP_PROMPT_SLIM: slim ? '1' : '0' },
      });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: `Prompt sync slim=${String(slim)}`,
        goal: 'Check slim & full prompt consistency',
        cwd: dir,
        preset: 'ship',
        complexity: 'complex',
      });
      const ctx = buildPluginCtx(app, ws, 'work_session');

      const stPlugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions, app.roles);
      const wsPlugin = createWorkSessionsPlugin(app);
      const stPrompt = stPlugin.buildSystemPrompt?.(ctx) ?? '';
      const wsPrompt = wsPlugin.buildSystemPrompt?.(ctx) ?? '';
      const wsStaticSplit =
        wsPlugin.buildSystemPrompt?.({ ...ctx, splitDynamicSystemPrompt: true }) ?? '';

      expect(stPrompt).toContain('yieldAccepted');
      expect(stPrompt).not.toContain('repeating `task_wait` while tasks remain running');
      expect(wsPrompt).toContain('yieldAccepted');
      expect(wsPrompt).not.toContain('re-calling `task_wait` if still running');
      expect(wsStaticSplit).toContain('yieldAccepted');
      expect(wsStaticSplit).not.toContain('re-calling `task_wait` if still running');
    }
  });

  it('refuses explicit yieldToRunner on waiting_approval, deltas, permission denial, or paused session; blocks auto-yield on permission denial; and preserves pendingProposals on accepted yields', async () => {
    const dir = await makeTempDir('orc-s199-w1-p1-1-');

    // 1) Explicit yieldToRunner: true MUST refuse and return live waitingApprovalTasks when waiting_approval exists
    {
      const approvalRequested = createDeferred();
      const approvalDecision = createDeferred<'allow_once' | 'deny'>();
      const workerRelease = createDeferred();
      const bridge = new FakeBridge(async (req) => {
        if (req.onAskPermission) {
          await req.onAskPermission(
            {
              requestId: 'req-explicit-appr-1',
              toolName: 'run_shell',
              toolKind: 'execute',
              title: 'Needs approval before yield',
              input: { command: 'pnpm vitest run tests/demo.test.ts' },
            },
            'execute',
          );
        }
        await workerRelease.promise;
        return { text: '## Summary\nDone after approval.' };
      });
      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Explicit yield approval guard',
        goal: 'Refuse explicit yield when waiting_approval is active',
        cwd: dir,
        permissionMode: 'ask',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'AP1',
        title: 'Approval task',
        objective: 'Needs approval',
        roleId: 'helper',
      });
      const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
        title: 'Pending proposal during approval',
        objective: 'Follow up',
        proposedByTaskRef: 'AP1',
      });
      expect(prop.taskKind).toBe('proposal');

      const ctx: AgentPluginContext = {
        ...buildPluginCtx(app, ws, 'work_session'),
        permissionMode: 'ask',
        onAskPermission: async () => {
          approvalRequested.resolve();
          return await approvalDecision.promise;
        },
      };
      const tools = new Map(
        createSessionTasksPlugin(app.sessionTasks, app.workSessions, app.roles)
          .createTools(ctx)
          .map((t) => [t.name, t]),
      );
      const execMeta = {
        runId: 'p1-1-appr',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };
      app.sessionTasks.setActiveRunnerTurn(ws.id, 1);

      const disp = JSON.parse(
        (await tools.get('task_dispatch')!.execute({ mode: 'next_wave' }, execMeta)).content,
      ) as TaskDispatchResult;
      await approvalRequested.promise;

      const explicitRes = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, yieldToRunner: true },
            execMeta,
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(explicitRes.yieldAccepted).toBeUndefined();
      expect(explicitRes.waitingApprovalTasks?.map((t) => t.key)).toEqual(['AP1']);
      expect(explicitRes.pendingProposals?.some((p) => p.title.includes('Pending proposal'))).toBe(
        true,
      );
      expect(app.sessionTasks.getPendingYieldWait(ws.id)).toBeUndefined();

      // Also verify SessionTaskService.registerYieldWait directly refuses while waiting_approval
      expect(
        app.sessionTasks.registerYieldWait(ws.id, { runId: disp.runId, waitFor: 'all' }),
      ).toEqual({ accepted: false, reason: 'waiting_approval' });

      // After approval clears, explicit yield succeeds AND preserves pendingProposals
      approvalDecision.resolve('allow_once');
      await new Promise((r) => setTimeout(r, 30));
      const acceptedRes = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, yieldToRunner: true },
            execMeta,
          )
        ).content,
      ) as YieldWaitAcceptedResult;
      expect(acceptedRes.yieldAccepted).toBe(true);
      expect(acceptedRes.pendingProposals?.some((p) => p.title.includes('Pending proposal'))).toBe(
        true,
      );

      workerRelease.resolve();
      await app.sessionTasks.waitForDispatch(ws.id, { runId: disp.runId, maxWaitMs: 2000 });
      app.sessionTasks.clearActiveRunnerTurn(ws.id, 1);
    }

    // 2) Explicit yieldToRunner refused on completed/failed delta & permission denial;
    //    auto-yield ALSO blocked by hasPermissionDenial even after delta drained, and preserves pendingProposals when allowed
    {
      const t1Started = createDeferred();
      const t2Started = createDeferred();
      const t1Release = createDeferred();
      const t2Release = createDeferred();
      const t1Finished = createDeferred();

      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('PERM_DENIED_SIBLING')) {
          t1Started.resolve();
          await t1Release.promise;
          req.onEvent?.({
            type: 'permission.requested',
            request: {
              requestId: 'req-p1-1-deny',
              toolName: 'run_shell',
              toolKind: 'execute',
              title: 'run_shell',
              input: { command: 'git push origin main' },
            },
          });
          req.onEvent?.({
            type: 'permission.resolved',
            requestId: 'req-p1-1-deny',
            decision: {
              outcome: 'deny',
              reason: 'git_push_scope_violation:floating_ref_push_forbidden',
            },
          });
          return { text: 'Blocked by permission policy.' };
        }
        t2Started.resolve();
        await t2Release.promise;
        return { text: '## Summary\nSibling completed.' };
      });
      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Delta & permission denial yield guard',
        goal: 'Prevent swallowing deltas, errors, or permission denials',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'PD1',
        title: 'Denied sibling',
        objective: 'PERM_DENIED_SIBLING',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'PD2',
        title: 'Running sibling',
        objective: 'LONG_SIBLING',
        roleId: 'fixer',
      });
      const ctx: AgentPluginContext = {
        ...buildPluginCtx(app, ws, 'work_session'),
        processControl: {
          onTaskFinish: (task) => {
            if (task.key === 'PD1') t1Finished.resolve();
          },
          onTaskError: (task) => {
            if (task.key === 'PD1') t1Finished.resolve();
          },
        },
      };
      const tools = new Map(
        createSessionTasksPlugin(app.sessionTasks, app.workSessions, app.roles)
          .createTools(ctx)
          .map((t) => [t.name, t]),
      );
      const execMeta = {
        runId: 'p1-1-perm',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };
      app.sessionTasks.setActiveRunnerTurn(ws.id, 1);

      const disp = JSON.parse(
        (await tools.get('task_dispatch')!.execute({ mode: 'next_wave', concurrency: 2 }, execMeta))
          .content,
      ) as TaskDispatchResult;
      await Promise.all([t1Started.promise, t2Started.promise]);

      // PD1 fails with permission_denied while PD2 keeps running
      t1Release.resolve();
      await t1Finished.promise;

      // Explicit yield MUST refuse and return PD1 failure delta + hasPermissionDenial
      const explicitDeniedRes = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, yieldToRunner: true },
            execMeta,
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(explicitDeniedRes.yieldAccepted).toBeUndefined();
      expect(explicitDeniedRes.hasPermissionDenial).toBe(true);
      expect(explicitDeniedRes.completed.some((c) => c.key === 'PD1')).toBe(true);
      expect(app.sessionTasks.getPendingYieldWait(ws.id)).toBeUndefined();

      // Even after PD1 delta was drained above, subsequent timeout MUST NOT auto-yield because hasPermissionDenial is true!
      const autoTimeoutRes = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, maxWaitMs: 55 },
            execMeta,
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(autoTimeoutRes.timedOut).toBe(true);
      expect(autoTimeoutRes.yieldAccepted).toBeUndefined();
      expect(autoTimeoutRes.hasPermissionDenial).toBe(true);
      expect(autoTimeoutRes.nextAction).toBe('report_permission_denial_no_replay');

      // Explicit yield ALSO refused when session is paused
      app.store.updateWorkSession(ws.id, { status: 'paused' });
      const pausedYieldRes = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, yieldToRunner: true },
            execMeta,
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(pausedYieldRes.yieldAccepted).toBeUndefined();
      expect(pausedYieldRes.sessionPaused).toBe(true);
      app.store.updateWorkSession(ws.id, { status: 'active' });

      t2Release.resolve();
      await app.sessionTasks.waitForDispatch(ws.id, { runId: disp.runId, maxWaitMs: 2000 });
      app.sessionTasks.clearActiveRunnerTurn(ws.id, 1);
    }

    // 3) Auto-yield on clean no-change timeout preserves non-empty pendingProposals
    {
      const started = createDeferred();
      const release = createDeferred();
      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge: new FakeBridge(async () => {
          started.resolve();
          await release.promise;
          return { text: '## Summary\nDone.' };
        }),
        efficiencyFlags: { waitYield: true, waitCompactResult: true },
      });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Auto-yield pendingProposals passthrough',
        goal: 'Ensure auto-yield carries pendingProposals',
        cwd: dir,
        permissionMode: 'auto',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'PP1',
        title: 'Long task',
        objective: 'Run long task',
        roleId: 'fixer',
      });
      app.sessionTasks.proposeDynamicTask(ws.id, {
        title: 'Auto-yield visible proposal',
        objective: 'Address follow-up',
        proposedByTaskRef: 'PP1',
      });

      const tools = getSessionTaskTools(app, ws, 'work_session');
      const execMeta = {
        runId: 'p1-1-prop',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };
      app.sessionTasks.setActiveRunnerTurn(ws.id, 1);

      const disp = JSON.parse(
        (await tools.get('task_dispatch')!.execute({ mode: 'next_wave' }, execMeta)).content,
      ) as TaskDispatchResult;
      await started.promise;

      const autoYieldRes = JSON.parse(
        (
          await tools.get('task_wait')!.execute(
            { runId: disp.runId, maxWaitMs: 55 },
            execMeta,
          )
        ).content,
      ) as CompactTaskWaitResult;
      expect(autoYieldRes.yieldAccepted).toBe(true);
      expect(autoYieldRes.autoYieldedOnTimeout).toBe(true);
      expect(autoYieldRes.pendingProposals?.some((p) => p.title === 'Auto-yield visible proposal')).toBe(
        true,
      );

      release.resolve();
      await app.sessionTasks.waitForDispatch(ws.id, { runId: disp.runId, maxWaitMs: 2000 });
      app.sessionTasks.clearActiveRunnerTurn(ws.id, 1);
    }
  });

  it('preserves done-status reviewer tasks with reviewVerdict === FAIL, blockingFindings, and outputRef in getAuthoritativeYieldResumeSnapshot fallback (same-process and post-restart)', async () => {
    const dir = await makeTempDir('orc-s199-w1-p2-2-');
    const dbPath = path.join(dir, 'orc-p2-2.sqlite');

    const failReviewOutput = [
      '## Summary',
      'Review failed with 2 blocking findings (P0, P1).',
      '```orc-review-result',
      JSON.stringify({
        verdict: 'FAIL',
        findings: [
          { id: 'F-1', severity: 'P0', summary: 'Missing permission check on yield resume path' },
          { id: 'F-2', severity: 'P1', summary: 'Unbounded truncation drops reviewer artifacts' },
        ],
        verifiesFindingIds: [],
      }),
      '```',
    ].join('\n');

    const app1 = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(async (req) => {
        if (req.input.includes('REV-FAIL')) {
          return { text: failReviewOutput };
        }
        return {
          text: '## Summary\nLooks good.\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
        };
      }),
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    seedProvidersAndRoles(app1);

    const ws = app1.workSessions.createWorkSession({
      title: 'Authoritative fallback preserves reviewer FAIL',
      goal: 'Never drop done reviewer FAIL findings on snapshot fallback',
      cwd: dir,
      permissionMode: 'auto',
    });
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-FAIL',
      title: 'Independent failing review',
      objective: 'Review changes REV-FAIL',
      roleId: 'reviewer',
    });
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-PASS',
      title: 'Independent passing review',
      objective: 'Review changes REV-PASS',
      roleId: 'reviewer',
    });

    const failRes = await app1.sessionTasks.runTask(ws.id, 'REV-FAIL');
    const passRes = await app1.sessionTasks.runTask(ws.id, 'REV-PASS');
    expect(failRes.task.status).toBe('done');
    expect(passRes.task.status).toBe('done');

    // 1) Same-process fallback (pruned/missing dispatch runId) preserves FAIL verdict, blockingFindings, and outputRef
    const inMemFallback = await app1.sessionTasks.getAuthoritativeYieldResumeSnapshot(
      ws.id,
      'run_pruned_missing_1',
    );
    expect(inMemFallback.snapshotMissing).toBe(true);
    expect(inMemFallback.authoritativeFallback).toBe(true);
    const inMemFailItem = inMemFallback.completed.find((c) => c.key === 'REV-FAIL');
    expect(inMemFailItem).toBeDefined();
    expect(inMemFailItem?.status).toBe('done');
    expect(inMemFailItem?.reviewVerdict).toBe('FAIL');
    expect(inMemFailItem?.blockingFindings?.length).toBeGreaterThanOrEqual(2);
    expect(inMemFailItem?.outputRef).toBe('task_get_output({ taskRef: "REV-FAIL" })');
    expect(inMemFallback.completed.find((c) => c.key === 'REV-PASS')).toBeUndefined();

    await app1.close();

    // 2) Post-restart fallback (fresh OrcApp, empty in-memory taskOutcomeByTaskId) reconstructs FAIL from persisted worker messages
    const app2 = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'ok' })),
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    openApps.push(app2);

    const restartFallback = await app2.sessionTasks.getAuthoritativeYieldResumeSnapshot(
      ws.id,
      'run_lost_after_restart',
    );
    expect(restartFallback.snapshotMissing).toBe(true);
    const restartFailItem = restartFallback.completed.find((c) => c.key === 'REV-FAIL');
    expect(restartFailItem).toBeDefined();
    expect(restartFailItem?.status).toBe('done');
    expect(restartFailItem?.reviewVerdict).toBe('FAIL');
    expect(restartFailItem?.blockingFindings?.length).toBeGreaterThanOrEqual(2);
    expect(restartFailItem?.outputRef).toBe('task_get_output({ taskRef: "REV-FAIL" })');
    expect(restartFallback.completed.find((c) => c.key === 'REV-PASS')).toBeUndefined();
  });
});

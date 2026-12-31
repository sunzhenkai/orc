import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { type StandardCheckProcessInput } from '../src/app/standard-check-executor.js';
import type {
  CompactTaskWaitResult,
  TaskDispatchResult,
  TaskWaitResult,
} from '../src/app/task-dispatch-manager.js';
import { VerificationGateError } from '../src/app/work-session-service.js';
import {
  selectWorkerContextStrategy,
  type ContextReuseCandidateInput,
} from '../src/domain/context-reuse-selector.js';
import {
  resolveCrossBatchContextPolicy,
  resolveEfficiencyFlags,
} from '../src/domain/efficiency-flags.js';
import { containsDangerGrantLeak } from '../src/domain/history-compactor.js';
import { TurnDangerGrantStore } from '../src/domain/permission-policy.js';
import type { SessionTask, WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';
import {
  computeCostPerSuccessfulDelivery,
  FALSE_COMPLETION_BASELINE_FIXTURES,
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

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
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

function seedProvidersAndRoles(app: OrcApp, withAcp = false): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s199-v1',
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
      model: roleId === 'reviewer' ? 'model-v2' : 'model-v1',
    });
  }
  if (withAcp) {
    app.agents.upsertAcpAgent(
      {
        id: 'codex',
        name: 'Codex',
        command: 'codex-acp',
        args: [],
        enabled: true,
        cwdPolicy: 'workspace',
        permission: { allowWrite: false, allowExecute: false },
      },
      true,
    );
    app.roles.setRoleBinding('orchestrator', {
      harnessKind: 'acp',
      acpAgentId: 'codex',
      model: 'model-v1',
    });
  }
}

function buildPluginCtx(
  app: OrcApp,
  ws: WorkSession,
  overrides?: Partial<AgentPluginContext>,
): AgentPluginContext {
  const domain = app.domains.getActive();
  return {
    mode: 'work_session',
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
    getActiveWorkSessionId: () => ws.id,
    ...overrides,
  };
}

function getSessionTaskTools(
  app: OrcApp,
  ws: WorkSession,
  ctxOverrides?: Partial<AgentPluginContext>,
): Map<string, RegisteredPluginTool> {
  const ctx = buildPluginCtx(app, ws, ctxOverrides);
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

function makeCandidateTask(overrides: Partial<SessionTask> & { readonly key: string }): SessionTask {
  const now = '2026-12-30T10:00:00.000Z';
  return {
    id: `tsk_${overrides.key}`,
    scopeType: 'work_session',
    scopeId: 'ws_v1',
    key: overrides.key,
    position: 1,
    title: overrides.title ?? `Task ${overrides.key}`,
    objective: overrides.objective ?? `Execute ${overrides.key}`,
    acceptance: overrides.acceptance ?? 'All checks pass',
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

class AcpMilestoneFakeBridge extends FakeBridge {
  readonly requests: ExecuteAgentRequest[] = [];
  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
      idx: number,
    ) => Promise<{
      readonly text: string;
      readonly remoteAcpSessionId?: string;
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.requests.length;
    this.requests.push(request);
    this.calls.push(request);
    const out = await this.handler(request, idx);
    return {
      result: {
        runId: `run_v1_acp_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 4_000,
          outputTokens: 300,
          totalTokens: 4_300,
          contextTokens: 4_000,
          contextWindow: 200_000,
        },
      },
      ...(out.remoteAcpSessionId ? { remoteAcpSessionId: out.remoteAcpSessionId } : {}),
      warnings: [],
    };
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

describe('S-199 Phase 5 V1 (G8): Full 70-task / 62-batch offline workload replay on candidate build', () => {
  it('replays all 70 tasks / 62 batches (29 fixer, 35 helper, 5 reviewer, 1 explorer), intercepts all 3 false-completion classes, preserves 2 pending approvals & 5 independent reviews, keeps repeat waits <= 19 and timeout payloads <= 40,198 UTF-8 bytes, and verifies clean recovery', async () => {
    const dir = await makeTempDir('orc-s199-v1-replay-');
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'v1@example.com']);
    git(dir, ['config', 'user.name', 'V1 Replay']);
    await fsp.writeFile(path.join(dir, 'README.md'), '# synthetic v1 workspace\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init synthetic v1 workspace']);

    const baselineSummary = summarizeSanitizedBatches(S188_SANITIZED_BATCHES);
    expect(baselineSummary.batchCount).toBe(62);
    expect(baselineSummary.taskCount).toBe(70);
    expect(baselineSummary.roleCounts).toEqual({
      fixer: 29,
      helper: 35,
      reviewer: 5,
      explorer: 1,
    });

    // Deterministic per-task gates for all 70 tasks across 62 batches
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

    // Track attempts for injected fault scenarios (3 false completions + 1 reviewer FAIL -> remediated PASS)
    const falseCompletionFixtureByKey = new Map<
      string,
      (typeof FALSE_COMPLETION_BASELINE_FIXTURES)[number]
    >([
      ['T4', FALSE_COMPLETION_BASELINE_FIXTURES[0]!], // provider 404 envelope
      ['T27', FALSE_COMPLETION_BASELINE_FIXTURES[1]!], // git push non-fast-forward
      ['T42', FALSE_COMPLETION_BASELINE_FIXTURES[2]!], // intermediate progress only
    ]);
    const attemptsByKey = new Map<string, number>();
    let reviewerFailTriggered = false;

    const bridge = new FakeBridge(async (req) => {
      const m = /REPLAY_TASK_KEY=(T\d+|REV-RECHECK|FIX-REMED)/u.exec(req.input);
      const key = m?.[1] ?? 'UNKNOWN';
      const attempt = (attemptsByKey.get(key) ?? 0) + 1;
      attemptsByKey.set(key, attempt);

      if (key === 'FIX-REMED') {
        return {
          text: '## Summary\nRemediation applied and targeted checks verified cleanly.\n## Artifacts\n- src/remediation_b7.ts',
        };
      }
      if (key === 'REV-RECHECK') {
        return {
          text: [
            '## Summary',
            'Re-review verified all blocking findings are resolved cleanly.',
            '## Artifacts',
            '- src/remediation_b7.ts',
            '```orc-review-result',
            '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
        };
      }

      const batchIdx = taskBatchByKey.get(key) ?? 0;
      const roleId = taskRoleByKey.get(key) ?? 'helper';
      if (attempt === 1) {
        taskStarted.get(key)?.resolve();
      }

      if (attempt === 1 && approvalTaskKeys.has(key) && req.onAskPermission) {
        await req.onAskPermission(
          {
            requestId: `req-v1-approval-b${batchIdx}`,
            toolName: 'run_shell',
            toolKind: 'execute',
            title: `Run shell verification for batch ${batchIdx}`,
            input: { command: `pnpm vitest run tests/batch_${batchIdx}.test.ts` },
          },
          'execute',
        );
      }

      if (attempt === 1) {
        await taskRelease.get(key)?.promise;
      }

      // Inject 3 false-completion failure classes on first attempt to verify Q1 interception & Q2 gate
      const injectedFailure = falseCompletionFixtureByKey.get(key);
      if (injectedFailure && attempt === 1) {
        if (injectedFailure.id === 'git_push_non_fast_forward' && req.onEvent) {
          const ts = new Date().toISOString();
          await req.onEvent({
            type: 'tool.started',
            runId: 'v1_push',
            sequence: 1,
            timestamp: ts,
            toolCallId: 'push_1',
            toolName: 'run_command',
            title: 'git push origin synthetic-head:refs/heads/main',
            input: { CommandLine: 'git push origin synthetic-head:refs/heads/main' },
          });
          await req.onEvent({
            type: 'tool.completed',
            runId: 'v1_push',
            sequence: 2,
            timestamp: ts,
            toolCallId: 'push_1',
            toolName: 'run_command',
            isError: true,
            content: JSON.stringify({ exit_code: 1, output: injectedFailure.workerReply }),
          });
        }
        return { text: injectedFailure.workerReply };
      }

      // Inject reviewer FAIL finding on first reviewer (T9 in batch 7) to verify independent review + remediation gate
      if (key === 'T9' && !reviewerFailTriggered) {
        reviewerFailTriggered = true;
        return {
          text: [
            '## Summary',
            'Independent review for T9 found 1 blocking P1 defect requiring remediation before completion.',
            'review_evidence_note '.repeat(12),
            '## Artifacts',
            '- src/review_b7.ts',
            '```orc-review-result',
            '{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"Missing verification receipt validation on completion boundary."}],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
        };
      }

      if (roleId === 'reviewer') {
        return {
          text: [
            '## Summary',
            `Independent review for ${key} (batch ${batchIdx}) passed with 0 blocking findings. ${'review_evidence_note '.repeat(12)}`,
            '## Artifacts',
            `- src/review_b${batchIdx}.ts`,
            '```orc-review-result',
            '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
        };
      }

      return {
        text: `## Summary\nCompleted ${key} in batch ${batchIdx} and verified target assertions.\n## Artifacts\n- src/b${batchIdx}_${key.toLowerCase()}.ts`,
      };
    });

    const candidateEnv: Record<string, string> = {
      ORC_EXP_WAIT_YIELD: '1',
      ORC_EXP_WAIT_COMPACT_RESULT: '1',
      ORC_EXP_COMPACT_TOOLS: '1',
      ORC_EXP_STANDARD_CHECK: '1',
      ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD: '200000',
      ORC_EXP_SMART_CONTEXT_REUSE: '1',
    };

    const orcHomeDir = await makeTempDir('orc-s199-v1-home-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: orcHomeDir,
      bridge,
      env: candidateEnv,
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    expect(app.efficiencyFlags.waitYield).toBe(true);
    expect(app.efficiencyFlags.waitCompactResult).toBe(true);
    expect(app.efficiencyFlags.contextAutoReuseThreshold).toBe(true);
    expect(app.efficiencyFlags.contextAutoReuseThresholdTokens).toBe(200_000);

    const ws = app.workSessions.createWorkSession({
      title: 'V1 70-task / 62-batch integrated offline replay',
      goal: 'Replay S-188 sanitized workload on unified candidate build',
      cwd: dir,
      permissionMode: 'ask',
      useWorktree: false,
    });

    const tools = getSessionTaskTools(app, ws, {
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
    });
    const execMeta = {
      runId: 'v1-62batch-replay',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // Measure equivalent 104-timeout payload compression on the exact same app instance
    let equivalent104TimeoutBytes = 0;
    let equivalent104Count = 0;
    let equivalent104ApprovalsVisible = 0;
    for (const [batchIdx, , tasks, waits] of S188_SANITIZED_BATCHES) {
      const runningKeys = tasks.map(([tIdx]) => `T${tIdx}`);
      for (const [, , timedOut, , hasPendingApproval] of waits) {
        if (timedOut !== 1) continue;
        equivalent104Count += 1;
        const approvalKey = runningKeys[0]!;
        const remainingTasks = Array.from({ length: 8 }, (_, idx) => {
          const k = idx < runningKeys.length ? runningKeys[idx]! : `PEND_${batchIdx}_${idx}`;
          const isApproval = hasPendingApproval === 1 && k === approvalKey;
          return {
            key: k,
            title: `Synthetic task ${k}`,
            status: isApproval
              ? ('waiting_approval' as const)
              : runningKeys.includes(k)
                ? ('in_progress' as const)
                : ('pending' as const),
            attempts: runningKeys.includes(k) ? 1 : 0,
            dependsOn: [],
            ...(isApproval
              ? {
                  pendingApproval: {
                    requestId: `req-v1-eq-b${batchIdx}`,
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
        const raw: TaskWaitResult = {
          runId: `run_eq_b${batchIdx}`,
          sessionCode: ws.code,
          status: 'running',
          timedOut: true,
          completedKeys: [],
          runningKeys,
          failedKeys: [],
          remainingTasks,
          nextRunnableKeys: [],
        };
        const compact = app.sessionTasks.formatCompactWaitResult(ws.id, raw, {
          markDeltaReported: false,
        });
        equivalent104TimeoutBytes += Buffer.byteLength(JSON.stringify(compact), 'utf8');
        if (hasPendingApproval === 1) {
          expect(compact.waitingApprovalTasks?.length).toBe(1);
          expect(compact.nextAction).toBe('await_user_approval');
          equivalent104ApprovalsVisible += 1;
        }
      }
    }
    expect(equivalent104Count).toBe(104);
    expect(equivalent104ApprovalsVisible).toBe(2);
    expect(equivalent104TimeoutBytes).toBeLessThanOrEqual(
      G0_S188_BASELINE_METRICS.g4MaxEquivalentTimeoutBytes,
    );

    const candidateCalls: Array<{
      readonly name: string;
      readonly args: Record<string, unknown>;
      readonly timedOut?: boolean;
      readonly hadStateChangeOrApproval?: boolean;
    }> = [];
    let liveTimeoutPayloadUtf8Bytes = 0;
    let detailReadUtf8Bytes = 0;
    let detailReadCount = 0;
    let observedWaitingApprovalBatches = 0;
    let interceptedFalseCompletions = 0;
    let candidateYieldedBatches = 0;
    let shortBatchYields = 0;
    let pureNoChangeNonYieldTimeouts = 0;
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
          await inspectDetailIfReferenced(waitObj);
          break;
        }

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
        liveTimeoutPayloadUtf8Bytes += Buffer.byteLength(waitRaw.content, 'utf8');
        const hasRealStateChangeOrApproval =
          (waitObj.waitingApprovalTasks?.length ?? 0) > 0 ||
          waitObj.completed.length > 0 ||
          waitObj.failedKeys.length > 0;
        candidateCalls.push({
          name: 'call_mcp_tool',
          args: { ToolName: 'task_wait', Arguments: { runId } },
          timedOut: waitObj.timedOut,
          hadStateChangeOrApproval: hasRealStateChangeOrApproval,
        });

        if (waitObj.yieldAccepted === true) {
          yielded = true;
          candidateYieldedBatches += 1;
          if (!batchHasAnyTimeout) shortBatchYields += 1;

          const pendingYield = app.sessionTasks.getPendingYieldWait(ws.id, batchIdx);
          expect(pendingYield?.runId).toBe(runId);
          for (const key of batchKeys) {
            if (!releasedKeys.has(key)) {
              releasedKeys.add(key);
              taskRelease.get(key)!.resolve();
            }
          }
          await pendingYield!.settledPromise;
          app.sessionTasks.consumeYieldWait(ws.id, batchIdx, runId);
          const resumeSnap = await app.sessionTasks.getAuthoritativeYieldResumeSnapshot(
            ws.id,
            runId,
          );
          await inspectDetailIfReferenced(resumeSnap);
          break;
        }

        if ((waitObj.waitingApprovalTasks?.length ?? 0) > 0) {
          observedWaitingApprovalBatches += 1;
          expect(waitObj.nextAction).toBe('await_user_approval');
          const apprKey = waitObj.waitingApprovalTasks![0]!.key;
          approvalDecisionByTask.get(apprKey)?.resolve('allow_once');
        } else if (waitObj.completed.length > 0) {
          await inspectDetailIfReferenced(waitObj);
        } else {
          pureNoChangeNonYieldTimeouts += 1;
        }
      }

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

      // Verify Q1 interception + Q2 VerificationGateError + clean recovery for injected false completions
      for (const key of batchKeys) {
        const fixture = falseCompletionFixtureByKey.get(key);
        if (!fixture) continue;
        const stored = app.store.getSessionTaskByKey('work_session', ws.id, key)!;
        expect(stored.status).toBe(fixture.targetG1TaskStatus);
        interceptedFalseCompletions += 1;

        // Q2 MUST block premature session completion while this task is failed/blocked
        let gateErr: VerificationGateError | undefined;
        try {
          app.workSessions.completeWorkSession(ws.id, {
            verificationSummary: `attempt close while ${key} failed/blocked`,
          });
        } catch (err) {
          gateErr = err as VerificationGateError;
        }
        expect(gateErr).toBeInstanceOf(VerificationGateError);
        expect(gateErr!.blockingKeys).toContain(key);

        // Recover cleanly via retry (attempt 2 returns valid deliverable)
        const retried = await app.sessionTasks.runTask(ws.id, stored.id);
        expect(retried.task.status).toBe('done');
      }

      // Verify Q2 blocks on Reviewer FAIL (T9 in batch 7) until remediated + re-reviewed PASS
      if (batchIdx === 7) {
        const revTask = app.store.getSessionTaskByKey('work_session', ws.id, 'T9')!;
        expect(revTask.status).toBe('done');
        let revGateErr: VerificationGateError | undefined;
        try {
          app.workSessions.completeWorkSession(ws.id, {
            verificationSummary: 'attempt close with unresolved reviewer FAIL on T9',
          });
        } catch (err) {
          revGateErr = err as VerificationGateError;
        }
        expect(revGateErr).toBeInstanceOf(VerificationGateError);
        expect(revGateErr!.blockingKeys).toContain('T9');

        const remedTask = app.sessionTasks.upsertTask('work_session', ws.id, {
          key: 'FIX-REMED',
          title: 'Remediate T9 review finding',
          objective: 'REPLAY_TASK_KEY=FIX-REMED fix verification receipt check',
          roleId: 'fixer',
          dependsOn: ['T9'],
        });
        await app.sessionTasks.runTask(ws.id, remedTask.id);
        // Still blocked until independent re-review passes!
        expect(() =>
          app.workSessions.completeWorkSession(ws.id, {
            verificationSummary: 'fixed without re-review',
          }),
        ).toThrow(VerificationGateError);

        const recheckTask = app.sessionTasks.upsertTask('work_session', ws.id, {
          key: 'REV-RECHECK',
          title: 'Re-review remediation for T9',
          objective: 'REPLAY_TASK_KEY=REV-RECHECK verify remediation passes',
          roleId: 'reviewer',
          dependsOn: ['FIX-REMED'],
        });
        const recheckRes = await app.sessionTasks.runTask(ws.id, recheckTask.id);
        expect(recheckRes.task.status).toBe('done');
      }

      candidateCalls.push({ name: 'task_dispatch', args: { mode: 'next_wave' } });
    }

    const candidateRepeatWaits = countAdjacentRepeatWaits(candidateCalls);
    // P2-2 (G4): separately count pure no-change adjacent repeat waits (excluding real state change / pending approval waits)
    let pureNoChangeRepeatWaits = 0;
    let stateChangeOrApprovalRepeatWaits = 0;
    for (let i = 0; i < candidateCalls.length - 1; i += 1) {
      const cur = candidateCalls[i]!;
      const next = candidateCalls[i + 1]!;
      const curInner = cur.name === 'call_mcp_tool' ? String(cur.args['ToolName'] ?? '') : cur.name;
      const nextInner = next.name === 'call_mcp_tool' ? String(next.args['ToolName'] ?? '') : next.name;
      const curRunId = (cur.args['Arguments'] as Record<string, unknown> | undefined)?.['runId'];
      const nextRunId = (next.args['Arguments'] as Record<string, unknown> | undefined)?.['runId'];
      if (
        curInner === 'task_wait' &&
        cur.timedOut === true &&
        nextInner === 'task_wait' &&
        typeof curRunId === 'string' &&
        curRunId === nextRunId
      ) {
        if (cur.hadStateChangeOrApproval) {
          stateChangeOrApprovalRepeatWaits += 1;
        } else {
          pureNoChangeRepeatWaits += 1;
        }
      }
    }

    // Core G8 offline replay assertions
    expect(interceptedFalseCompletions).toBe(3);
    expect(observedWaitingApprovalBatches).toBe(2);
    expect(candidateRepeatWaits).toBeLessThanOrEqual(
      G0_S188_BASELINE_METRICS.g4MaxConsecutiveRewaits,
    ); // <= 19
    expect(pureNoChangeNonYieldTimeouts).toBe(0);
    expect(pureNoChangeRepeatWaits).toBe(0);
    expect(stateChangeOrApprovalRepeatWaits).toBe(candidateRepeatWaits);
    expect(shortBatchYields).toBe(0);
    expect(candidateYieldedBatches).toBeGreaterThanOrEqual(35);
    // 5 independent reviewers + 3 intercepted false-completion tasks (T4, T27, T42) expose retrievable outputRef
    expect(detailReadCount).toBe(8);
    for (const expectedKey of ['T9', 'T17', 'T25', 'T50', 'T62', 'T4', 'T27', 'T42']) {
      expect(inspectedDetailKeys.has(expectedKey)).toBe(true);
    }
    expect(liveTimeoutPayloadUtf8Bytes + detailReadUtf8Bytes).toBeLessThanOrEqual(
      G0_S188_BASELINE_METRICS.g4MaxEquivalentTimeoutBytes,
    ); // <= 40,198 UTF-8 bytes

    // All 70 replayed tasks + remediation + re-review are genuinely done; Q2 now permits completion
    const allTasks = app.store.listSessionTasks('work_session', ws.id);
    const replayedTasks = allTasks.filter((t) => /^T\d+$/u.test(t.key ?? ''));
    expect(replayedTasks).toHaveLength(70);
    expect(replayedTasks.every((t) => t.status === 'done')).toBe(true);

    const roleCounts = { fixer: 0, helper: 0, reviewer: 0, explorer: 0 };
    for (const t of replayedTasks) {
      roleCounts[t.roleId as keyof typeof roleCounts] += 1;
    }
    expect(roleCounts).toEqual({ fixer: 29, helper: 35, reviewer: 5, explorer: 1 });

    const completedWs = app.workSessions.completeWorkSession(ws.id, {
      verificationSummary:
        'All 70 tasks across 62 batches, 3 false-completion recoveries, 2 approvals, and 5 independent reviews passed cleanly.',
    });
    expect(completedWs.status).toBe('done');

    if (process.env['ORC_V1_PRINT_METRICS'] === '1') {
      console.log(
        'V1_REPLAY_METRICS=' +
          JSON.stringify({
            batches: baselineSummary.batchCount,
            tasks: replayedTasks.length,
            roleCounts,
            nonTimeoutBatches: baselineSummary.nonTimeoutBatchCount,
            equivalent104TimeoutCount: equivalent104Count,
            equivalent104TimeoutBytes,
            equivalent104ApprovalsVisible,
            candidateRepeatWaits,
            pureNoChangeRepeatWaits,
            stateChangeOrApprovalRepeatWaits,
            pureNoChangeNonYieldTimeouts,
            candidateYieldedBatches,
            shortBatchYields,
            observedWaitingApprovalBatches,
            interceptedFalseCompletions,
            detailReadCount,
            liveTimeoutPayloadUtf8Bytes,
            detailReadUtf8Bytes,
            livePlusDetailUtf8Bytes: liveTimeoutPayloadUtf8Bytes + detailReadUtf8Bytes,
          }),
      );
    }
  }, 45_000);
});

describe('S-199 Phase 5 V1 (G8): Ordered switch rollback (C -> W while preserving Q)', () => {
  it('rolls back C first then W via isolated env flags without mutating shared config, while keeping Q1/Q2/Q3 unconditionally enforced', async () => {
    const dir = await makeTempDir('orc-s199-v1-rollback-');
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'rollback@example.com']);
    git(dir, ['config', 'user.name', 'Rollback Tester']);
    await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'v1-rollback-sample', version: '1.0.0' }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
      'utf8',
    );
    await fsp.writeFile(path.join(dir, 'src/index.ts'), 'export const ok = true;\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init rollback repo']);
    const initSha = git(dir, ['rev-parse', 'HEAD']);

    // Shared C1 candidate input right at 200,000 token threshold
    const c1Candidate: ContextReuseCandidateInput = {
      workerSessionId: 'wses_prev_1',
      representativeTask: makeCandidateTask({
        key: 'T-PREV',
        artifacts: ['src/prev.ts'],
      }),
      historyTaskKeys: ['T-PREV'],
      touchedFiles: ['src/prev.ts'],
      trustedContextTokens: 200_000,
      contextWindow: 1_000_000,
      batchId: 'batch-1',
      lastFinishedAtMs: 1_000,
      lastPosition: 1,
    };
    const crossBatchUnrelatedTask = makeCandidateTask({
      key: 'T-NEXT',
      dependsOn: [],
      objective: 'Update unrelated src/other.ts',
    });

    let stdCheckCalls = 0;
    const mockStdCheckRunner = async (_input: StandardCheckProcessInput) => {
      stdCheckCalls += 1;
      return {
        exitCode: 0,
        stdout: 'tsc ok\n',
        stderr: '',
        timedOut: false,
        durationMs: 10,
      };
    };

    // ── Stage 1: Full candidate ON (Q + W + C) ──────────────────────────────────────────────
    const envFull: Record<string, string> = {
      ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD: '200000',
      ORC_EXP_SMART_CONTEXT_REUSE: '1',
      ORC_EXP_ARTIFACT_HANDOFF: '1',
      ORC_EXP_WAIT_YIELD: '1',
      ORC_EXP_WAIT_COMPACT_RESULT: '1',
      ORC_EXP_COMPACT_TOOLS: '1',
      ORC_EXP_STANDARD_CHECK: '1',
    };
    const cPolicyFull = resolveCrossBatchContextPolicy({ env: envFull });
    expect(cPolicyFull.crossBatchThresholdEnabled).toBe(true);
    expect(cPolicyFull.crossBatchThresholdTokens).toBe(200_000);
    expect(cPolicyFull.smartContextReuseEnabled).toBe(true);

    const cDecisionFull = selectWorkerContextStrategy({
      task: crossBatchUnrelatedTask,
      candidates: [c1Candidate],
      phase2ThresholdEnabled: cPolicyFull.crossBatchThresholdEnabled,
      phase2ThresholdTokens: cPolicyFull.crossBatchThresholdTokens,
      currentBatchId: 'batch-2',
    });
    expect(cDecisionFull.mode).toBe('fresh');
    expect(cDecisionFull.crossBatchThresholdTriggered).toBe(true);

    const acpBridgeFull = new AcpMilestoneFakeBridge(async (_req, idx) =>
      idx === 0
        ? { text: 'Phase 3 done.', remoteAcpSessionId: 'acp_orig_1' }
        : { text: 'Phase 4 switched.', remoteAcpSessionId: 'acp_new_2' },
    );
    const appFull = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: acpBridgeFull,
      env: envFull,
      standardCheckProcessRunner: mockStdCheckRunner,
    });
    openApps.push(appFull);
    seedProvidersAndRoles(appFull, true);

    expect(appFull.efficiencyFlags.waitYield).toBe(true);
    expect(appFull.efficiencyFlags.waitCompactResult).toBe(true);
    expect(appFull.sessionTasks.isCompactToolsEnabled()).toBe(true);
    expect(appFull.sessionTasks.isStandardCheckEnabled()).toBe(true);

    const wsFull = appFull.workSessions.createWorkSession({
      title: 'Full candidate C+W+Q',
      goal: 'Verify full candidate active',
      cwd: dir,
      permissionMode: 'auto',
      useWorktree: false,
    });
    // Standard check runs directly without invoking model worker
    const checkTaskFull = appFull.sessionTasks.upsertTask('work_session', wsFull.id, {
      key: 'CHK-FULL',
      title: 'Run typecheck',
      objective: 'standard_check: tsc_noemit',
      roleId: 'helper',
    });
    const bridgeCallsBeforeStd = acpBridgeFull.requests.length;
    const chkFullRes = await appFull.sessionTasks.runTask(wsFull.id, checkTaskFull.id);
    expect(chkFullRes.task.status).toBe('done');
    expect(chkFullRes.agentRef).toBe('standard-check');
    expect(stdCheckCalls).toBe(1);
    expect(acpBridgeFull.requests.length).toBe(bridgeCallsBeforeStd);

    // ── Stage 2: Rollback C first (keep W + Q) ──────────────────────────────────────────────
    const envRollbackC: Record<string, string> = {
      ...envFull,
      ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD: '0',
    };
    const cPolicyRolledBack = resolveCrossBatchContextPolicy({ env: envRollbackC });
    expect(cPolicyRolledBack.crossBatchThresholdEnabled).toBe(false);
    // G8 stop-loss: ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD=0 preserves smart selection & artifact handoff
    expect(cPolicyRolledBack.smartContextReuseEnabled).toBe(true);

    const acpBridgeC = new AcpMilestoneFakeBridge(async () => ({
      text: 'Phase 3 done.',
      remoteAcpSessionId: 'acp_orig_preserved',
    }));
    const appRollbackC = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: acpBridgeC,
      env: envRollbackC,
      standardCheckProcessRunner: mockStdCheckRunner,
    });
    openApps.push(appRollbackC);
    seedProvidersAndRoles(appRollbackC, true);
    expect(appRollbackC.sessionTasks.isArtifactHandoffEnabled()).toBe(true);
    expect(appRollbackC.efficiencyFlags.waitYield).toBe(true);
    expect(appRollbackC.efficiencyFlags.waitCompactResult).toBe(true);
    expect(appRollbackC.sessionTasks.isCompactToolsEnabled()).toBe(true);
    expect(appRollbackC.sessionTasks.isStandardCheckEnabled()).toBe(true);

    // C2 rollback: disable auto-switch -> keeps original ACP session & saves explicit checkpoint only
    const wsC = appRollbackC.workSessions.createWorkSession({
      title: 'Rollback C keep W+Q',
      goal: 'Verify C2 preserves original ACP session when auto-switch disabled',
      cwd: dir,
      useWorktree: false,
    });
    await appRollbackC.chat.sendMessage({
      sessionId: wsC.transcriptSessionId,
      workSessionId: wsC.id,
      sessionCode: wsC.code,
      input: 'Close out Phase 3.',
    });
    appRollbackC.checkpoints.saveCheckpoint(wsC.id, {
      stage: 'waiting',
      confirmedIntent: 'Keep original ACP connection on C rollback',
      criterion: 'All tests pass',
      decisions: ['Keep original connection'],
      blockers: [],
      nextAction: 'Continue Phase 4 on original session',
      contextSummary: 'Phase 3 done.',
    });
    const c2RollbackRes = await appRollbackC.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: wsC.id,
      milestoneId: 'phase-4',
      newGoal: 'Continue without switching ACP session',
      sinceCommit: initSha,
      adapterSupportsSwitch: false,
    });
    expect(c2RollbackRes.switched).toBe(false);
    expect(c2RollbackRes.status).toBe('checkpoint_only_unverified_switch');
    expect(appRollbackC.store.getSession(wsC.transcriptSessionId)?.acpSessionId).toBe(
      'acp_orig_preserved',
    );
    expect(containsDangerGrantLeak(c2RollbackRes.verification.recoveryPrompt)).toBe(false);

    // ── Stage 3: Rollback W next (keep Q unconditionally enforced) ──────────────────────────
    const envRollbackCW: Record<string, string> = {
      ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD: '0',
      ORC_EXP_WAIT_YIELD: '0',
      ORC_EXP_WAIT_COMPACT_RESULT: '0',
      ORC_EXP_COMPACT_TOOLS: '0',
      ORC_EXP_STANDARD_CHECK: '0',
    };
    const flagsCW = resolveEfficiencyFlags({ env: envRollbackCW });
    expect(flagsCW.waitYield).toBe(false);
    expect(flagsCW.waitCompactResult).toBe(false);
    expect(flagsCW.contextAutoReuseThreshold).toBe(false);

    let modelWorkerCallsOnCW = 0;
    const bridgeCW = new FakeBridge(async (req) => {
      modelWorkerCallsOnCW += 1;
      for (const fixture of FALSE_COMPLETION_BASELINE_FIXTURES) {
        if (req.input.includes(fixture.taskKey)) {
          if (fixture.id === 'git_push_non_fast_forward' && req.onEvent) {
            const ts = new Date().toISOString();
            await req.onEvent({
              type: 'tool.started',
              runId: 'cw_push',
              sequence: 1,
              timestamp: ts,
              toolCallId: 'push_1',
              toolName: 'run_command',
              title: 'git push origin synthetic-head:refs/heads/main',
              input: { CommandLine: 'git push origin synthetic-head:refs/heads/main' },
            });
            await req.onEvent({
              type: 'tool.completed',
              runId: 'cw_push',
              sequence: 2,
              timestamp: ts,
              toolCallId: 'push_1',
              toolName: 'run_command',
              isError: true,
              content: JSON.stringify({ exit_code: 1, output: fixture.workerReply }),
            });
          }
          return { text: fixture.workerReply };
        }
      }
      return {
        text: '## Summary\nFallback model worker executed check cleanly.\n## Artifacts\n- 无',
      };
    });

    const appRollbackCW = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: bridgeCW,
      env: envRollbackCW,
      standardCheckProcessRunner: mockStdCheckRunner,
    });
    openApps.push(appRollbackCW);
    seedProvidersAndRoles(appRollbackCW);

    // Verify W switches are rolled back cleanly
    expect(appRollbackCW.efficiencyFlags.waitYield).toBe(false);
    expect(appRollbackCW.efficiencyFlags.waitCompactResult).toBe(false);
    expect(appRollbackCW.sessionTasks.isCompactToolsEnabled()).toBe(false);
    expect(appRollbackCW.sessionTasks.isStandardCheckEnabled()).toBe(false);

    const wsCW = appRollbackCW.workSessions.createWorkSession({
      title: 'Rollback C+W preserve Q',
      goal: 'Verify W rollback restores legacy wait/tools/worker routing while Q stays strict',
      cwd: dir,
      useWorktree: false,
    });

    // W1 rollback: task_wait returns legacy full payload with remainingTasks and never auto-yields
    const cwTools = getSessionTaskTools(appRollbackCW, wsCW);
    const legacyWaitRaw = await cwTools.get('task_wait')!.execute(
      {},
      {
        runId: 'cw-wait-check',
        sessionId: wsCW.transcriptSessionId,
        signal: new AbortController().signal,
      },
    );
    expect(legacyWaitRaw.isError).toBe(false);
    const legacyWait = JSON.parse(legacyWaitRaw.content) as Record<string, unknown>;
    expect(legacyWait['remainingTasks']).toBeDefined();
    expect(legacyWait['yieldAccepted']).toBeUndefined();

    // W2 rollback: ORC_EXP_STANDARD_CHECK=0 routes check task back to normal model worker (0 stdCheck calls)
    const stdCallsBeforeCW = stdCheckCalls;
    const chkTaskCW = appRollbackCW.sessionTasks.upsertTask('work_session', wsCW.id, {
      key: 'CHK-CW',
      title: 'Run typecheck under W rollback',
      objective: 'standard_check: tsc_noemit',
      roleId: 'helper',
    });
    const chkCWRes = await appRollbackCW.sessionTasks.runTask(wsCW.id, chkTaskCW.id);
    expect(chkCWRes.task.status).toBe('done');
    expect(chkCWRes.agentRef).not.toBe('standard-check');
    expect(stdCheckCalls).toBe(stdCallsBeforeCW); // standardCheckExecutor NOT called
    expect(modelWorkerCallsOnCW).toBe(1); // routed to normal model worker

    // Q1 preserved under C+W rollback: all 3 false-completion classes STILL intercepted!
    for (const fixture of FALSE_COMPLETION_BASELINE_FIXTURES) {
      const t = appRollbackCW.sessionTasks.upsertTask('work_session', wsCW.id, {
        key: fixture.taskKey,
        title: fixture.title,
        objective: `${fixture.taskKey}: ${fixture.objective}`,
        roleId: fixture.roleId,
      });
      if (fixture.targetG1TaskStatus === 'failed') {
        await expect(appRollbackCW.sessionTasks.runTask(wsCW.id, t.id)).rejects.toThrow();
      } else {
        const res = await appRollbackCW.sessionTasks.runTask(wsCW.id, t.id);
        expect(res.task.status).toBe('blocked');
      }
      const stored = appRollbackCW.store.getSessionTaskById(t.id)!;
      expect(stored.status).toBe(fixture.targetG1TaskStatus);
    }

    // Q2 preserved under C+W rollback: VerificationGateError STILL blocks premature completion!
    let cwGateErr: VerificationGateError | undefined;
    try {
      appRollbackCW.workSessions.completeWorkSession(wsCW.id, {
        verificationSummary: 'attempt close after C+W rollback with failed/blocked tasks',
      });
    } catch (err) {
      cwGateErr = err as VerificationGateError;
    }
    expect(cwGateErr).toBeInstanceOf(VerificationGateError);
    expect(cwGateErr!.blockingKeys).toContain('B0-SCENARIO-404');
    expect(cwGateErr!.blockingKeys).toContain('B0-SCENARIO-NON-FF');
    expect(cwGateErr!.blockingKeys).toContain('B0-SCENARIO-PROGRESS-ONLY');

    // G8 unified cost algorithm discipline: unrun/unpriced paid ACP samples MUST yield null, never 0
    expect(computeCostPerSuccessfulDelivery(null, 70)).toBeNull();
    expect(computeCostPerSuccessfulDelivery(undefined, 70)).toBeNull();
    expect(computeCostPerSuccessfulDelivery(0.15, 0)).toBeNull();
  });
});

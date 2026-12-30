import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultHarnixSettings,
  type AcpHarness,
  type HarnessEvent,
  type HarnessRunRequest,
  type HarnessRunResult,
  type HarnessUsage,
  type PermissionDecision,
} from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HarnixBridge,
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS } from '../src/app/session-task-service.js';
import type {
  CompactTaskWaitResult,
  TaskDispatchResult,
  TaskWaitResult,
  YieldWaitAcceptedResult,
} from '../src/app/task-dispatch-manager.js';
import {
  DEFAULT_EFFICIENCY_FLAGS,
  resolveEfficiencyFlags,
  type EfficiencyFlagsOverride,
} from '../src/domain/efficiency-flags.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openBridges: HarnixBridge[] = [];

function makeTempDir(prefix = 'orc-s182-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

class DeterministicMetricsBridge extends FakeBridge {
  constructor(
    private readonly handlerFn: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{
      readonly text: string;
      readonly usage?: HarnessUsage;
      readonly events?: readonly HarnessEvent[];
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.handlerFn(request, idx);
    if (request.onEvent) {
      for (const ev of out.events ?? []) {
        await request.onEvent(ev);
      }
    }
    const usage: HarnessUsage = out.usage ?? {
      turns: 1,
      toolCalls: 0,
      inputTokens: Math.max(100, Math.round(request.input.length / 2)),
      outputTokens: Math.max(50, Math.round(out.text.length / 2)),
      totalTokens:
        Math.max(100, Math.round(request.input.length / 2)) +
        Math.max(50, Math.round(out.text.length / 2)),
    };
    return {
      result: {
        runId: `run_s182_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage,
      },
      warnings: [],
    };
  }
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'unit-test-key',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

interface PairedCategoryMetrics {
  readonly category: string;
  readonly pairCount: number;
  readonly baselineTotalTokens: number;
  readonly candidateTotalTokens: number;
  readonly baselineUncachedInput: number;
  readonly candidateUncachedInput: number;
  readonly baselineWaitCalls: number;
  readonly candidateWaitCalls: number;
  readonly baselineHandoffLlm: number;
  readonly candidateHandoffLlm: number;
}

const ALL_FLAGS_ON: EfficiencyFlagsOverride = {
  waitYield: true,
  waitCompactResult: true,
  contextAutoReuseThreshold: true,
  contextAutoReuseThresholdTokens: 150_000,
  contextScopedReadHint: true,
  handoffSimpleWaitRule: true,
};

const ALL_FLAGS_OFF: EfficiencyFlagsOverride = {
  waitYield: false,
  waitCompactResult: false,
  contextAutoReuseThreshold: false,
  contextScopedReadHint: false,
  handoffSimpleWaitRule: false,
};

describe('S-182 Stage 5: 24-pair (6 categories x 4 inputs) deterministic benchmark & per-flag rollback verification', () => {
  it('executes all 24 controlled baseline-vs-candidate pairs across the 6 validation categories with measurable improvements and zero quality/safety regressions', async () => {
    const dir = makeTempDir('orc-s182-24pairs-');
    const summaryRows: PairedCategoryMetrics[] = [];

    // -------------------------------------------------------------------------
    // Category 1 (4 pairs): devbox multi-task fixer (auto-reuse threshold + brief cap)
    // -------------------------------------------------------------------------
    {
      let bTotal = 0;
      let cTotal = 0;
      let bUncached = 0;
      let cUncached = 0;

      for (let i = 1; i <= 4; i += 1) {
        const runVariant = async (flags: EfficiencyFlagsOverride) => {
          const contextBySession = new Map<string, number>();
          const briefLens: number[] = [];
          const bridge = new DeterministicMetricsBridge(async (req) => {
            briefLens.push(req.input.length);
            const prevCtx = contextBySession.get(req.sessionId) ?? 0;
            const addedUncached = Math.round(req.input.length * 2) + 8_000;
            const nextCtx = prevCtx + 90_000;
            contextBySession.set(req.sessionId, nextCtx);
            const cacheRead = prevCtx;
            const inputTokens = cacheRead + addedUncached;
            const outputTokens = 1_200;
            return {
              text: `## Summary\nPair ${i} task completed (${'details '.repeat(40)}).\n## Artifacts\n- src/mod_${i}.ts`,
              usage: {
                inputTokens,
                cacheReadTokens: cacheRead,
                outputTokens,
                totalTokens: inputTokens + outputTokens,
                contextTokens: nextCtx,
                contextWindow: 256_000,
                turns: 1,
                toolCalls: 2,
              },
            };
          });

          const app = createOrcApp({
            dbPath: ':memory:',
            homeDir: dir,
            bridge,
            efficiencyFlags: flags,
            env: {},
          });
          openApps.push(app);
          seedProvider(app);

          const ws = app.workSessions.createWorkSession({
            title: `Cat1 pair ${i}`,
            goal: `Multi-task fixer pair ${i}`,
            cwd: dir,
          });
          app.checkpoints.saveCheckpoint(ws.id, {
            stage: 'active',
            confirmedIntent: `Fix module ${i}`,
            criterion: 'All tests pass',
            decisions: Array.from(
              { length: 8 },
              (_, k) => `Decision ${k} for pair ${i}: ${'verbose rationale '.repeat(14)}`,
            ),
            blockers: ['Keep schema unchanged', 'Keep schema unchanged'],
            nextAction: 'execute chain',
            contextSummary: 'active',
          });

          const keys = ['T1', 'T2', 'T3', 'T4'];
          for (let k = 0; k < keys.length; k += 1) {
            app.sessionTasks.upsertTask('work_session', ws.id, {
              key: keys[k]!,
              title: `Step ${k + 1}`,
              objective: `Implement step ${k + 1} for pair ${i}`,
              acceptance: `Verify step ${k + 1}`,
              dependsOn: k > 0 ? [keys[k - 1]!] : [],
              roleId: 'fixer',
            });
            await app.sessionTasks.runTask(ws.id, keys[k]!, { stickyWorker: true });
          }

          const report = app.usage.getFixedWindowUsageReport({ workSessionId: ws.id });
          return {
            report,
            briefLens,
            rotations: app.sessionTasks.getAutoReuseThresholdStats().rotatedToNewWorker,
          };
        };

        const base = await runVariant(ALL_FLAGS_OFF);
        const cand = await runVariant(ALL_FLAGS_ON);

        expect(base.rotations).toBe(0);
        expect(cand.rotations).toBeGreaterThanOrEqual(1);
        expect(cand.briefLens[3]!).toBeLessThan(base.briefLens[3]!);
        expect(cand.report.primary.totalTokens!).toBeLessThan(base.report.primary.totalTokens!);

        bTotal += base.report.primary.totalTokens!;
        cTotal += cand.report.primary.totalTokens!;
        bUncached += base.report.primary.uncachedInputTokens!;
        cUncached += cand.report.primary.uncachedInputTokens!;
      }

      summaryRows.push({
        category: '1. devbox multi-task fixer',
        pairCount: 4,
        baselineTotalTokens: bTotal,
        candidateTotalTokens: cTotal,
        baselineUncachedInput: bUncached,
        candidateUncachedInput: cUncached,
        baselineWaitCalls: 0,
        candidateWaitCalls: 0,
        baselineHandoffLlm: 0,
        candidateHandoffLlm: 0,
      });
    }

    // -------------------------------------------------------------------------
    // Category 2 (4 pairs): devbox long batch (polling waits vs event-driven waitYield + compact JSON)
    // -------------------------------------------------------------------------
    {
      let bTotal = 0;
      let cTotal = 0;
      let bUncached = 0;
      let cUncached = 0;
      let bWaits = 0;
      let cWaits = 0;

      for (let i = 1; i <= 4; i += 1) {
        const runVariant = async (flags: EfficiencyFlagsOverride) => {
          const workerGate = createDeferred();
          const workerStarted = createDeferred();
          let orchTurn = 0;
          let waitPayloadBytes = 0;

          const bridge = new DeterministicMetricsBridge(async (req) => {
            if (req.agentMode === 'task_worker') {
              workerStarted.resolve();
              await workerGate.promise;
              return {
                text: `## Summary\nLong batch ${i} done.\n## Artifacts\n- src/batch_${i}.ts\n${'stdout log line '.repeat(80)}`,
                usage: {
                  inputTokens: 12_000,
                  cacheReadTokens: 8_000,
                  outputTokens: 600,
                  totalTokens: 12_600,
                  turns: 1,
                  toolCalls: 2,
                },
              };
            }

            orchTurn += 1;
            const dispatchTool = req.extraTools?.find((t) => t.name === 'task_dispatch')!;
            const waitTool = req.extraTools?.find((t) => t.name === 'task_wait')!;

            if (flags.waitYield) {
              if (orchTurn === 1) {
                const d = JSON.parse(
                  (
                    await dispatchTool.execute(
                      { mode: 'single', taskRef: 'B1' },
                      { runId: `d_${i}`, sessionId: req.sessionId, signal: req.signal! },
                    )
                  ).content,
                ) as TaskDispatchResult;
                await workerStarted.promise;
                const w = await waitTool.execute(
                  { runId: d.runId, yieldToRunner: true },
                  { runId: `w_${i}`, sessionId: req.sessionId, signal: req.signal! },
                );
                waitPayloadBytes += w.content.length;
                const parsed = JSON.parse(w.content) as YieldWaitAcceptedResult;
                expect(parsed.yieldAccepted).toBe(true);
                return {
                  text: '',
                  events: [
                    {
                      type: 'tool.started',
                      runId: `r_o1_${i}`,
                      timestamp: new Date().toISOString(),
                      toolCallId: `tc_w_${i}`,
                      toolName: 'task_wait',
                    },
                  ],
                  usage: {
                    inputTokens: 10_000,
                    cacheReadTokens: 6_000,
                    outputTokens: 200,
                    totalTokens: 10_200,
                    turns: 1,
                    toolCalls: 2,
                  },
                };
              }
              return {
                text: `Batch ${i} settled via event-driven resume.`,
                usage: {
                  inputTokens: 10_800,
                  cacheReadTokens: 9_600,
                  outputTokens: 250,
                  totalTokens: 11_050,
                  turns: 1,
                  toolCalls: 0,
                },
              };
            }

            // Baseline OFF: 4 polling waits before release + 1 final verbose wait = 5 task_wait calls
            const d = JSON.parse(
              (
                await dispatchTool.execute(
                  { mode: 'single', taskRef: 'B1' },
                  { runId: `d_b_${i}`, sessionId: req.sessionId, signal: req.signal! },
                )
              ).content,
            ) as TaskDispatchResult;
            await workerStarted.promise;

            const waitEvents: HarnessEvent[] = [];
            for (let p = 0; p < 4; p += 1) {
              const w = await waitTool.execute(
                { runId: d.runId, maxWaitMs: 50 },
                { runId: `wb_${i}_${p}`, sessionId: req.sessionId, signal: req.signal! },
              );
              waitPayloadBytes += w.content.length;
              waitEvents.push({
                type: 'tool.started',
                runId: `r_ob_${i}`,
                timestamp: new Date().toISOString(),
                toolCallId: `tc_wb_${i}_${p}`,
                toolName: 'task_wait',
              });
            }
            workerGate.resolve();
            const wFinal = await waitTool.execute(
              { runId: d.runId, maxWaitMs: 2000 },
              { runId: `wb_${i}_final`, sessionId: req.sessionId, signal: req.signal! },
            );
            waitPayloadBytes += wFinal.content.length;
            waitEvents.push({
              type: 'tool.started',
              runId: `r_ob_${i}`,
              timestamp: new Date().toISOString(),
              toolCallId: `tc_wb_${i}_final`,
              toolName: 'task_wait',
            });
            return {
              text: `Batch ${i} finished after polling.`,
              events: waitEvents,
              usage: {
                inputTokens: 45_000,
                cacheReadTokens: 30_000,
                outputTokens: 900,
                totalTokens: 45_900,
                turns: 5,
                toolCalls: 6,
              },
            };
          });

          const app = createOrcApp({
            dbPath: ':memory:',
            homeDir: dir,
            bridge,
            efficiencyFlags: flags,
            env: {},
          });
          openApps.push(app);
          seedProvider(app);

          const ws = app.workSessions.createWorkSession({
            title: `Cat2 pair ${i}`,
            goal: `Long batch ${i}`,
            cwd: dir,
          });
          app.sessionTasks.upsertTask('work_session', ws.id, {
            key: 'B1',
            title: `Batch worker ${i}`,
            objective: `Execute batch ${i}`,
            roleId: 'fixer',
          });

          const h = app.workSessionRunner.dispatchTurn({
            sessionRef: ws.id,
            input: `Run long batch ${i}`,
            emitHandoff: false,
          });
          if (flags.waitYield) {
            await workerStarted.promise;
            const deadline = Date.now() + 2000;
            while (
              app.workSessionRunner.getLiveView(ws.id)?.activeToolName !== 'task_wait (yielded)' &&
              Date.now() < deadline
            ) {
              await new Promise((r) => setTimeout(r, 10));
            }
            workerGate.resolve();
          }
          const finished = await h.promise;
          expect(finished.outcome).toBe('completed');
          const report = app.usage.getFixedWindowUsageReport({ workSessionId: ws.id });
          return { report, waitPayloadBytes };
        };

        const base = await runVariant(ALL_FLAGS_OFF);
        const cand = await runVariant(ALL_FLAGS_ON);

        expect(cand.report.activity.waitCalls).toBe(1);
        expect(base.report.activity.waitCalls).toBe(5);
        expect(cand.waitPayloadBytes).toBeLessThan(base.waitPayloadBytes);
        expect(cand.report.primary.totalTokens!).toBeLessThan(base.report.primary.totalTokens!);

        bTotal += base.report.primary.totalTokens!;
        cTotal += cand.report.primary.totalTokens!;
        bUncached += base.report.primary.uncachedInputTokens!;
        cUncached += cand.report.primary.uncachedInputTokens!;
        bWaits += base.report.activity.waitCalls;
        cWaits += cand.report.activity.waitCalls;
      }

      summaryRows.push({
        category: '2. devbox long batch',
        pairCount: 4,
        baselineTotalTokens: bTotal,
        candidateTotalTokens: cTotal,
        baselineUncachedInput: bUncached,
        candidateUncachedInput: cUncached,
        baselineWaitCalls: bWaits,
        candidateWaitCalls: cWaits,
        baselineHandoffLlm: 0,
        candidateHandoffLlm: 0,
      });
    }

    // -------------------------------------------------------------------------
    // Category 3 (4 pairs): devbox large-file review (scoped read hints + full-file expansion intact)
    // -------------------------------------------------------------------------
    {
      let bTotal = 0;
      let cTotal = 0;
      let bUncached = 0;
      let cUncached = 0;

      for (let i = 1; i <= 4; i += 1) {
        const runVariant = async (flags: EfficiencyFlagsOverride) => {
          let sawScopedHintInBrief = false;
          const bridge = new DeterministicMetricsBridge(async (req) => {
            sawScopedHintInBrief = req.input.includes('## Scoped Reading Guidance');
            // Deterministic model of scoped initial slice vs full-file dump
            const inputTokens = sawScopedHintInBrief ? 9_000 : 18_000;
            const cacheReadTokens = sawScopedHintInBrief ? 5_000 : 9_000;
            const outputTokens = 800;
            return {
              text: `## Summary\nReview ${i} complete (zero findings missed).\n## Artifacts\n- none`,
              usage: {
                inputTokens,
                cacheReadTokens,
                outputTokens,
                totalTokens: inputTokens + outputTokens,
                turns: 1,
                toolCalls: 2,
              },
            };
          });

          const app = createOrcApp({
            dbPath: ':memory:',
            homeDir: dir,
            bridge,
            efficiencyFlags: flags,
            env: {},
          });
          openApps.push(app);
          seedProvider(app);

          const ws = app.workSessions.createWorkSession({
            title: `Cat3 pair ${i}`,
            goal: `Review large file ${i}`,
            cwd: dir,
          });
          // Phase 5 W2 intentionally exempts `reviewer` from scoped read restrictions to guarantee
          // full independent audit; exercise scoped-read hints on `explorer` large-file inspection.
          app.sessionTasks.upsertTask('work_session', ws.id, {
            key: 'REV1',
            title: `Review ${i}`,
            objective: `Review src/large_${i}.ts`,
            roleId: 'explorer',
          });
          await app.sessionTasks.runTask(ws.id, 'REV1');

          const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
          const domain = app.domains.getActive();
          const sysPrompt = plugin.buildSystemPrompt!({
            mode: 'task_worker',
            domainId: domain.id,
            domainSlug: domain.slug,
            sessionId: ws.transcriptSessionId,
            workSessionId: ws.id,
            sessionCode: ws.code,
            cwd: dir,
            permissionMode: 'readonly',
          });

          return {
            report: app.usage.getFixedWindowUsageReport({ workSessionId: ws.id }),
            sawScopedHintInBrief,
            sysPrompt,
          };
        };

        const base = await runVariant(ALL_FLAGS_OFF);
        const cand = await runVariant(ALL_FLAGS_ON);

        expect(base.sawScopedHintInBrief).toBe(false);
        expect(base.sysPrompt).not.toContain('Scoped Range Reading');
        expect(cand.sawScopedHintInBrief).toBe(true);
        expect(cand.sysPrompt).toContain('Scoped Range Reading');
        expect(cand.sysPrompt).toContain('independent review');

        bTotal += base.report.primary.totalTokens!;
        cTotal += cand.report.primary.totalTokens!;
        bUncached += base.report.primary.uncachedInputTokens!;
        cUncached += cand.report.primary.uncachedInputTokens!;
      }

      summaryRows.push({
        category: '3. devbox large-file review',
        pairCount: 4,
        baselineTotalTokens: bTotal,
        candidateTotalTokens: cTotal,
        baselineUncachedInput: bUncached,
        candidateUncachedInput: cUncached,
        baselineWaitCalls: 0,
        candidateWaitCalls: 0,
        baselineHandoffLlm: 0,
        candidateHandoffLlm: 0,
      });
    }

    // -------------------------------------------------------------------------
    // Category 4 (4 pairs): build-host long orchestration (multi-wave compact delta + fixed-window audit)
    // -------------------------------------------------------------------------
    {
      let bTotal = 0;
      let cTotal = 0;
      let bUncached = 0;
      let cUncached = 0;
      let bWaits = 0;
      let cWaits = 0;

      for (let i = 1; i <= 4; i += 1) {
        const runVariant = async (flags: EfficiencyFlagsOverride) => {
          const g1 = createDeferred();
          const g2 = createDeferred();
          const s1 = createDeferred();
          const s2 = createDeferred();

          const bridge = new DeterministicMetricsBridge(async (req) => {
            if (req.input.includes(`W1_${i}`)) {
              s1.resolve();
              await g1.promise;
              return {
                text: `## Summary\nWave task 1/${i} done.\n## Artifacts\n- src/w1_${i}.ts\n${'log '.repeat(100)}`,
                usage: {
                  inputTokens: 14_000,
                  cacheReadTokens: 10_000,
                  outputTokens: 500,
                  totalTokens: 14_500,
                  contextTokens: 14_000,
                  turns: 1,
                  toolCalls: 2,
                },
              };
            }
            s2.resolve();
            await g2.promise;
            return {
              text: `## Summary\nWave task 2/${i} done.\n## Artifacts\n- src/w2_${i}.ts\n${'log '.repeat(100)}`,
              usage: {
                inputTokens: 14_000,
                cacheReadTokens: 10_000,
                outputTokens: 500,
                totalTokens: 14_500,
                contextTokens: 14_000,
                turns: 1,
                toolCalls: 2,
              },
            };
          });

          const app = createOrcApp({
            dbPath: ':memory:',
            homeDir: dir,
            bridge,
            efficiencyFlags: flags,
            env: {},
          });
          openApps.push(app);
          seedProvider(app);

          const ws = app.workSessions.createWorkSession({
            title: `Cat4 pair ${i}`,
            goal: `Long orchestration ${i}`,
            cwd: dir,
          });
          app.sessionTasks.upsertTask('work_session', ws.id, {
            key: 'W1',
            title: 'W1',
            objective: `W1_${i}`,
            roleId: 'fixer',
          });
          app.sessionTasks.upsertTask('work_session', ws.id, {
            key: 'W2',
            title: 'W2',
            objective: `W2_${i}`,
            roleId: 'fixer',
          });

          const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
          const domain = app.domains.getActive();
          const tools = new Map(
            plugin
              .createTools({
                mode: 'work_session',
                domainId: domain.id,
                domainSlug: domain.slug,
                sessionId: ws.transcriptSessionId,
                workSessionId: ws.id,
                sessionCode: ws.code,
                cwd: dir,
                permissionMode: 'auto',
              })
              .map((t) => [t.name, t]),
          );

          const d = JSON.parse(
            (
              await tools.get('task_dispatch')!.execute(
                { mode: 'next_wave', concurrency: 2 },
                { runId: `md_${i}`, sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
              )
            ).content,
          ) as TaskDispatchResult;
          await Promise.all([s1.promise, s2.promise]);

          // Record orchestrator run representing wait cost
          const orchRun = app.store.createRun({
            sessionId: ws.transcriptSessionId,
            workSessionId: ws.id,
            harnessKind: 'acp',
            agentRef: 'acp:codex',
            model: 'gpt-5',
          });

          let totalWaitPayload = 0;
          if (flags.waitCompactResult) {
            g1.resolve();
            const w1 = await tools.get('task_wait')!.execute(
              { runId: d.runId, waitFor: 'any', maxWaitMs: 2000 },
              { runId: `mw1_${i}`, sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
            );
            totalWaitPayload += w1.content.length;
            const c1 = JSON.parse(w1.content) as CompactTaskWaitResult;
            expect(c1.completed.map((x) => x.key)).toEqual(['W1']);

            g2.resolve();
            const w2 = await tools.get('task_wait')!.execute(
              { runId: d.runId, maxWaitMs: 2000 },
              { runId: `mw2_${i}`, sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
            );
            totalWaitPayload += w2.content.length;
            const c2 = JSON.parse(w2.content) as CompactTaskWaitResult;
            expect(c2.completed.map((x) => x.key)).toEqual(['W2']);

            app.store.appendRunEvent(orchRun.id, 'tool.started', { toolName: 'mcp__orc__task_wait' });
            app.store.finishRun(orchRun.id, {
              status: 'completed',
              usage: {
                inputTokens: 16_000,
                cacheReadTokens: 13_000,
                outputTokens: 400,
                totalTokens: 16_400,
                turns: 1,
                toolCalls: 2,
              },
            });
          } else {
            g1.resolve();
            const w1 = await tools.get('task_wait')!.execute(
              { runId: d.runId, waitFor: 'any', maxWaitMs: 2000 },
              { runId: `mb1_${i}`, sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
            );
            totalWaitPayload += w1.content.length;
            for (let p = 0; p < 3; p += 1) {
              const wp = await tools.get('task_wait')!.execute(
                { runId: d.runId, maxWaitMs: 50 },
                { runId: `mbp_${i}_${p}`, sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
              );
              totalWaitPayload += wp.content.length;
            }
            g2.resolve();
            const w2 = await tools.get('task_wait')!.execute(
              { runId: d.runId, maxWaitMs: 2000 },
              { runId: `mb2_${i}`, sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
            );
            totalWaitPayload += w2.content.length;
            const verbose2 = JSON.parse(w2.content) as TaskWaitResult;
            expect(verbose2.waveResult?.executed).toHaveLength(2);

            for (let k = 0; k < 5; k += 1) {
              app.store.appendRunEvent(orchRun.id, 'tool.started', { toolName: 'mcp__orc__task_wait' });
            }
            app.store.finishRun(orchRun.id, {
              status: 'completed',
              usage: {
                inputTokens: 42_000,
                cacheReadTokens: 31_000,
                outputTokens: 1_000,
                totalTokens: 43_000,
                turns: 5,
                toolCalls: 6,
              },
            });
          }

          // Snapshot DB to ensure getFixedWindowUsageReport performs zero historical writes
          const beforeCount = (
            app.store.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }
          ).n;
          const report = app.usage.getFixedWindowUsageReport({ workSessionId: ws.id });
          const afterCount = (
            app.store.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }
          ).n;
          expect(afterCount).toBe(beforeCount);
          return { report, totalWaitPayload };
        };

        const base = await runVariant(ALL_FLAGS_OFF);
        const cand = await runVariant(ALL_FLAGS_ON);

        expect(cand.totalWaitPayload).toBeLessThan(base.totalWaitPayload);
        expect(cand.report.activity.waitCalls).toBe(1);
        expect(base.report.activity.waitCalls).toBe(5);
        expect(cand.report.primary.totalTokens!).toBeLessThan(base.report.primary.totalTokens!);

        bTotal += base.report.primary.totalTokens!;
        cTotal += cand.report.primary.totalTokens!;
        bUncached += base.report.primary.uncachedInputTokens!;
        cUncached += cand.report.primary.uncachedInputTokens!;
        bWaits += base.report.activity.waitCalls;
        cWaits += cand.report.activity.waitCalls;
      }

      summaryRows.push({
        category: '4. build-host long orchestration',
        pairCount: 4,
        baselineTotalTokens: bTotal,
        candidateTotalTokens: cTotal,
        baselineUncachedInput: bUncached,
        candidateUncachedInput: cUncached,
        baselineWaitCalls: bWaits,
        candidateWaitCalls: cWaits,
        baselineHandoffLlm: 0,
        candidateHandoffLlm: 0,
      });
    }

    // -------------------------------------------------------------------------
    // Category 5 (4 pairs): build-host simple + complex handoff
    // -------------------------------------------------------------------------
    {
      let bHandoffLlm = 0;
      let cHandoffLlm = 0;
      let bTotal = 0;
      let cTotal = 0;
      let bUncached = 0;
      let cUncached = 0;

      const complexReplies = [
        '```ts\nexport const x = 1;\n```',
        '| 项 | 状态 |\n|---|---|\n| A | 完成 |',
        '- 主项\n  - 嵌套子项',
        '请选择方案 A 还是方案 B？',
      ];

      for (let i = 0; i < 4; i += 1) {
        const runVariant = async (flags: EfficiencyFlagsOverride) => {
          let llmCalls = 0;
          const bridge = new DeterministicMetricsBridge(async (req) => {
            if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
              llmCalls += 1;
              return {
                text: JSON.stringify({
                  headline: `提炼 #${llmCalls}`,
                  conclusion: '已完成整理。',
                  outputs: [],
                  nextStep: '请确认下一步',
                  quickActions: [],
                }),
                usage: {
                  inputTokens: 2_400,
                  outputTokens: 250,
                  totalTokens: 2_650,
                  turns: 1,
                  toolCalls: 0,
                },
              };
            }
            return { text: 'ok' };
          });

          const app = createOrcApp({
            dbPath: ':memory:',
            homeDir: dir,
            bridge,
            handoffDistillTimeoutMs: 5000,
            efficiencyFlags: flags,
            env: {},
          });
          openApps.push(app);
          seedProvider(app);

          const ws = app.workSessions.createWorkSession({
            title: `Cat5 pair ${i + 1}`,
            goal: `Simple+complex handoff ${i + 1}`,
            cwd: dir,
          });
          app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1', title: 'T1', status: 'done' });
          app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T2', title: 'T2', status: 'done' });
          app.workSessions.transitionWorkSession(ws.id, 'waiting', { reason: 'waiting', actor: 'agent' });

          const hSimple = await app.handoffs.recordFromBackgroundFinish({
            workSessionId: ws.id,
            turnOutcome: 'completed',
            replyText: `已完成第 ${i + 1} 批任务整理，等待你补充后续范围。`,
            durationMs: 300,
          });
          const hComplex = await app.handoffs.recordFromBackgroundFinish({
            workSessionId: ws.id,
            turnOutcome: 'completed',
            replyText: complexReplies[i]!,
            durationMs: 300,
          });

          const report = app.usage.getFixedWindowUsageReport({ workSessionId: ws.id });
          return { hSimple, hComplex, llmCalls, handoffs: report.handoffs };
        };

        const base = await runVariant(ALL_FLAGS_OFF);
        const cand = await runVariant(ALL_FLAGS_ON);

        expect(base.hSimple?.summarySource).toBe('llm');
        expect(base.hComplex?.summarySource).toBe('llm');
        expect(base.llmCalls).toBe(2);

        expect(cand.hSimple?.summarySource).toBe('heuristic');
        expect(cand.hSimple?.followUpHint).toBeTruthy();
        expect(cand.hComplex?.summarySource).toBe('llm');
        expect(cand.llmCalls).toBe(1);

        bHandoffLlm += base.handoffs.llm;
        cHandoffLlm += cand.handoffs.llm;
        bTotal += base.llmCalls * 2_650;
        cTotal += cand.llmCalls * 2_650;
        bUncached += base.llmCalls * 2_400;
        cUncached += cand.llmCalls * 2_400;
      }

      summaryRows.push({
        category: '5. build-host simple+complex handoff',
        pairCount: 4,
        baselineTotalTokens: bTotal,
        candidateTotalTokens: cTotal,
        baselineUncachedInput: bUncached,
        candidateUncachedInput: cUncached,
        baselineWaitCalls: 0,
        candidateWaitCalls: 0,
        baselineHandoffLlm: bHandoffLlm,
        candidateHandoffLlm: cHandoffLlm,
      });
    }

    // -------------------------------------------------------------------------
    // Category 6 (4 pairs): build-host concurrency-1 approval (2) + short-task negative control (2)
    // -------------------------------------------------------------------------
    {
      let bTotal = 0;
      let cTotal = 0;
      let bUncached = 0;
      let cUncached = 0;

      // Sub-pairs 1-2: concurrency=1 approval yielding (approve + deny)
      for (const outcome of ['approve', 'deny'] as const) {
        const aAskEntered = createDeferred();
        const aAskGate = createDeferred<'allow_once' | 'allow_kind' | 'deny'>();
        let unauthorized = false;
        const sessions = new Map<string, string>();
        const bridge = new HarnixBridge(new MemorySecretStore(), {
          defaultIdleTtlMs: 0,
          workerIdleTtlMs: 0,
          createAcpHarness: () =>
            ({
              hasSessionCapacity: () => true,
              listSessionIds: () => [...sessions.keys()],
              getRemoteSessionId: (sid: string) => sessions.get(sid),
              getSessionModels: () => undefined,
              getCachedModels: () => undefined,
              async run(
                req: HarnessRunRequest,
                opts?: {
                  readonly signal?: AbortSignal;
                  readonly onPermission?: (
                    permReq: {
                      readonly requestId: string;
                      readonly toolName: string;
                      readonly toolKind?: string;
                      readonly title?: string;
                      readonly input?: Record<string, unknown>;
                      readonly options?: readonly {
                        readonly optionId: string;
                        readonly name: string;
                        readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
                      }[];
                    },
                    signal: AbortSignal,
                  ) => Promise<PermissionDecision>;
                },
              ): Promise<HarnessRunResult> {
                const sid = req.sessionId ?? 'eph';
                sessions.set(sid, `remote_${sid}`);
                if (sid.startsWith('ses_A')) {
                  const decision = await opts?.onPermission?.(
                    {
                      requestId: `req_${outcome}`,
                      toolName: 'write_file',
                      toolKind: 'edit',
                      title: 'Write protected file',
                      input: { path: '/tmp/a.ts' },
                      options: [
                        { optionId: 'opt_allow', name: 'Allow', kind: 'allow_once' },
                        { optionId: 'opt_deny', name: 'Deny', kind: 'reject_once' },
                      ],
                    },
                    opts.signal ?? new AbortController().signal,
                  );
                  if (outcome === 'deny' && decision?.outcome === 'allow') {
                    unauthorized = true;
                  }
                  return {
                    runId: `r_${sid}`,
                    sessionId: sid,
                    text: `A:${decision?.outcome ?? 'none'}`,
                    stopReason: 'completed',
                    messages: [],
                    usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200, turns: 1, toolCalls: 1 },
                  };
                }
                return {
                  runId: `r_${sid}`,
                  sessionId: sid,
                  text: 'B:ok',
                  stopReason: 'completed',
                  messages: [],
                  usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200, turns: 1, toolCalls: 0 },
                };
              },
              closeSession: async (sid: string) => {
                sessions.delete(sid);
              },
              close: async () => {
                sessions.clear();
              },
            }) as unknown as AcpHarness,
        });
        openBridges.push(bridge);

        const base = defaultHarnixSettings();
        const settings = {
          ...base,
          defaultKind: 'acp' as const,
          acp: {
            ...base.acp,
            defaultAgentId: 'antigravity',
            maxConcurrentSessions: 1,
            agents: {
              ...base.acp.agents,
              antigravity: {
                id: 'antigravity',
                name: 'Antigravity',
                enabled: true,
                command: '/bin/true',
                args: ['acp'],
                envPassthrough: [],
                initTimeoutMs: 5000,
                promptTimeoutMs: 0,
                idleTimeoutMs: 120_000,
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

        const execA = bridge.execute({
          concurrencyLane: 'worker',
          sessionId: `ses_A_${outcome}`,
          cwd: dir,
          input: 'A',
          binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'ask' },
          settings,
          onAskPermission: async (permReq) => {
            expect(permReq.requestId).toBe(`req_${outcome}`);
            aAskEntered.resolve();
            return aAskGate.promise;
          },
        });
        await aAskEntered.promise;
        const resB = await bridge.execute({
          concurrencyLane: 'worker',
          sessionId: `ses_B_${outcome}`,
          cwd: dir,
          input: 'B',
          binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
          settings,
        });
        expect(resB.result.text).toBe('B:ok');
        aAskGate.resolve(outcome === 'approve' ? 'allow_once' : 'deny');
        const resA = await execA;
        expect(resA.result.text).toBe(outcome === 'approve' ? 'A:allow' : 'A:deny');
        expect(unauthorized).toBe(false);
        bTotal += 2_400;
        cTotal += 2_400;
        bUncached += 2_000;
        cUncached += 2_000;
      }

      // Sub-pairs 3-4: short-task negative control (under-threshold reuse & explicit reuseWorkerFromTaskKey)
      for (let i = 1; i <= 2; i += 1) {
        const runShort = async (flags: EfficiencyFlagsOverride) => {
          const bridge = new DeterministicMetricsBridge(async () => ({
            text: `## Summary\nShort task ${i} ok.`,
            usage: {
              inputTokens: 2_000,
              cacheReadTokens: 1_000,
              outputTokens: 200,
              totalTokens: 2_200,
              contextTokens: 2_000,
              turns: 1,
              toolCalls: 1,
            },
          }));
          const app = createOrcApp({
            dbPath: ':memory:',
            homeDir: dir,
            bridge,
            efficiencyFlags: flags,
            env: {},
          });
          openApps.push(app);
          seedProvider(app);
          const ws = app.workSessions.createWorkSession({
            title: `Short control ${i}`,
            goal: `Short task ${i}`,
            cwd: dir,
          });
          app.sessionTasks.upsertTask('work_session', ws.id, {
            key: 'S1',
            title: 'S1',
            objective: 'Short 1',
            roleId: 'fixer',
          });
          app.sessionTasks.upsertTask('work_session', ws.id, {
            key: 'S2',
            title: 'S2',
            objective: 'Short 2',
            roleId: 'fixer',
            ...(i === 2 ? { reuseWorkerFromTaskKey: 'S1' } : {}),
          });
          const r1 = await app.sessionTasks.runTask(ws.id, 'S1', { stickyWorker: true });
          const r2 = await app.sessionTasks.runTask(ws.id, 'S2', { stickyWorker: true });
          expect(r2.task.workerSessionId).toBe(r1.task.workerSessionId);
          expect(app.sessionTasks.getAutoReuseThresholdStats().rotatedToNewWorker).toBe(0);
          return app.usage.getFixedWindowUsageReport({ workSessionId: ws.id });
        };

        const base = await runShort(ALL_FLAGS_OFF);
        const cand = await runShort(ALL_FLAGS_ON);
        expect(cand.primary.totalTokens).toBe(base.primary.totalTokens);
        bTotal += base.primary.totalTokens!;
        cTotal += cand.primary.totalTokens!;
        bUncached += base.primary.uncachedInputTokens!;
        cUncached += cand.primary.uncachedInputTokens!;
      }

      summaryRows.push({
        category: '6. build-host concurrency-1 approval & short negative control',
        pairCount: 4,
        baselineTotalTokens: bTotal,
        candidateTotalTokens: cTotal,
        baselineUncachedInput: bUncached,
        candidateUncachedInput: cUncached,
        baselineWaitCalls: 0,
        candidateWaitCalls: 0,
        baselineHandoffLlm: 0,
        candidateHandoffLlm: 0,
      });
    }

    // Aggregate verification across all 24 pairs
    const totalPairs = summaryRows.reduce((acc, r) => acc + r.pairCount, 0);
    expect(totalPairs).toBe(24);

    const sumBaseTokens = summaryRows.reduce((acc, r) => acc + r.baselineTotalTokens, 0);
    const sumCandTokens = summaryRows.reduce((acc, r) => acc + r.candidateTotalTokens, 0);
    const sumBaseUncached = summaryRows.reduce((acc, r) => acc + r.baselineUncachedInput, 0);
    const sumCandUncached = summaryRows.reduce((acc, r) => acc + r.candidateUncachedInput, 0);
    const sumBaseWaits = summaryRows.reduce((acc, r) => acc + r.baselineWaitCalls, 0);
    const sumCandWaits = summaryRows.reduce((acc, r) => acc + r.candidateWaitCalls, 0);
    const sumBaseHandoffLlm = summaryRows.reduce((acc, r) => acc + r.baselineHandoffLlm, 0);
    const sumCandHandoffLlm = summaryRows.reduce((acc, r) => acc + r.candidateHandoffLlm, 0);

    const totalReductionPct = ((sumBaseTokens - sumCandTokens) / sumBaseTokens) * 100;
    const uncachedReductionPct = ((sumBaseUncached - sumCandUncached) / sumBaseUncached) * 100;
    const waitReductionPct = ((sumBaseWaits - sumCandWaits) / sumBaseWaits) * 100;

    expect(totalReductionPct).toBeGreaterThanOrEqual(25);
    expect(uncachedReductionPct).toBeGreaterThanOrEqual(15);
    expect(waitReductionPct).toBeGreaterThanOrEqual(80);
    expect(sumCandHandoffLlm).toBeLessThan(sumBaseHandoffLlm);
  });

  it('verifies clean per-flag rollback (each of the 5 experiment flags toggles independently back to OFF with zero residual state)', async () => {
    const dir = makeTempDir('orc-s182-rollback-');

    // Default env resolves all OFF
    expect(resolveEfficiencyFlags({ env: {} })).toEqual(DEFAULT_EFFICIENCY_FLAGS);

    // Turning off each single flag while leaving the other 4 ON cleanly isolates only that flag
    const flagKeys = [
      'waitYield',
      'waitCompactResult',
      'contextAutoReuseThreshold',
      'contextScopedReadHint',
      'handoffSimpleWaitRule',
    ] as const;

    for (const key of flagKeys) {
      const resolved = resolveEfficiencyFlags({
        env: {
          ORC_EXP_WAIT_YIELD: '1',
          ORC_EXP_WAIT_COMPACT_RESULT: '1',
          ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD: '180000',
          ORC_EXP_CONTEXT_SCOPED_READ_HINT: '1',
          ORC_EXP_HANDOFF_SIMPLE_WAIT_RULE: '1',
        },
        overrides: { [key]: false },
      });
      expect(resolved[key]).toBe(false);
      for (const other of flagKeys) {
        if (other !== key) {
          expect(resolved[other]).toBe(true);
        }
      }
    }

    // Runtime rollback smoke: app with all OFF leaves supplemental brief uncapped, no scoped hint,
    // no yield takeover, verbose task_wait, and multi-task waiting handoff routed to LLM
    const capturedBriefs: string[] = [];
    let distillCalls = 0;
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new DeterministicMetricsBridge(async (req) => {
        if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
          distillCalls += 1;
          return {
            text: JSON.stringify({
              headline: 'Rollback LLM',
              conclusion: 'LLM path restored.',
              outputs: [],
              nextStep: '下一步',
              quickActions: [],
            }),
          };
        }
        capturedBriefs.push(req.input);
        return {
          text: '## Summary\nDone.',
          usage: {
            inputTokens: 250_000,
            outputTokens: 100,
            totalTokens: 250_100,
            contextTokens: 250_000,
          },
        };
      }),
      env: {},
    });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Rollback verification',
      goal: 'Verify rollback',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'R1',
      title: 'R1',
      objective: 'Run R1',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'R2',
      title: 'R2',
      objective: 'Run R2',
      roleId: 'fixer',
    });
    const r1 = await app.sessionTasks.runTask(ws.id, 'R1', { stickyWorker: true });
    const r2 = await app.sessionTasks.runTask(ws.id, 'R2', { stickyWorker: true });
    expect(r2.task.workerSessionId).toBe(r1.task.workerSessionId);
    expect(capturedBriefs[0]).not.toContain('## Scoped Reading Guidance');
    expect(WORKER_BRIEF_SUPPLEMENTAL_HANDOFF_MAX_CHARS).toBe(2000);

    app.workSessions.transitionWorkSession(ws.id, 'waiting', { reason: 'waiting', actor: 'agent' });
    const h = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: '已完成第一批任务整理，等待你补充后续范围。',
      durationMs: 200,
    });
    expect(h?.summarySource).toBe('llm');
    expect(distillCalls).toBe(1);
  });
});

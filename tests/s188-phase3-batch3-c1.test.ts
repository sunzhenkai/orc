import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessUsage } from 'harnix';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  compareContextReuseStrategies,
  selectWorkerContextStrategy,
} from '../src/domain/context-reuse-selector.js';
import { resolveSmartContextReuseEnabled } from '../src/domain/efficiency-flags.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s188-c1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

class UsageC1Bridge extends FakeBridge {
  constructor(
    private readonly handlerFn: (
      req: ExecuteAgentRequest,
      idx: number,
    ) => Promise<{ readonly text: string; readonly usage?: HarnessUsage }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.handlerFn(request, idx);
    return {
      result: {
        runId: `run_c1_${idx}`,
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
          inputTokens: 8_000,
          outputTokens: 600,
          totalTokens: 8_600,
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

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 3 C1: smart worker context reuse selection', () => {
  it('ranks candidates by direct dependency and file overlap over MRU for long-task warm reuse and compares strategies', async () => {
    const dir = await makeTempDir('orc-s188-c1-rank-');
    const authFile = path.join(dir, 'src/auth/token.ts');
    const uiFile = path.join(dir, 'src/ui/sidebar.ts');
    const billFile = path.join(dir, 'src/billing/invoice.ts');
    await fs.mkdir(path.dirname(authFile), { recursive: true });
    await fs.mkdir(path.dirname(uiFile), { recursive: true });
    await fs.mkdir(path.dirname(billFile), { recursive: true });
    await fs.writeFile(authFile, 'export const verify = () => true;\n', 'utf8');
    await fs.writeFile(uiFile, 'export const sidebar = () => null;\n', 'utf8');
    await fs.writeFile(billFile, 'export const invoice = () => 1;\n', 'utf8');

    const bridge = new UsageC1Bridge(async (req) => {
      const key = taskKeyFromPrompt(req.input);
      if (key === 'AUTH_IMPL') {
        return {
          text: '## Summary\nImplemented token check.\n## Artifacts\n- src/auth/token.ts:L1-L1',
          usage: {
            inputTokens: 55_000,
            outputTokens: 1_200,
            totalTokens: 56_200,
            contextTokens: 55_000,
            contextWindow: 200_000,
            turns: 2,
            toolCalls: 4,
          },
        };
      }
      if (key === 'BILL_IMPL') {
        return {
          text: '## Summary\nImplemented invoice.\n## Artifacts\n- src/billing/invoice.ts:L1-L1',
          usage: {
            inputTokens: 48_000,
            outputTokens: 900,
            totalTokens: 48_900,
            contextTokens: 48_000,
            contextWindow: 200_000,
            turns: 2,
            toolCalls: 3,
          },
        };
      }
      return {
        text: '## Summary\nTweaked sidebar.\n## Artifacts\n- src/ui/sidebar.ts:L1-L1',
        usage: {
          inputTokens: 30_000,
          outputTokens: 500,
          totalTokens: 30_500,
          contextTokens: 30_000,
          contextWindow: 200_000,
          turns: 1,
          toolCalls: 1,
        },
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C1 ranking test',
      goal: 'Prefer direct dep & file overlap over MRU',
      cwd: dir,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'AUTH_IMPL',
      title: 'Implement auth token',
      objective: 'Implement src/auth/token.ts verification',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'BILL_IMPL',
      title: 'Implement billing',
      objective: 'Implement src/billing/invoice.ts calculation',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'UI_MRU',
      title: 'Sidebar tweak',
      objective: 'Update src/ui/sidebar.ts layout',
      roleId: 'fixer',
    });

    const rAuth = await app.sessionTasks.runTask(ws.id, 'AUTH_IMPL', { stickyWorker: false });
    const rBill = await app.sessionTasks.runTask(ws.id, 'BILL_IMPL', { stickyWorker: false });
    const rUi = await app.sessionTasks.runTask(ws.id, 'UI_MRU', { stickyWorker: false });

    // Force UI_MRU to be strictly the most-recently-finished worker
    app.store.updateSessionTask(rAuth.task.id, { finishedAt: '2026-12-30T10:00:00.000Z' });
    app.store.updateSessionTask(rBill.task.id, { finishedAt: '2026-12-30T10:01:00.000Z' });
    app.store.updateSessionTask(rUi.task.id, { finishedAt: '2026-12-30T10:05:00.000Z' });

    // 1. Direct dependency + file overlap selects AUTH_IMPL over more recent UI_MRU
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'AUTH_FOLLOWUP',
      title: 'Harden auth token expiry',
      objective: 'Add clock skew check to src/auth/token.ts',
      dependsOn: ['AUTH_IMPL'],
      roleId: 'fixer',
    });
    const rFollow = await app.sessionTasks.runTask(ws.id, 'AUTH_FOLLOWUP', { stickyWorker: true });
    expect(rFollow.task.workerSessionId).toBe(rAuth.task.workerSessionId);
    expect(rFollow.contextReuseDecision?.mode).toBe('continue');
    expect(rFollow.contextReuseDecision?.basis).toBe('smart_rank_continue');
    expect(rFollow.contextReuseDecision?.reorderedOverMru).toBe(true);
    expect(rFollow.contextReuseDecision?.rankedCandidates[0]).toMatchObject({
      workerSessionId: rAuth.task.workerSessionId,
      directDepMatches: 1,
      fileOverlapCount: 1,
    });

    // 2. File overlap alone (no dependsOn) selects BILL_IMPL over more recent UI_MRU
    app.store.updateSessionTask(rUi.task.id, { finishedAt: '2026-12-30T10:10:00.000Z' });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'BILL_FOLLOWUP',
      title: 'Fix rounding in invoice',
      objective: 'Fix precision in src/billing/invoice.ts',
      roleId: 'fixer',
    });
    const rBillFollow = await app.sessionTasks.runTask(ws.id, 'BILL_FOLLOWUP', {
      stickyWorker: true,
    });
    expect(rBillFollow.task.workerSessionId).toBe(rBill.task.workerSessionId);
    expect(rBillFollow.contextReuseDecision?.reorderedOverMru).toBe(true);
    expect(app.sessionTasks.getContextReuseStats().reorderedOverMruCount).toBeGreaterThanOrEqual(2);

    // 3. Pure strategy comparison helper reports MRU vs Phase 2 threshold vs Smart C1 costs
    const comparison = compareContextReuseStrategies({
      task: app.store.getSessionTaskByKey('work_session', ws.id, 'AUTH_FOLLOWUP')!,
      candidates: [
        {
          workerSessionId: 'sid_ui_mru',
          representativeTask: rUi.task,
          historyTaskKeys: ['UI_MRU'],
          touchedFiles: ['src/ui/sidebar.ts'],
          trustedContextTokens: 30_000,
          contextWindow: 200_000,
          lastFinishedAtMs: Date.parse('2026-12-30T10:10:00.000Z'),
          lastPosition: 3,
        },
        {
          workerSessionId: 'sid_auth_dep',
          representativeTask: rAuth.task,
          historyTaskKeys: ['AUTH_IMPL'],
          touchedFiles: ['src/auth/token.ts'],
          trustedContextTokens: 55_000,
          contextWindow: 200_000,
          lastFinishedAtMs: Date.parse('2026-12-30T10:00:00.000Z'),
          lastPosition: 1,
        },
      ],
      phase2ThresholdEnabled: true,
      phase2ThresholdTokens: 150_000,
      hasStructuredUpstreamHandoff: true,
    });
    expect(comparison.mru.selectedWorkerSessionId).toBe('sid_ui_mru');
    expect(comparison.phase2Threshold.selectedWorkerSessionId).toBe('sid_ui_mru');
    expect(comparison.smartC1.selectedWorkerSessionId).toBe('sid_auth_dep');
    expect(comparison.smartC1.mode).toBe('continue');
    expect(comparison.smartC1.estimatedWarmCacheReadTokens).toBe(55_000);
    expect(comparison.smartC1.estimatedColdStartCostTokens).toBe(0);
  });

  it('selects compact_handoff when relevant worker window is tight, fresh for heavy disjoint unrelated worker, and continues smoothly for short tasks', async () => {
    const dir = await makeTempDir('orc-s188-c1-modes-');
    const coreFile = path.join(dir, 'src/core/engine.ts');
    const uiFile = path.join(dir, 'src/ui/button.ts');
    await fs.mkdir(path.dirname(coreFile), { recursive: true });
    await fs.mkdir(path.dirname(uiFile), { recursive: true });
    await fs.writeFile(coreFile, 'export const run = () => 1;\n', 'utf8');
    await fs.writeFile(uiFile, 'export const btn = () => 1;\n', 'utf8');

    const capturedBriefs = new Map<string, string>();
    const bridge = new UsageC1Bridge(async (req) => {
      const key = taskKeyFromPrompt(req.input);
      capturedBriefs.set(key, req.input);
      if (key === 'TIGHT_CORE') {
        return {
          text: '## Summary\nAnalyzed engine bottleneck.\n## Artifacts\n- src/core/engine.ts:L1-L1',
          usage: {
            inputTokens: 185_000,
            outputTokens: 2_000,
            totalTokens: 187_000,
            contextTokens: 185_000,
            contextWindow: 200_000, // remaining 15k (7.5%) -> tight!
            turns: 3,
            toolCalls: 6,
          },
        };
      }
      if (key === 'HEAVY_CORE') {
        return {
          text: '## Summary\nDeep engine pass.\n## Artifacts\n- src/core/engine.ts:L1-L1',
          usage: {
            inputTokens: 110_000,
            outputTokens: 1_500,
            totalTokens: 111_500,
            contextTokens: 110_000,
            contextWindow: 256_000, // healthy window, but heavy & disjoint from src/ui/button.ts
            turns: 2,
            toolCalls: 3,
          },
        };
      }
      return {
        text: '## Summary\nShort task ok.\n## Artifacts\n- src/ui/button.ts:L1-L1',
        usage: {
          inputTokens: 12_000,
          outputTokens: 400,
          totalTokens: 12_400,
          contextTokens: 12_000,
          contextWindow: 200_000,
          turns: 1,
          toolCalls: 1,
        },
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    // 1. Tight remaining window on direct-dep worker -> selects compact_handoff (NOT unrelated alternate!)
    const ws1 = app.workSessions.createWorkSession({
      title: 'C1 tight window compact_handoff',
      goal: 'Rotate tight relevant worker to compact_handoff',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'TIGHT_CORE',
      title: 'Heavy core analysis',
      objective: 'Analyze src/core/engine.ts',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'UNRELATED_LIGHT',
      title: 'Light unrelated UI task',
      objective: 'Tweak src/ui/button.ts',
      roleId: 'fixer',
    });
    const rTight = await app.sessionTasks.runTask(ws1.id, 'TIGHT_CORE', { stickyWorker: false });
    const rLight = await app.sessionTasks.runTask(ws1.id, 'UNRELATED_LIGHT', {
      stickyWorker: false,
    });

    app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'CORE_FIX',
      title: 'Apply engine fix',
      objective: 'Fix src/core/engine.ts using analysis',
      dependsOn: ['TIGHT_CORE'],
      roleId: 'fixer',
    });
    const rCoreFix = await app.sessionTasks.runTask(ws1.id, 'CORE_FIX', { stickyWorker: true });
    expect(rCoreFix.task.workerSessionId).not.toBe(rTight.task.workerSessionId);
    expect(rCoreFix.task.workerSessionId).not.toBe(rLight.task.workerSessionId);
    expect(rCoreFix.contextReuseDecision?.mode).toBe('compact_handoff');
    expect(rCoreFix.contextReuseDecision?.useCompactHandoff).toBe(true);
    expect(capturedBriefs.get('CORE_FIX')).toContain('## Compact Handoff Context');
    expect(capturedBriefs.get('CORE_FIX')).toContain('Structured Upstream Handoff');

    // 2. Heavy disjoint unrelated worker (110k on src/core/engine.ts) -> selects fresh for src/ui/button.ts
    const ws2 = app.workSessions.createWorkSession({
      title: 'C1 disjoint heavy fresh',
      goal: 'Avoid dragging heavy unrelated context',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'HEAVY_CORE',
      title: 'Heavy core',
      objective: 'Refactor src/core/engine.ts',
      roleId: 'fixer',
    });
    const rHeavy = await app.sessionTasks.runTask(ws2.id, 'HEAVY_CORE', { stickyWorker: true });
    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'DISJOINT_UI',
      title: 'Disjoint UI button',
      objective: 'Update styling in src/ui/button.ts',
      roleId: 'fixer',
    });
    const rDisjoint = await app.sessionTasks.runTask(ws2.id, 'DISJOINT_UI', { stickyWorker: true });
    expect(rDisjoint.task.workerSessionId).not.toBe(rHeavy.task.workerSessionId);
    expect(rDisjoint.contextReuseDecision?.mode).toBe('fresh');

    // 3. Short-task non-regression: consecutive short tasks (12k / 200k) continue warmly
    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'SHORT_2',
      title: 'Follow-up button padding',
      objective: 'Adjust padding in src/ui/button.ts',
      roleId: 'fixer',
    });
    const rShort2 = await app.sessionTasks.runTask(ws2.id, 'SHORT_2', { stickyWorker: true });
    expect(rShort2.task.workerSessionId).toBe(rDisjoint.task.workerSessionId);
    expect(rShort2.contextReuseDecision?.mode).toBe('continue');
  });

  it('honors explicit reuseWorkerFromTaskKey override even when candidate is tight/over-threshold, and falls back cleanly on missing/untrusted metrics', async () => {
    const dir = await makeTempDir('orc-s188-c1-explicit-missing-');
    const bridge = new UsageC1Bridge(async (req) => {
      const key = taskKeyFromPrompt(req.input);
      if (key === 'TIGHT_EXPLICIT') {
        return {
          text: '## Summary\nTight worker.\n## Artifacts\n- src/a.ts',
          usage: {
            inputTokens: 195_000,
            outputTokens: 1_000,
            totalTokens: 196_000,
            contextTokens: 195_000,
            contextWindow: 200_000,
            turns: 2,
            toolCalls: 2,
          },
        };
      }
      if (key === 'MISSING_METRICS') {
        // Only cumulative totalTokens (no trusted contextTokens) -> must NOT infer from totalTokens!
        return {
          text: '## Summary\nMissing contextTokens.\n## Artifacts\n- src/b.ts',
          usage: {
            inputTokens: 250_000,
            outputTokens: 5_000,
            totalTokens: 255_000,
            turns: 3,
            toolCalls: 4,
          },
        };
      }
      if (key === 'EXTERNAL_CTX') {
        return {
          text: '## Summary\nExternal context untrusted.\n## Artifacts\n- src/c.ts',
          usage: {
            inputTokens: 240_000,
            outputTokens: 1_000,
            totalTokens: 241_000,
            contextTokens: 240_000,
            contextWindow: 250_000,
            externalContext: true,
            turns: 1,
            toolCalls: 1,
          },
        };
      }
      return { text: '## Summary\nDone.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C1 explicit + missing metrics',
      goal: 'Explicit always wins; missing metrics fallback cleanly',
      cwd: dir,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'TIGHT_EXPLICIT',
      title: 'Tight task',
      objective: 'Work on src/a.ts',
      roleId: 'fixer',
    });
    const rTight = await app.sessionTasks.runTask(ws.id, 'TIGHT_EXPLICIT', { stickyWorker: false });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'USE_EXPLICIT',
      title: 'Explicitly continue tight worker',
      objective: 'Continue on src/a.ts',
      roleId: 'fixer',
      reuseWorkerFromTaskKey: 'TIGHT_EXPLICIT',
    });
    const rExplicit = await app.sessionTasks.runTask(ws.id, 'USE_EXPLICIT', { stickyWorker: true });
    expect(rExplicit.task.workerSessionId).toBe(rTight.task.workerSessionId);
    expect(rExplicit.contextReuseDecision?.basis).toBe('explicit_reuse');
    expect(rExplicit.contextReuseDecision?.mode).toBe('continue');

    // Missing trusted contextTokens (totalTokens-only) falls back to continue
    const wsMissing = app.workSessions.createWorkSession({
      title: 'C1 missing metrics',
      goal: 'Verify missing/untrusted token fallback',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', wsMissing.id, {
      key: 'MISSING_METRICS',
      title: 'No trusted contextTokens',
      objective: 'Edit src/b.ts',
      roleId: 'fixer',
    });
    const rMissing = await app.sessionTasks.runTask(wsMissing.id, 'MISSING_METRICS', {
      stickyWorker: true,
    });
    expect(
      app.sessionTasks.getLatestTrustedContextTokens(rMissing.task.workerSessionId!),
    ).toBeUndefined();

    app.sessionTasks.upsertTask('work_session', wsMissing.id, {
      key: 'FOLLOW_MISSING',
      title: 'Follow-up after missing metrics',
      objective: 'Follow up work',
      roleId: 'fixer',
    });
    const rFollowMissing = await app.sessionTasks.runTask(wsMissing.id, 'FOLLOW_MISSING', {
      stickyWorker: true,
    });
    expect(rFollowMissing.task.workerSessionId).toBe(rMissing.task.workerSessionId);
    expect(rFollowMissing.contextReuseDecision?.mode).toBe('continue');
    expect(rFollowMissing.contextReuseDecision?.metricsMissing).toBe(true);

    // externalContext=true is treated as untrusted -> metricsMissing fallback
    const wsExt = app.workSessions.createWorkSession({
      title: 'C1 externalContext untrusted',
      goal: 'Ignore externalContext metrics',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', wsExt.id, {
      key: 'EXTERNAL_CTX',
      title: 'External ctx task',
      objective: 'Edit src/c.ts',
      roleId: 'fixer',
    });
    const rExt = await app.sessionTasks.runTask(wsExt.id, 'EXTERNAL_CTX', { stickyWorker: true });
    expect(
      app.sessionTasks.getLatestTrustedContextTokens(rExt.task.workerSessionId!),
    ).toBeUndefined();

    app.sessionTasks.upsertTask('work_session', wsExt.id, {
      key: 'FOLLOW_EXT',
      title: 'Follow external ctx',
      objective: 'Follow up',
      roleId: 'fixer',
    });
    const rFollowExt = await app.sessionTasks.runTask(wsExt.id, 'FOLLOW_EXT', {
      stickyWorker: true,
    });
    expect(rFollowExt.task.workerSessionId).toBe(rExt.task.workerSessionId);
    expect(rFollowExt.contextReuseDecision?.metricsMissing).toBe(true);
  });

  it('prevents cross-talk across different roles, bindings, and worktrees, and honors ORC_EXP_SMART_CONTEXT_REUSE=0 rollback', async () => {
    expect(resolveSmartContextReuseEnabled({ env: {} })).toBe(true);
    expect(resolveSmartContextReuseEnabled({ env: { ORC_EXP_SMART_CONTEXT_REUSE: '0' } })).toBe(
      false,
    );
    expect(resolveSmartContextReuseEnabled({ env: { ORC_EXP_SMART_CONTEXT_REUSE: 'off' } })).toBe(
      false,
    );

    const dir = await makeTempDir('orc-s188-c1-iso-');
    const wtA = await makeTempDir('orc-s188-c1-wta-');
    const wtB = await makeTempDir('orc-s188-c1-wtb-');

    const bridge = new UsageC1Bridge(async () => ({
      text: '## Summary\nDone.\n## Artifacts\n- src/shared.ts',
      usage: {
        inputTokens: 40_000,
        outputTokens: 500,
        totalTokens: 40_500,
        contextTokens: 40_000,
        contextWindow: 200_000,
        turns: 1,
        toolCalls: 1,
      },
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C1 isolation test',
      goal: 'Zero cross-talk across role, binding, worktree',
      cwd: wtA,
    });

    // 1. Role isolation: explorer vs fixer on same file
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'EXP_1',
      title: 'Explorer task',
      objective: 'Read src/shared.ts',
      roleId: 'explorer',
    });
    const rExp = await app.sessionTasks.runTask(ws.id, 'EXP_1', { stickyWorker: true });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX_1',
      title: 'Fixer task on same file',
      objective: 'Edit src/shared.ts',
      dependsOn: ['EXP_1'],
      roleId: 'fixer',
    });
    const rFix1 = await app.sessionTasks.runTask(ws.id, 'FIX_1', { stickyWorker: true });
    expect(rFix1.task.workerSessionId).not.toBe(rExp.task.workerSessionId);

    // 2. Binding isolation: fixer with gpt-5 vs fixer with gpt-5-mini
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX_MINI',
      title: 'Fixer with gpt-5-mini',
      objective: 'Edit src/shared.ts with mini model',
      dependsOn: ['FIX_1'],
      roleId: 'fixer',
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5-mini' },
    });
    const rMini = await app.sessionTasks.runTask(ws.id, 'FIX_MINI', { stickyWorker: true });
    expect(rMini.task.workerSessionId).not.toBe(rFix1.task.workerSessionId);

    // 3. Worktree isolation: switching session worktree path prevents reusing wtA worker in wtB
    app.store.updateWorkSession(ws.id, {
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
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX_WTB',
      title: 'Fixer in worktree B',
      objective: 'Edit src/shared.ts in wtB',
      dependsOn: ['FIX_1'],
      roleId: 'fixer',
    });
    const rWtb = await app.sessionTasks.runTask(ws.id, 'FIX_WTB', { stickyWorker: true });
    expect(rWtb.task.workerSessionId).not.toBe(rFix1.task.workerSessionId);

    // 4. Rollback switch ORC_EXP_SMART_CONTEXT_REUSE=0 reverts strictly to legacy MRU
    const appOff = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_SMART_CONTEXT_REUSE: '0' },
    });
    openApps.push(appOff);
    seedProviders(appOff);
    expect(appOff.sessionTasks.isSmartContextReuseEnabled()).toBe(false);

    const wsOff = appOff.workSessions.createWorkSession({
      title: 'C1 rollback MRU',
      goal: 'Rollback to legacy MRU when ORC_EXP_SMART_CONTEXT_REUSE=0',
      cwd: dir,
    });
    appOff.sessionTasks.upsertTask('work_session', wsOff.id, {
      key: 'DEP_OLD',
      title: 'Old dep task',
      objective: 'Edit src/shared.ts',
      roleId: 'fixer',
    });
    appOff.sessionTasks.upsertTask('work_session', wsOff.id, {
      key: 'RECENT_OTHER',
      title: 'More recent unrelated task',
      objective: 'Edit src/other.ts',
      roleId: 'fixer',
    });
    const rDepOld = await appOff.sessionTasks.runTask(wsOff.id, 'DEP_OLD', { stickyWorker: false });
    const rRecent = await appOff.sessionTasks.runTask(wsOff.id, 'RECENT_OTHER', {
      stickyWorker: false,
    });
    appOff.store.updateSessionTask(rDepOld.task.id, { finishedAt: '2026-12-30T09:00:00.000Z' });
    appOff.store.updateSessionTask(rRecent.task.id, { finishedAt: '2026-12-30T09:05:00.000Z' });

    appOff.sessionTasks.upsertTask('work_session', wsOff.id, {
      key: 'FOLLOW_OFF',
      title: 'Follow-up under rollback',
      objective: 'Continue editing src/shared.ts',
      dependsOn: ['DEP_OLD'],
      roleId: 'fixer',
    });
    const rFollowOff = await appOff.sessionTasks.runTask(wsOff.id, 'FOLLOW_OFF', {
      stickyWorker: true,
    });
    // Legacy MRU selects RECENT_OTHER rather than reordering to DEP_OLD
    expect(rFollowOff.task.workerSessionId).toBe(rRecent.task.workerSessionId);
    expect(rFollowOff.contextReuseDecision).toBeUndefined();

    // Direct pure selector sanity check on empty candidate pool
    const emptyRes = selectWorkerContextStrategy({
      task: appOff.store.getSessionTaskByKey('work_session', wsOff.id, 'FOLLOW_OFF')!,
      candidates: [],
      phase2ThresholdEnabled: false,
      phase2ThresholdTokens: 200_000,
    });
    expect(emptyRes.mode).toBe('compact_handoff');
    expect(emptyRes.basis).toBe('no_eligible_candidate');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  SHORT_TASK_DONE_FASTPATH_REPLY_LIMIT,
} from '../src/app/session-handoff-service.js';
import { resolveShortTaskFastPathEnabled } from '../src/domain/efficiency-flags.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s188-p4-d7-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedNativeProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'mock-provider',
    name: 'Mock Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://mock.local/v1',
    apiKey: 'mock-key',
    models: ['mock-model'],
    defaultModel: 'mock-model',
    enabled: true,
  });
  app.agents.useProvider('mock-provider');
  app.agents.setDefaultHarnessKind('native');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-188 Phase 4 Batch 2 (D7 short-task & direct-check low-latency fast-path)', () => {
  it('resolves ORC_EXP_SHORT_TASK_FASTPATH with default ON and explicit 0/false/off rollback', () => {
    expect(resolveShortTaskFastPathEnabled({ env: {} })).toBe(true);
    expect(resolveShortTaskFastPathEnabled({ env: { ORC_EXP_SHORT_TASK_FASTPATH: '1' } })).toBe(
      true,
    );
    expect(resolveShortTaskFastPathEnabled({ env: { ORC_EXP_SHORT_TASK_FASTPATH: '0' } })).toBe(
      false,
    );
    expect(resolveShortTaskFastPathEnabled({ env: { ORC_EXP_SHORT_TASK_FASTPATH: 'false' } })).toBe(
      false,
    );
    expect(resolveShortTaskFastPathEnabled({ env: { ORC_EXP_SHORT_TASK_FASTPATH: 'off' } })).toBe(
      false,
    );
    expect(
      resolveShortTaskFastPathEnabled({
        env: { ORC_EXP_SHORT_TASK_FASTPATH: '0' },
        override: true,
      }),
    ).toBe(true);
  });

  it('D7 preflight: parallelizes Turn 1 worktree + knowledge lookups and ChatService workspace + MCP prewarm with tight timeout budgets, with full rollback when OFF', async () => {
    // 1. WorkSessionRunner Turn 1 preflight: parallel overlap + tight timeout cap on stalled optional KB lookup
    const runPreflightCase = async (fastPathEnv: '0' | '1', kbDelayMs: number) => {
      const workspace = makeTempDir('orc-s188-d7-ws-');
      const app = createOrcApp({
        orcHome: makeTempDir(),
        dbPath: ':memory:',
        bridge: new FakeBridge(async () => ({ text: 'Quick inspection done.' })),
        shortTaskPreflightTimeoutMs: 70,
        env: { ORC_EXP_SHORT_TASK_FASTPATH: fastPathEnv },
      });
      openApps.push(app);
      seedNativeProvider(app);

      vi.spyOn(app.worktrees, 'ensureSessionWorktree').mockImplementation(async (wsId) => {
        await delay(90);
        return { session: app.workSessions.getWorkSession(wsId), created: false };
      });
      vi.spyOn(app.knowledgeRetrieval, 'retrieveForWorkSession').mockImplementation(
        async (_ws, opts) => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, kbDelayMs);
            opts?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          return undefined;
        },
      );

      const ws = app.workSessions.createWorkSession({
        title: `Preflight fastPath=${fastPathEnv}`,
        goal: 'Measure preflight latency',
        cwd: workspace,
        permissionMode: 'auto',
      });

      const t0 = performance.now();
      const finished = await app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'Check status quickly.',
        permissionMode: 'auto',
        useWorktree: false,
      }).promise;
      const elapsedMs = performance.now() - t0;
      return { elapsedMs, outcome: finished.outcome };
    };

    // With D7 ON: 90ms worktree + 500ms stalled KB lookup runs in parallel & KB aborts at 70ms -> finishes ~90-140ms!
    const fastRes = await runPreflightCase('1', 420);
    // With D7 OFF: 90ms worktree + 220ms KB lookup runs sequentially -> takes >= 300ms!
    const legacyRes = await runPreflightCase('0', 220);

    expect(fastRes.outcome).toBe('completed');
    expect(legacyRes.outcome).toBe('completed');
    expect(fastRes.elapsedMs).toBeLessThan(260);
    expect(legacyRes.elapsedMs).toBeGreaterThanOrEqual(290);

    // 2. ChatService Turn 1 preflight: workspace discovery + MCP prewarm overlap and bounded prewarm timeout
    const runChatPrewarmCase = async (fastPathEnv: '0' | '1', prewarmDelayMs: number) => {
      const workspace = makeTempDir('orc-s188-d7-chat-');
      const app = createOrcApp({
        orcHome: makeTempDir(),
        dbPath: ':memory:',
        bridge: new FakeBridge(async () => ({ text: 'ok' })),
        shortTaskPreflightTimeoutMs: 60,
        env: { ORC_EXP_SHORT_TASK_FASTPATH: fastPathEnv },
      });
      openApps.push(app);
      seedNativeProvider(app);

      const origBuild = app.workspace.buildRuntimeContext.bind(app.workspace);
      vi.spyOn(app.workspace, 'buildRuntimeContext').mockImplementation(async (...args) => {
        await delay(80);
        return origBuild(...args);
      });
      vi.spyOn(app.mcpClients, 'prewarmForSession').mockImplementation(async (opts) => {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, prewarmDelayMs);
          opts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
      });

      const ws = app.workSessions.createWorkSession({
        title: `Chat prewarm fastPath=${fastPathEnv}`,
        goal: 'Measure chat preflight',
        cwd: workspace,
      });

      const t0 = performance.now();
      await app.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        agentMode: 'work_session',
        input: 'Quick query.',
      });
      return performance.now() - t0;
    };

    const fastChatMs = await runChatPrewarmCase('1', 350);
    const legacyChatMs = await runChatPrewarmCase('0', 200);
    expect(fastChatMs).toBeLessThan(230);
    expect(legacyChatMs).toBeGreaterThanOrEqual(270);

    // 3. SessionTaskService non-ACP worker startup bounds stalled optional MCP bridge provider under D7
    const runTaskPreflight = async (fastPathEnv: '0' | '1') => {
      const workspace = makeTempDir('orc-s188-d7-task-');
      const app = createOrcApp({
        orcHome: makeTempDir(),
        dbPath: ':memory:',
        bridge: new FakeBridge(async () => ({
          text: '## Summary\nChecked file.\n## Artifacts\n- README.md',
        })),
        shortTaskPreflightTimeoutMs: 50,
        env: { ORC_EXP_SHORT_TASK_FASTPATH: fastPathEnv },
      });
      openApps.push(app);
      seedNativeProvider(app);

      app.sessionTasks.setDefaultTaskMcpBridgeProvider(async () => {
        await delay(240);
        return { mcpServers: [] };
      });
      const ws = app.workSessions.createWorkSession({
        title: `Task preflight fastPath=${fastPathEnv}`,
        goal: 'Check README',
        cwd: workspace,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Inspect README',
        objective: 'Read README',
        roleId: 'explorer',
      });
      const t0 = performance.now();
      const res = await app.sessionTasks.runTask(ws.id, 'T1');
      return { elapsedMs: performance.now() - t0, status: res.task.status };
    };

    const fastTask = await runTaskPreflight('1');
    const legacyTask = await runTaskPreflight('0');
    expect(fastTask.status).toBe('done');
    expect(legacyTask.status).toBe('done');
    expect(fastTask.elapsedMs).toBeLessThan(180);
    expect(legacyTask.elapsedMs).toBeGreaterThanOrEqual(230);
  });

  it('D7 handoff fast-path: skips LLM handoff_distill on clean short single-turn completed runs (0ms LLM wait), preserves complex runs & gates, and honors rollback', async () => {
    const cleanCompletedReply =
      '已完成 `config/release.json` 检查：服务名 `billing-api`，版本号 `2.4.1`，灰度比例 `15%`，区域 `cn-north-1`。' +
      '全部关键配置项与发布基线一致，未发现缺失字段或异常阈值，已按要求完成校验并可直接交付给下游发布流程使用。' +
      '同时核对了版本语义、灰度百分比区间、目标地域标识符与配置文件语法格式，确认所有字段均为有效发布参数且与当前主干基线保持一致。' +
      '检查项涵盖字段完整性、版本号规范、灰度流量边界以及地域路由标识，所有校验结果均已记录在验证摘要中。' +
      '附注：本次为纯只读核查，未修改任何仓库文件，也无未提交变更或待审批项，可以直接进入下一步发布确认或归档记录。';
    expect(cleanCompletedReply.length).toBeGreaterThan(260);
    expect(cleanCompletedReply.length).toBeLessThanOrEqual(SHORT_TASK_DONE_FASTPATH_REPLY_LIMIT);

    const runScenario = async (fastPathEnv: '0' | '1') => {
      let distillCalls = 0;
      const bridge = new FakeBridge(async (req) => {
        if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
          distillCalls += 1;
          return {
            text: JSON.stringify({
              headline: 'LLM 整理摘要',
              conclusion: '由 LLM 整理的汇报结论。',
              outputs: ['config/release.json'],
              nextStep: '无需后续操作',
              quickActions: [],
            }),
          };
        }
        return { text: 'ok' };
      });

      const app = createOrcApp({
        orcHome: makeTempDir(),
        dbPath: ':memory:',
        bridge,
        immediateHandoffGraceMs: 500,
        handoffDistillTimeoutMs: 2000,
        env: { ORC_EXP_SHORT_TASK_FASTPATH: fastPathEnv },
      });
      openApps.push(app);
      seedNativeProvider(app);

      const wsDir = makeTempDir('orc-s188-d7-hof-');
      const wsShort = app.workSessions.createWorkSession({
        title: 'Short completed check',
        goal: 'Inspect release config',
        cwd: wsDir,
        permissionMode: 'auto',
      });
      app.workSessions.completeWorkSession(wsShort.id, {
        verificationSummary: 'Verified billing-api 2.4.1 (canary 15%) in config/release.json',
      });

      const hShort = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: wsShort.id,
        turnOutcome: 'completed',
        replyText: cleanCompletedReply,
        toolCallCount: 2,
        durationMs: 120,
      });
      const distillAfterShort = distillCalls;

      // Complex case A: >2 tool calls -> MUST still route to LLM distill
      const wsHeavyTools = app.workSessions.createWorkSession({
        title: 'Heavy tool session',
        goal: 'Multi-step check',
        cwd: wsDir,
      });
      app.workSessions.completeWorkSession(wsHeavyTools.id, {
        verificationSummary: 'Verified 5 files',
      });
      const hHeavyTools = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: wsHeavyTools.id,
        turnOutcome: 'completed',
        replyText: cleanCompletedReply,
        toolCallCount: 5,
        durationMs: 450,
      });

      // Complex case B: >=2 keyed tasks -> MUST still route to LLM distill
      const wsMultiTask = app.workSessions.createWorkSession({
        title: 'Multi-task session',
        goal: 'Execute T1 & T2',
        cwd: wsDir,
      });
      app.sessionTasks.upsertTask('work_session', wsMultiTask.id, {
        key: 'T1',
        title: 'Task 1',
        status: 'done',
      });
      app.sessionTasks.upsertTask('work_session', wsMultiTask.id, {
        key: 'T2',
        title: 'Task 2',
        status: 'done',
      });
      app.workSessions.completeWorkSession(wsMultiTask.id, {
        verificationSummary: 'Both tasks verified',
      });
      const hMultiTask = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: wsMultiTask.id,
        turnOutcome: 'completed',
        replyText: cleanCompletedReply,
        toolCallCount: 1,
        durationMs: 400,
      });

      // Complex case C: reply with code block -> MUST still route to LLM distill
      const wsCodeReply = app.workSessions.createWorkSession({
        title: 'Code reply session',
        goal: 'Show diff snippet',
        cwd: wsDir,
      });
      app.workSessions.completeWorkSession(wsCodeReply.id, {
        verificationSummary: 'Checked snippet',
      });
      const hCodeReply = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: wsCodeReply.id,
        turnOutcome: 'completed',
        replyText: `${cleanCompletedReply}\n\`\`\`json\n{"canaryPercent": 15}\n\`\`\``,
        toolCallCount: 1,
        durationMs: 180,
      });

      // Safety gate check: strict verificationMode still enforces verificationSummary under D7!
      const wsStrict = app.workSessions.createWorkSession({
        title: 'Strict gate check',
        goal: 'Ensure verification gate is never bypassed',
        cwd: wsDir,
        policy: { verificationMode: 'strict' },
      });
      let strictGateThrew = false;
      try {
        app.workSessions.completeWorkSession(wsStrict.id, {});
      } catch {
        strictGateThrew = true;
      }

      return {
        hShort,
        distillAfterShort,
        hHeavyTools,
        hMultiTask,
        hCodeReply,
        strictGateThrew,
        wsShortFinal: app.workSessions.getWorkSession(wsShort.id),
      };
    };

    const fast = await runScenario('1');
    const rollback = await runScenario('0');

    // D7 ON: short single-turn completed run skips LLM distill completely (0 calls) with authoritative state intact
    expect(fast.distillAfterShort).toBe(0);
    expect(fast.hShort?.summarySource).toBe('heuristic');
    expect(fast.hShort?.outcome).toBe('done');
    expect(fast.hShort?.workSessionStatus).toBe('done');
    expect(fast.wsShortFinal.verificationSummary).toContain('billing-api 2.4.1');

    // D7 ON: complex runs (toolCallCount > 2, multi-task DAG, fenced code block) STILL use LLM distill
    expect(fast.hHeavyTools?.summarySource).toBe('llm');
    expect(fast.hMultiTask?.summarySource).toBe('llm');
    expect(fast.hCodeReply?.summarySource).toBe('llm');

    // D7 ON: verification gate is NEVER bypassed
    expect(fast.strictGateThrew).toBe(true);

    // D7 OFF (rollback ORC_EXP_SHORT_TASK_FASTPATH=0): >260 char reply goes back to LLM distill
    expect(rollback.distillAfterShort).toBe(1);
    expect(rollback.hShort?.summarySource).toBe('llm');
  });
});

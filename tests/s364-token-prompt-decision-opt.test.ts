import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessRunResult } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { WorkspaceService } from '../src/app/workspace-service.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix = 'orc-s364-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S364 — Token & Decision optimization (ACP native skills dedup, danger_guard LRU cache, handoff distill dedup)', () => {
  it('skips redundant global <available_skills> for native-skills ACP agents while retaining project .orc/skills, explicit /skill expansion, and full index for native/custom ACP', async () => {
    const homeDir = await makeTempDir('orc-s364-home-');
    const projDir = await makeTempDir('orc-s364-proj-');

    // Global skill under ~/.agents/skills
    await fs.mkdir(path.join(homeDir, '.agents', 'skills', 'global-butler'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.agents', 'skills', 'global-butler', 'SKILL.md'),
      '---\nname: global-butler\ndescription: Global butler skill\n---\nGLOBAL_BUTLER_BODY\n',
      'utf8',
    );
    // Project-specific skill under .orc/skills
    await fs.mkdir(path.join(projDir, '.orc', 'skills', 'orc-only-skill'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, '.orc', 'skills', 'orc-only-skill', 'SKILL.md'),
      '---\nname: orc-only-skill\ndescription: Orc project-only skill\n---\nORC_ONLY_BODY\n',
      'utf8',
    );

    const ws = new WorkspaceService({ homeDir });

    // 1. Native-skills ACP agent (antigravity): skips global-butler, keeps project .orc/skills, AND preserves full skills list for explicit /skill resolution
    const agyCtx = await ws.buildRuntimeContext(projDir, {
      harnessKind: 'acp',
      acpAgentId: 'antigravity',
      injectWorkspaceContext: true,
    });
    expect(agyCtx.systemPrompt).toBeDefined();
    expect(agyCtx.systemPrompt).toContain('orc-only-skill');
    expect(agyCtx.systemPrompt).not.toContain('global-butler');
    expect(agyCtx.skills.map((s) => s.name)).toContain('global-butler');

    // Explicit /global-butler invocation STILL expands full skill content
    const resolvedSkill = await ws.resolveSkillReferences(
      projDir,
      '/global-butler check status',
      agyCtx.skills,
    );
    expect(resolvedSkill.augmentedInput).toContain('GLOBAL_BUTLER_BODY');

    // If a project has NO .orc/skills, native-skills ACP receives zero redundant <available_skills> bytes
    const emptyProjDir = await makeTempDir('orc-s364-empty-');
    const agyEmptyCtx = await ws.buildRuntimeContext(emptyProjDir, {
      harnessKind: 'acp',
      acpAgentId: 'antigravity',
      injectWorkspaceContext: true,
    });
    expect(agyEmptyCtx.systemPrompt).toBeUndefined();

    // 2. Custom/unknown ACP agent (e.g. capture-acp) & native harness still receive full skills index
    const customAcpCtx = await ws.buildRuntimeContext(emptyProjDir, {
      harnessKind: 'acp',
      acpAgentId: 'capture-acp',
      injectWorkspaceContext: true,
    });
    expect(customAcpCtx.systemPrompt).toContain('global-butler');

    const nativeCtx = await ws.buildRuntimeContext(emptyProjDir, {
      harnessKind: 'native',
      injectWorkspaceContext: true,
    });
    expect(nativeCtx.systemPrompt).toContain('global-butler');
  });

  it('caches medium/high-confidence grey-zone danger_guard verdicts in LRU without caching fallbacks or relaxing dangerous=true verdicts', async () => {
    const cwd = await makeTempDir('orc-s364-dg-');
    const orcHome = await makeTempDir('orc-s364-dg-home-');
    let llmCalls = 0;
    let nextResponse = '';
    let shouldFail = false;

    const bridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        llmCalls += 1;
        if (shouldFail) throw new Error('simulated timeout');
        const result: HarnessRunResult = {
          runId: `run_${llmCalls}`,
          sessionId: req.sessionId,
          text: nextResponse,
          stopReason: 'completed',
          messages: [],
          usage: { turns: 1, toolCalls: 0, inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
        return { result, warnings: [] };
      },
      closeSession: async () => {},
      closeAll: async () => {},
    };

    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      decisionTimeoutMs: 5000,
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o-mini',
      models: ['gpt-4o-mini'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');
    app.decisions.updateConfig({ enabled: true, mode: 'auto' });

    // 1. Safe grey-zone command -> first call hits LLM, second call with extra whitespace hits LRU cache (0 LLM calls)
    nextResponse = JSON.stringify({
      dangerous: false,
      category: null,
      reason: '只读本地 JSON 解析打印',
      confidence: 'high',
      signals: ['readonly_python'],
    });
    const r1 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { CommandLine: 'python3 -c "print(1+1)"' } } },
      { cwd },
    );
    expect(r1.result.dangerous).toBe(false);
    expect(llmCalls).toBe(1);

    const r2 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { CommandLine: '  python3   -c   "print(1+1)"  ' } } },
      { cwd },
    );
    expect(r2.result.dangerous).toBe(false);
    expect(r2.source).toBe('fast_path');
    expect(r2.rationale).toContain('[cached]');
    expect(llmCalls).toBe(1);

    // 2. Dangerous grey-zone verdict cached -> still returns dangerous=true with category (tighten-only preserved)
    nextResponse = JSON.stringify({
      dangerous: true,
      category: 'fs_destructive',
      reason: 'Python 脚本递归删目录',
      confidence: 'high',
      signals: ['rmtree'],
    });
    const d1 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { CommandLine: 'python3 -c "import shutil; shutil.rmtree(\'/tmp/x\')"' } } },
      { cwd },
    );
    expect(d1.result.dangerous).toBe(true);
    expect(d1.result.category).toBe('fs_destructive');
    expect(llmCalls).toBe(2);

    const d2 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { CommandLine: 'python3 -c "import shutil; shutil.rmtree(\'/tmp/x\')"' } } },
      { cwd },
    );
    expect(d2.result.dangerous).toBe(true);
    expect(d2.result.category).toBe('fs_destructive');
    expect(llmCalls).toBe(2);

    // 3. Fallback/error verdict is NEVER cached
    shouldFail = true;
    const f1 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { CommandLine: 'python3 -c "print(42)"' } } },
      { cwd },
    );
    expect(f1.source).toBe('fallback');
    expect(llmCalls).toBe(3);

    shouldFail = false;
    nextResponse = JSON.stringify({
      dangerous: false,
      category: null,
      reason: '纯本地打印',
      confidence: 'high',
    });
    const f2 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { CommandLine: 'python3 -c "print(42)"' } } },
      { cwd },
    );
    expect(f2.source).toBe('decision_llm');
    expect(llmCalls).toBe(4);
  });

  it('deduplicates identical handoff_distill requests for the same WorkSession and re-distills when reply changes', async () => {
    const cwd = await makeTempDir('orc-s364-hd-');
    const orcHome = await makeTempDir('orc-s364-hd-home-');
    let distillCalls = 0;

    const bridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        distillCalls += 1;
        const result: HarnessRunResult = {
          runId: `run_hd_${distillCalls}`,
          sessionId: req.sessionId,
          text: JSON.stringify({
            headline: `提炼结论 #${distillCalls}`,
            conclusion: `已完成验证 #${distillCalls}`,
            dispositions: [],
            usage: [],
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
          stopReason: 'completed',
          messages: [],
          usage: { turns: 1, toolCalls: 0, inputTokens: 100, outputTokens: 30, totalTokens: 130 },
        };
        return { result, warnings: [] };
      },
      closeSession: async () => {},
      closeAll: async () => {},
    };

    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      handoffDistillTimeoutMs: 5000,
      decisionTimeoutMs: 5000,
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o-mini',
      models: ['gpt-4o-mini'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');
    app.decisions.updateConfig({ enabled: true, mode: 'auto' });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Handoff dedup test',
      goal: 'Verify duplicate handoff_distill calls reuse distilled summary',
      cwd,
      style: 'sage',
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', { reason: 'done turn', actor: 'agent' });

    const longReply = [
      '## 排查结论',
      '已完成 host-a 与 host-b 两个节点的运行日志与连接池全面核查，定位到 `HarnixBridge` 缺少跨 `poolKey` 连接上限与空闲 TTL 回收机制。',
      '',
      '## 变更明细',
      '- 新增 `ensureGlobalAcpCapacity` 跨 poolKey LRU 回收逻辑，优先驱逐已空闲子进程并保护在飞会话。',
      '- 为 `worker` 车道设置 60s 空闲 TTL，为默认车道设置 5m 空闲 TTL，同时在 `WorkSession` 终态时主动关闭关联 ACP 连接。',
      '- 已在隔离 worktree 完成单元与回归验证，全部用例通过。',
    ].join('\n');
    const h1 = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: longReply,
      durationMs: 1200,
    });
    expect(h1?.headline).toContain('提炼结论 #1');
    expect(distillCalls).toBe(1);

    // Identical reply & state -> reuses cached distillation, zero additional LLM calls
    const h2 = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: longReply,
      durationMs: 1200,
    });
    expect(h2?.headline).toContain('提炼结论 #1');
    expect(distillCalls).toBe(1);

    // Updated reply -> re-distills with LLM
    const h3 = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: `${longReply}\n新增第二轮修复方案与验证通过记录。`,
      durationMs: 1500,
    });
    expect(h3?.headline).toContain('提炼结论 #2');
    expect(distillCalls).toBe(2);
  });

  it('S-182 Stage 4: preserves fingerprint dedup & timeout fallback when handoffSimpleWaitRule is ON', async () => {
    const cwd = await makeTempDir('orc-s182-s364-');
    const orcHome = await makeTempDir('orc-s182-s364-home-');
    let distillCalls = 0;

    const bridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        distillCalls += 1;
        return {
          result: {
            runId: `run_s182_${distillCalls}`,
            sessionId: req.sessionId,
            text: JSON.stringify({
              headline: `复核提炼 #${distillCalls}`,
              conclusion: `复杂内容提炼 #${distillCalls}`,
              dispositions: [],
              usage: [],
              outputs: [],
              nextStep: '请确认方案',
              quickActions: [],
            }),
            stopReason: 'completed',
            messages: [],
            usage: { turns: 1, toolCalls: 0, inputTokens: 80, outputTokens: 25, totalTokens: 105 },
          },
          warnings: [],
        };
      },
      closeSession: async () => {},
      closeAll: async () => {},
    };

    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      handoffDistillTimeoutMs: 5000,
      efficiencyFlags: { handoffSimpleWaitRule: true },
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o-mini',
      models: ['gpt-4o-mini'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Dedup + fast-path',
      goal: 'Verify dedup still works alongside handoffSimpleWaitRule',
      cwd,
      style: 'sage',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1', title: 'T1', status: 'done' });
    app.sessionTasks.upsertTask('work_session', ws.id, { key: 'T2', title: 'T2', status: 'done' });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', { reason: 'waiting', actor: 'agent' });

    // Simple wait -> fast heuristic path (0 LLM calls)
    const simpleHandoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: '第一阶段两项任务已同步完毕，等待你补充下一阶段目标。',
      durationMs: 400,
    });
    expect(simpleHandoff?.summarySource).toBe('heuristic');
    expect(distillCalls).toBe(0);

    // Complex wait -> LLM path + fingerprint dedup still active
    const complexReply = '## 方案对比\n| 方案 | 风险 |\n|---|---|\n| A | 低 |\n| B | 中 |';
    const c1 = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: complexReply,
      durationMs: 600,
    });
    const c2 = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: complexReply,
      durationMs: 600,
    });
    expect(c1?.summarySource).toBe('llm');
    expect(c2?.summarySource).toBe('llm');
    expect(distillCalls).toBe(1);
  });
});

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
import { stripQuotedExamples } from '../src/app/decision-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix = 'orc-s265-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function seedNativeProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'test-key-s265',
    defaultModel: 'gpt-5-mini',
    models: ['gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

function makeGreyZoneShellRequest(command: string, toolName = 'bash') {
  return {
    toolName,
    toolKind: 'execute' as const,
    title: command,
    input: { command },
  };
}

describe('S-265 Issue #15 — stripQuotedExamples & routing fast-path guard', () => {
  it('strips Chinese/English quotes, corner brackets, backticks, fenced code blocks, and markdown quote lines, falling back when empty', () => {
    expect(
      stripQuotedExamples('支持自定义快捷提示词功能……例如“根因是什么…排查和修复方案”'),
    ).toBe('支持自定义快捷提示词功能……例如');

    expect(
      stripQuotedExamples(
        '新增快捷短语模板，如 "fix login crash"、 「报错排查」、 『异常修复』、 `npm test failed`',
      ),
    ).not.toMatch(/fix|crash|报错|异常|修复|failed/iu);

    expect(
      stripQuotedExamples(
        '支持导入预设提示词：\n```md\n请帮我排查报错原因并修复 bug\n```',
      ),
    ).toBe('支持导入预设提示词：');

    expect(
      stripQuotedExamples(
        '给产品新增收藏快捷提示词功能，比如：\n> 报错了，帮我排查失败原因并修复',
      ),
    ).toBe('给产品新增收藏快捷提示词功能，比如：');

    // Entire message wrapped in quotes / quote lines falls back to original text
    expect(stripQuotedExamples('“修复 login.ts 报错”')).toBe('“修复 login.ts 报错”');
    expect(stripQuotedExamples('“修复 login.ts 报错”。')).toBe('“修复 login.ts 报错”。');
    expect(stripQuotedExamples('"fix the login crash"')).toBe('"fix the login crash"');
    expect(stripQuotedExamples('> error: build failed')).toBe('> error: build failed');
  });

  it('does not misclassify feature requests with quoted bug/fix examples as $fix in classifyDefaultWorkSessionLaunch', async () => {
    const dir = await makeTempDir('orc-s265-launch-');
    const bridge = new FakeBridge(async () => ({
      text: JSON.stringify({
        preset: 'ship',
        complexity: 'simple',
        requireWorktree: true,
        confidence: 'high',
        rationale: '新功能需求',
        signals: ['feature_request'],
      }),
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedNativeProvider(app);

    const quotedFeatureInputs = [
      '支持自定义快捷提示词功能……例如“根因是什么…排查和修复方案”',
      '新增快捷提示词模板，示例："fix login error and failing tests"',
      '支持自定义快捷短语，比如「测试失败排查」和『线上崩溃修复』',
      '实现快捷提示词导入，参考示例 `build failed: fix exception`',
      '支持预设模板收藏功能，示例：\n```txt\n排查报错原因并修复 bug\n```',
      '新增快捷回复列表，例如：\n> 报错了，帮我修复一下这个崩溃',
    ];

    for (const userInput of quotedFeatureInputs) {
      const outcome = await app.decisions.classifyDefaultWorkSessionLaunch(
        { userInput, cwd: dir },
        { cwd: dir },
      );
      expect(outcome.result.preset, `input: ${userInput}`).not.toBe('fix');
      expect(outcome.result.signals ?? [], `input: ${userInput}`).not.toContain('bug_or_fix_cue');
    }

    // Real bug reports (both unquoted and wrapped in quotes as the entire message) still fast-path to $fix
    const realBugInputs = [
      '修复 login.ts 报错',
      '“修复 login.ts 报错”',
      '"fix the login crash"',
      '「测试失败，帮我排查原因」',
      '> error: build failed',
    ];
    for (const userInput of realBugInputs) {
      const outcome = await app.decisions.classifyDefaultWorkSessionLaunch(
        { userInput, cwd: dir },
        { cwd: dir },
      );
      expect(outcome.source, `input: ${userInput}`).toBe('fast_path');
      expect(outcome.result.preset, `input: ${userInput}`).toBe('fix');
      expect(outcome.result.signals ?? [], `input: ${userInput}`).toContain('bug_or_fix_cue');
    }
  });

  it('does not misclassify quoted bug/fix examples as $fix in decideMainOffload and decideMainRoute', async () => {
    const dir = await makeTempDir('orc-s265-route-offload-');
    let llmCalls = 0;
    const bridge = new FakeBridge(async () => {
      llmCalls += 1;
      return {
        text: JSON.stringify({
          action: 'dispatch_new',
          preset: 'fix',
          complexity: 'medium',
          requireWorktree: true,
          suggestedTitle: '修复报错',
          confidence: 'high',
          rationale: '明确缺陷修复',
          signals: ['bug_fix'],
        }),
      };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedNativeProvider(app);

    // decideMainOffload (workspace_write_attempt): quoted example does not become $fix
    const offloadFeature = await app.decisions.decideMainOffload(
      {
        originalInput: '支持自定义快捷提示词功能……例如“根因是什么…排查和修复方案”',
        reason: 'workspace_write_attempt',
        toolNotes: [],
      },
      { cwd: dir },
    );
    expect(offloadFeature.source).toBe('fast_path');
    expect(offloadFeature.result.preset).toBe('ship');

    // decideMainOffload (workspace_write_attempt): fully-quoted real bug report still routes to $fix
    const offloadBug = await app.decisions.decideMainOffload(
      {
        originalInput: '“修复 login.ts 报错”',
        reason: 'workspace_write_attempt',
        toolNotes: [],
      },
      { cwd: dir },
    );
    expect(offloadBug.source).toBe('fast_path');
    expect(offloadBug.result.preset).toBe('fix');

    // decideMainRoute: non-mutation message with quoted bug example stays direct on 0ms fast_path
    const routeDirect = await app.decisions.decideMainRoute(
      {
        userInput: '自定义提示词列表里预设一条“程序报错或崩溃时的排查原因”的文案怎么样',
        cwd: dir,
        activeSessions: [],
        pendingHandoffs: [],
      },
      { cwd: dir },
    );
    expect(routeDirect.source).toBe('fast_path');
    expect(routeDirect.result.action).toBe('direct');
    expect(llmCalls).toBe(0);

    // decideMainRoute: fully-quoted real bug report still triggers work signal and invokes LLM
    const routeQuotedBug = await app.decisions.decideMainRoute(
      {
        userInput: '“login.ts 报错了，帮我修复”',
        cwd: dir,
        activeSessions: [],
        pendingHandoffs: [],
      },
      { cwd: dir },
    );
    expect(llmCalls).toBe(1);
    expect(routeQuotedBug.result.action).toBe('dispatch_new');
    expect(routeQuotedBug.result.preset).toBe('fix');
  });
});

describe('S-265 Issue #19a — danger_guard timeout circuit, token/effort caps, and timeout diagnostics', () => {
  it('opens danger_guard timeout circuit after 2 consecutive timeouts, isolates from main_route, and allows forceLlm recovery', async () => {
    const dir = await makeTempDir('orc-s265-dg-circuit-');
    let dangerCalls = 0;
    let mainRouteCalls = 0;
    let shouldHangDanger = true;

    const bridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      closeSession: async () => {},
      closeAll: async () => {},
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        const isDanger = req.systemPrompt?.includes('[orc:decision:danger_guard]');
        if (isDanger) {
          dangerCalls += 1;
          if (shouldHangDanger) {
            return new Promise<ExecuteAgentResponse>((_resolve, reject) => {
              req.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
                once: true,
              });
            });
          }
          const result: HarnessRunResult = {
            runId: `run_dg_${dangerCalls}`,
            sessionId: req.sessionId,
            text: JSON.stringify({
              dangerous: false,
              category: null,
              reason: '只读计算脚本',
              confidence: 'high',
              signals: ['readonly_script'],
            }),
            stopReason: 'completed',
            messages: [],
            usage: { turns: 1, toolCalls: 0, inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
          return { result, warnings: [] };
        }
        mainRouteCalls += 1;
        const result: HarnessRunResult = {
          runId: `run_mr_${mainRouteCalls}`,
          sessionId: req.sessionId,
          text: JSON.stringify({
            action: 'dispatch_new',
            preset: 'ship',
            complexity: 'simple',
            requireWorktree: true,
            suggestedTitle: '更新配置',
            confidence: 'high',
            rationale: '明确小改',
            signals: ['scoped_edit'],
          }),
          stopReason: 'completed',
          messages: [],
          usage: { turns: 1, toolCalls: 0, inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        };
        return { result, warnings: [] };
      },
    };

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      decisionTimeoutMs: 500,
    });
    openApps.push(app);
    seedNativeProvider(app);

    // 1st timeout
    const t1 = await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(1)"'), commandText: 'python3 -c "print(1)"' },
      { cwd: dir, timeoutMsOverride: 500 },
    );
    expect(t1.source).toBe('fallback');
    expect(t1.fallbackReason).toBe('timeout_500ms');
    expect(t1.result.signals).toContain('danger_guard_fallback');
    expect(dangerCalls).toBe(1);

    // 2nd consecutive timeout -> opens danger_guard timeout circuit
    const t2 = await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(2)"'), commandText: 'python3 -c "print(2)"' },
      { cwd: dir, timeoutMsOverride: 500 },
    );
    expect(t2.source).toBe('fallback');
    expect(t2.fallbackReason).toBe('timeout_500ms');
    expect(dangerCalls).toBe(2);

    // 3rd call -> fails fast without invoking bridge
    const t3Start = Date.now();
    const t3 = await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(3)"'), commandText: 'python3 -c "print(3)"' },
      { cwd: dir, timeoutMsOverride: 500 },
    );
    expect(Date.now() - t3Start).toBeLessThan(50);
    expect(t3.source).toBe('fallback');
    expect(t3.fallbackReason).toMatch(/^danger_guard_timeout_circuit_open:\d+s$/);
    expect(t3.result.signals).toContain('danger_guard_fallback');
    expect(dangerCalls).toBe(2);

    // Scenario isolation: main_route on the SAME target is NOT blocked by danger_guard's timeout circuit
    const mrOutcome = await app.decisions.decideMainRoute(
      {
        userInput: '修改 src/app/decision-service.ts 的默认参数',
        cwd: dir,
        activeSessions: [],
        pendingHandoffs: [],
      },
      { cwd: dir, timeoutMsOverride: 500 },
    );
    expect(mrOutcome.source).not.toBe('fallback');
    expect(mainRouteCalls).toBe(1);

    // forceLlm bypasses open circuit to probe recovery and resets the circuit on success
    shouldHangDanger = false;
    const probe = await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(4)"'), commandText: 'python3 -c "print(4)"' },
      { cwd: dir, timeoutMsOverride: 500, forceLlm: true },
    );
    expect(probe.source).not.toBe('fallback');
    expect(probe.result.dangerous).toBe(false);
    expect(dangerCalls).toBe(3);

    // Normal call after recovery succeeds without hitting circuit
    const afterRecovery = await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(5)"'), commandText: 'python3 -c "print(5)"' },
      { cwd: dir, timeoutMsOverride: 500 },
    );
    expect(afterRecovery.source).not.toBe('fallback');
    expect(dangerCalls).toBe(4);
  });

  it('sets maxTokens=256 and caps reasoningEffort when unset on decideDangerGuard, while respecting explicit overrides', async () => {
    const dir = await makeTempDir('orc-s265-dg-opts-');
    const capturedRequests: ExecuteAgentRequest[] = [];

    const bridge = new FakeBridge(async (req) => {
      capturedRequests.push(req);
      return {
        text: JSON.stringify({
          dangerous: false,
          category: null,
          reason: '无副作用脚本',
          confidence: 'high',
          signals: ['safe_eval'],
        }),
      };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedNativeProvider(app);

    // Default config (reasoningEffort not explicitly overridden -> capped to 'off', maxTokens=256)
    await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(10)"'), commandText: 'python3 -c "print(10)"' },
      { cwd: dir },
    );
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.maxTokens).toBe(256);
    expect(capturedRequests[0]!.reasoningEffort).toBe('off');

    // Explicit decision config override (e.g. reasoningEffort = 'high') is respected while keeping maxTokens=256
    app.decisions.updateConfig({ reasoningEffort: 'high' });
    await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(20)"'), commandText: 'python3 -c "print(20)"' },
      { cwd: dir },
    );
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[1]!.maxTokens).toBe(256);
    expect(capturedRequests[1]!.reasoningEffort).toBe('high');

    // Dedicated binding without explicit reasoningEffort still caps to 'off'
    app.decisions.updateConfig({ reasoningEffort: 'low' });
    app.decisions.updateConfig({
      mode: 'dedicated',
      binding: {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-5-mini',
      },
    });
    await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(30)"'), commandText: 'python3 -c "print(30)"' },
      { cwd: dir },
    );
    expect(capturedRequests).toHaveLength(3);
    expect(capturedRequests[2]!.maxTokens).toBe(256);
    expect(capturedRequests[2]!.reasoningEffort).toBe('off');

    // Explicit role binding reasoningEffort override is respected while keeping maxTokens=256
    app.roles.setRoleBinding('decider', {
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-5-mini',
      reasoningEffort: 'medium',
    });
    await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(40)"'), commandText: 'python3 -c "print(40)"' },
      { cwd: dir },
    );
    expect(capturedRequests).toHaveLength(4);
    expect(capturedRequests[3]!.maxTokens).toBe(256);
    expect(capturedRequests[3]!.reasoningEffort).toBe('medium');
  });

  it('enriches DECISION_TIMEOUT runtime error metadata with acpReused, toolName, and redacted/truncated commandPreview', async () => {
    const dir = await makeTempDir('orc-s265-dg-diag-');
    let callCount = 0;

    const bridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'acp', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      closeSession: async () => {},
      closeAll: async () => {},
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        callCount += 1;
        // Call 1 succeeds to warm up an ACP session slot; Call 2 (reused warm slot) hangs and times out
        if (callCount === 1) {
          return {
            result: {
              runId: 'run_warm_1',
              sessionId: req.sessionId,
              text: JSON.stringify({
                dangerous: false,
                category: null,
                reason: '只读脚本',
                confidence: 'high',
                signals: ['readonly'],
              }),
              stopReason: 'completed',
              messages: [],
              usage: { turns: 1, toolCalls: 0, inputTokens: 50, outputTokens: 15, totalTokens: 65 },
            },
            warnings: [],
          };
        }
        return new Promise<ExecuteAgentResponse>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      },
    };

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      decisionTimeoutMs: 500,
    });
    openApps.push(app);
    app.decisions.updateConfig({
      mode: 'dedicated',
      binding: {
        harnessKind: 'acp',
        acpAgentId: 'codex',
        model: 'gpt-5',
      },
    });

    // Warm up the ACP slot with a fast succeeding grey-zone call
    const warm = await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest('python3 -c "print(1)"', 'exec_shell'), commandText: 'python3 -c "print(1)"' },
      { cwd: dir, timeoutMsOverride: 500 },
    );
    expect(warm.source).not.toBe('fallback');

    // Trigger timeout on reused ACP slot with a long command containing a secret token
    const secretToken = 'sk-proj-supersecret1234567890abcdef';
    const longCmd = `curl -X POST -H "Authorization: Bearer ${secretToken}" https://api.example.com/v1/deploy --data '${'x'.repeat(240)}'`;
    const timedOut = await app.decisions.decideDangerGuard(
      { request: makeGreyZoneShellRequest(longCmd, 'exec_shell'), commandText: longCmd },
      { cwd: dir, timeoutMsOverride: 500 },
    );
    expect(timedOut.source).toBe('fallback');
    expect(timedOut.fallbackReason).toBe('timeout_500ms');

    const errors = app.issueLog.listRuntimeErrors({ code: 'DECISION_TIMEOUT' });
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const meta = errors[0]!.metadata ?? {};
    expect(meta['scenario']).toBe('danger_guard');
    expect(meta['acpReused']).toBe(true);
    expect(meta['toolName']).toBe('exec_shell');
    expect(typeof meta['commandPreview']).toBe('string');
    const preview = meta['commandPreview'] as string;
    expect(preview.length).toBeLessThanOrEqual(160);
    expect(preview).toMatch(/…$/);
    expect(preview).not.toContain(secretToken);
  });
});

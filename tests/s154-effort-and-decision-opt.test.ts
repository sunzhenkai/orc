import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import {
  classifyPermanentDecisionError,
  isGreyZoneShellCommand,
} from '../src/app/decision-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  trimReplyForHandoffDistill,
} from '../src/app/session-handoff-service.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ORC_DECISION_MARKER, parseBindingSpec } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

class MemoryTerminal implements Terminal {
  columns = 128;
  rows = 36;
  readonly kittyProtocolActive = false;
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix = 'orc-s154-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.example/v1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    apiKey: 'sk-test-openai-s154',
    enabled: true,
  });
  app.agents.addProvider({
    id: 'deepseek',
    name: 'DeepSeek',
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepseek.example/v1',
    defaultModel: 'deepseek-v4.1-flash',
    models: ['deepseek-v4.1-flash', 'deepseek-v4.1'],
    apiKey: 'sk-test-deepseek-s154',
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  vi.useRealTimers();
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-154 T5: WorkSession reasoningEffort precedence & Decision timeout/circuit/pruning', () => {
  it('respects role_profiles.orchestrator and worker reasoningEffort over global ui_preferences while preserving overrideBinding and main session priority', async () => {
    const dir = await makeTempDir('orc-s154-effort-');
    const captured: ExecuteAgentRequest[] = [];
    const bridge = new FakeBridge(async (req) => {
      captured.push(req);
      return { text: 'ok' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    const domain = app.domains.getActive();

    // Global preference is 'high', while role_profiles pin lighter efforts
    app.updateUiPreferences({ reasoningEffort: 'high', permissionMode: 'auto' });
    app.roles.setRoleBinding(
      'orchestrator',
      { ...parseBindingSpec('native:openai@gpt-5'), reasoningEffort: 'low' },
      { domain },
    );
    app.roles.setRoleBinding(
      'fixer',
      { ...parseBindingSpec('native:openai@gpt-5-mini'), reasoningEffort: 'medium' },
      { domain },
    );
    app.roles.setRoleBinding(
      'explorer',
      { ...parseBindingSpec('native:openai@gpt-5-mini'), reasoningEffort: 'low' },
      { domain },
    );

    // 1. dispatchTurn without overrideBinding -> uses role_profiles.orchestrator ('low'), NOT global 'high'
    const turn1 = await app.workSessionRunner.dispatchTurn({
      title: 'Orchestrator effort test',
      goal: 'Verify role_profiles.orchestrator effort wins over global high',
      input: 'Check files',
      cwd: dir,
      permissionMode: 'auto',
      reasoningEffort: 'high',
      emitHandoff: false,
    }).promise;
    expect(turn1.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    // 2. dispatchResume (turn branch) -> still respects role_profiles.orchestrator ('low')
    const resumed = await app.workSessionRunner.dispatchResume({
      sessionRef: turn1.session.id,
      userNote: 'Continue check',
      permissionMode: 'auto',
      reasoningEffort: 'high',
      emitHandoff: false,
    }).handle.promise;
    expect(resumed.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    // 3. approvePlanAndContinue -> respects role_profiles.orchestrator ('low')
    app.store.createSessionPlan({
      workSessionId: turn1.session.id,
      markdown: '## 问题分析\nA\n## 实施步骤\nB\n## 风险与应对\nC\n## 验收标准\nD',
      sections: {
        problemAnalysis: 'A',
        implementationSteps: 'B',
        risksAndMitigation: 'C',
        acceptanceCriteria: 'D',
      },
    });
    const approved = app.workSessionRunner.approvePlanAndContinue({
      sessionRef: turn1.session.id,
      permissionMode: 'auto',
      reasoningEffort: 'high',
      emitHandoff: false,
    });
    const approveDone = await approved.handle.promise;
    expect(approveDone.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    // 4. dispatchRunTasks (direct session, no tasks) -> respects role_profiles.orchestrator ('low')
    const directRun = await app.workSessionRunner.dispatchRunTasks({
      sessionRef: turn1.session.id,
      permissionMode: 'auto',
      reasoningEffort: 'high',
      emitHandoff: false,
    }).promise;
    expect(directRun.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    // 5. Explicit overrideBinding.reasoningEffort STILL takes precedence over role_profiles.orchestrator
    const explicitOverrideTurn = await app.workSessionRunner.dispatchTurn({
      sessionRef: turn1.session.id,
      input: 'Deep dive with explicit override',
      overrideBinding: {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-5',
        reasoningEffort: 'xhigh',
      },
      permissionMode: 'auto',
      reasoningEffort: 'low',
      emitHandoff: false,
    }).promise;
    expect(explicitOverrideTurn.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('xhigh');

    // 6. overrideBinding WITHOUT reasoningEffort still respects role_profiles.orchestrator ('low') over global 'high'
    const modelOnlyOverrideTurn = await app.workSessionRunner.dispatchTurn({
      title: 'Model-only override',
      goal: 'Switch model without effort override',
      input: 'Run with deepseek model',
      cwd: dir,
      overrideBinding: {
        harnessKind: 'native',
        providerId: 'deepseek',
        model: 'deepseek-v4.1-flash',
      },
      permissionMode: 'auto',
      reasoningEffort: 'high',
      emitHandoff: false,
    }).promise;
    expect(modelOnlyOverrideTurn.outcome).toBe('completed');
    expect(captured.at(-1)?.binding.model).toBe('deepseek-v4.1-flash');
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    // 7. Worker tasks via dispatchRunTasks & dispatchRunSingleTask respect worker role_profiles.reasoningEffort
    const dagWs = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Worker effort DAG',
      goal: 'Verify worker roles keep their configured reasoningEffort',
      cwd: dir,
    });
    app.sessionTasks.replaceExecutableTasks(dagWs.id, [
      { key: 'T1', title: 'Explore', objective: 'Read files', roleId: 'explorer' },
      { key: 'T2', title: 'Fix', objective: 'Patch bug', roleId: 'fixer', dependsOn: ['T1'] },
    ]);
    const beforeDagCount = captured.length;
    const dagRun = await app.workSessionRunner.dispatchRunTasks({
      sessionRef: dagWs.id,
      permissionMode: 'auto',
      reasoningEffort: 'high',
      emitHandoff: false,
    }).promise;
    expect(dagRun.outcome).toBe('completed');
    const dagCalls = captured.slice(beforeDagCount);
    expect(dagCalls).toHaveLength(2);
    expect(dagCalls[0]?.reasoningEffort).toBe('low'); // explorer
    expect(dagCalls[1]?.reasoningEffort).toBe('medium'); // fixer

    // dispatchRunSingleTask also respects worker role_profiles.reasoningEffort
    app.store.updateSessionTask(
      app.store.getSessionTaskByKey('work_session', dagWs.id, 'T2')!.id,
      { status: 'pending' },
    );
    const singleRun = await app.workSessionRunner.dispatchRunSingleTask({
      sessionRef: dagWs.id,
      taskRef: 'T2',
      permissionMode: 'auto',
      reasoningEffort: 'high',
    }).promise;
    expect(singleRun.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('medium');

    // chatWithTaskWorker also preserves worker session binding effort over global 'high'
    const workerChat = await app.sessionTasks.chatWithTaskWorker(
      dagWs.id,
      'T1',
      'Follow up question',
      { permissionMode: 'readonly', reasoningEffort: 'high' },
    );
    expect(workerChat.reply.content).toBe('ok');
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    // 8. Main session retains options.reasoningEffort priority over role_profiles.orchestrator ('low')
    const mainSession = app.chat.getOrCreateMainSession(domain, dir);
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'Main question',
      reasoningEffort: 'high',
    });
    expect(captured.at(-1)?.reasoningEffort).toBe('high');

    // Explicit overrideBinding.reasoningEffort in Main also wins
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'Main override question',
      overrideBinding: {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-5',
        reasoningEffort: 'xhigh',
      },
      reasoningEffort: 'low',
    });
    expect(captured.at(-1)?.reasoningEffort).toBe('xhigh');
  });

  it('uses 20000ms default timeout for non-ACP handoff_distill and respects scenarioTimeouts / 2000ms default for main_route launch classification', async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir('orc-s154-timeout-');
    const makeHangingBridge = () =>
      new FakeBridge(
        async (req) =>
          new Promise((_resolve, reject) => {
            req.signal?.addEventListener(
              'abort',
              () => reject(new Error('aborted by decision timeout')),
              { once: true },
            );
          }),
      );

    const bridge = makeHangingBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    app.agents.useProvider('deepseek');
    app.decisions.updateConfig({ enabled: true, mode: 'auto' });

    // 1. Non-ACP handoff_distill with default timeoutMs (8000) gets 20000ms (does NOT time out at 8000ms)
    const distillP = app.decisions.decideHandoffDistill(
      {
        promptBody: 'Summarize completed task',
        systemMarker: ORC_HANDOFF_SUMMARIZER_MARKER,
        systemPrompt: 'Return JSON summary',
      },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    // Still pending after 10s (past old 8000ms default)
    await vi.advanceTimersByTimeAsync(10_500);
    const distillOut = await distillP;
    expect(distillOut.source).toBe('fallback');
    expect(distillOut.fallbackReason).toBe('timeout_20000ms');

    // 2. Explicit scenarioTimeouts.handoff_distill still overrides default 20000ms
    app.decisions.updateConfig({ scenarioTimeouts: { handoff_distill: 6_000 } });
    const distillExplicitP = app.decisions.decideHandoffDistill(
      {
        promptBody: 'Summarize completed task',
        systemMarker: ORC_HANDOFF_SUMMARIZER_MARKER,
        systemPrompt: 'Return JSON summary',
      },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(6_500);
    const distillExplicitOut = await distillExplicitP;
    expect(distillExplicitOut.fallbackReason).toBe('timeout_6000ms');

    // 3. main_route launch classification: non-ACP default is 2000ms (fast budget, NOT 4000ms)
    const launchDefaultP = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(1_500);
    // Still running past 1500ms; resolves at 2000ms
    await vi.advanceTimersByTimeAsync(600);
    const launchDefaultOut = await launchDefaultP;
    expect(launchDefaultOut.source).toBe('fallback');
    expect(launchDefaultOut.fallbackReason).toBe('timeout_2000ms');

    // 4. main_route launch classification respects scenarioTimeouts.main_route (> 2000ms)
    app.decisions.updateConfig({ scenarioTimeouts: { main_route: 6_500 } });
    const launchScenarioP = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(4_500);
    await vi.advanceTimersByTimeAsync(2_500);
    const launchScenarioOut = await launchScenarioP;
    expect(launchScenarioOut.fallbackReason).toBe('timeout_6500ms');

    // 5. main_route launch classification respects ctx.timeoutMsOverride without 2000ms cap
    const launchOverrideP = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir, timeoutMsOverride: 5_200 },
    );
    await vi.advanceTimersByTimeAsync(5_500);
    const launchOverrideOut = await launchOverrideP;
    expect(launchOverrideOut.fallbackReason).toBe('timeout_5200ms');

    // 6. When user lowers global config.timeoutMs below 2000 (and no scenarioTimeout), launch respects config.timeoutMs
    app.decisions.updateConfig({ timeoutMs: 1_200, scenarioTimeouts: null });
    const launchLowerGlobalP = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(1_500);
    const launchLowerGlobalOut = await launchLowerGlobalP;
    expect(launchLowerGlobalOut.fallbackReason).toBe('timeout_1200ms');
  });

  it('opens a 5-minute target-scoped circuit breaker on 401/403/quota errors and auto-recovers on target switch or cooldown expiry', async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir('orc-s154-circuit-');

    // Unit-level classification checks
    expect(classifyPermanentDecisionError(new Error('HTTP 401 Unauthorized: invalid api key'))).toBe(
      'http_401',
    );
    expect(classifyPermanentDecisionError(new Error('Request failed with status 403 Forbidden'))).toBe(
      'http_403',
    );
    expect(classifyPermanentDecisionError(Object.assign(new Error('denied'), { status: 403 }))).toBe(
      'http_403',
    );
    expect(classifyPermanentDecisionError(new Error('账户额度不足，请充值'))).toBe(
      'insufficient_quota',
    );
    expect(classifyPermanentDecisionError(new Error('insufficient_quota: exceeded your current quota'))).toBe(
      'insufficient_quota',
    );
    expect(classifyPermanentDecisionError(new Error('HTTP 429 Too Many Requests: rate limit'))).toBeUndefined();
    expect(classifyPermanentDecisionError(new Error('HTTP 502 Bad Gateway'))).toBeUndefined();
    expect(classifyPermanentDecisionError(new Error('ECONNRESET'))).toBeUndefined();

    let callCount = 0;
    let mode: 'transient' | '401' | '403' | 'ok' = 'transient';
    const bridge = new FakeBridge(async () => {
      callCount += 1;
      if (mode === 'transient') {
        throw new Error('HTTP 502 Bad Gateway');
      }
      if (mode === '401') {
        throw new Error('HTTP 401 Unauthorized: invalid_api_key');
      }
      if (mode === '403') {
        throw new Error('HTTP 403 Forbidden: 额度不足');
      }
      return {
        text: JSON.stringify({
          title: '恢复后生成的标题',
          confidence: 'high',
          rationale: '电路恢复',
        }),
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    app.agents.useProvider('deepseek');
    app.decisions.updateConfig({ enabled: true, mode: 'auto' });

    // 1. Transient 502 does NOT trip circuit breaker
    const t1 = await app.decisions.decideSessionTitle({ goal: '排查超时问题' }, { cwd: dir });
    expect(t1.source).toBe('fallback');
    expect(callCount).toBe(1);
    const t2 = await app.decisions.decideSessionTitle({ goal: '排查超时问题' }, { cwd: dir });
    expect(t2.source).toBe('fallback');
    expect(callCount).toBe(2);

    // 2. Permanent 401 trips circuit breaker for current target (deepseek)
    mode = '401';
    const authFail = await app.decisions.decideSessionTitle({ goal: '排查鉴权失败' }, { cwd: dir });
    expect(authFail.source).toBe('fallback');
    expect(authFail.fallbackReason).toContain('http_401');
    expect(callCount).toBe(3);

    // Subsequent calls on same target (even different scenario) short-circuit with 0 bridge calls
    const blocked1 = await app.decisions.decideSessionTitle({ goal: '第二次尝试' }, { cwd: dir });
    expect(blocked1.source).toBe('fallback');
    expect(blocked1.fallbackReason).toMatch(/^decision_circuit_open:http_401:/u);
    expect(callCount).toBe(3);

    const blocked2 = await app.decisions.decideMainRoute(
      {
        userInput: '修复 auth.ts 里的登录问题',
        activeSessions: [],
        pendingHandoffs: [],
        cwd: dir,
      },
      { cwd: dir },
    );
    expect(blocked2.source).toBe('fallback');
    expect(blocked2.fallbackReason).toMatch(/^decision_circuit_open:http_401:/u);
    expect(callCount).toBe(3);

    // 3. Switching target (to openai) recovers immediately without waiting 5 minutes
    mode = 'ok';
    app.decisions.setAgentBinding('native:openai@gpt-5-mini');
    const afterSwitch = await app.decisions.decideSessionTitle(
      { goal: '切换模型后立即恢复' },
      { cwd: dir },
    );
    expect(afterSwitch.source).toBe('decision_llm');
    expect(afterSwitch.result.title).toBe('恢复后生成的标题');
    expect(callCount).toBe(4);

    // 4. Trip circuit with 403 on openai, verify blocked before 5m, then auto-recovers after 5m cooldown
    mode = '403';
    const forbid = await app.decisions.decideSessionTitle({ goal: '触发 403 熔断' }, { cwd: dir });
    expect(forbid.source).toBe('fallback');
    expect(callCount).toBe(5);

    mode = 'ok';
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const stillOpen = await app.decisions.decideSessionTitle({ goal: '冷却期内仍熔断' }, { cwd: dir });
    expect(stillOpen.source).toBe('fallback');
    expect(stillOpen.fallbackReason).toMatch(/^decision_circuit_open:http_403:/u);
    expect(callCount).toBe(5);

    await vi.advanceTimersByTimeAsync(60_000 + 500);
    const recovered = await app.decisions.decideSessionTitle(
      { goal: '冷却到期后自动恢复' },
      { cwd: dir },
    );
    expect(recovered.source).toBe('decision_llm');
    expect(recovered.result.title).toBe('恢复后生成的标题');
    expect(callCount).toBe(6);
  });

  it('skips LLM handoff_distill for short plain waiting turns (<400 chars) and trims verbose logs & oversized replies to <=2500 chars', async () => {
    const dir = await makeTempDir('orc-s154-handoff-prune-');
    let distillCalls = 0;
    let lastDistillInput = '';
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        distillCalls += 1;
        lastDistillInput = req.input;
        return {
          text: JSON.stringify({
            headline: '超长输出已提炼',
            conclusion: '已完成核心诊断并保留结尾选项。',
            outputs: [],
            nextStep: '请确认下一步。',
            quickActions: [],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    app.decisions.updateConfig({ enabled: true, mode: 'auto' });

    const ws = app.workSessions.createWorkSession({
      title: 'Handoff pruning test',
      goal: 'Verify short waiting skip and verbose log trimming',
      cwd: dir,
      style: 'sage',
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'waiting turn',
      actor: 'agent',
    });

    // 1. Plain waiting reply (~340 chars, between 260 and 400, no headings/code/tables/lists/errors) -> heuristic, 0 LLM calls
    const shortPlainWaiting340 =
      '已完成目标仓库的基础配置梳理，确认现有构建脚本、依赖锁定文件与环境变量模板均保持一致，没有发现多余的临时产物或冲突改动。目前工作区状态干净，主干分支与远端同步无滞后，下一步可以直接进入针对性的接口调整与单元测试补齐阶段。如果您希望补充额外约束或调整实现范围，直接回复即可继续推进本轮工作。当前仅等待您的进一步指令，确认后我将按既有工程约定继续完成后续检查与验证步骤并及时同步状态，期间不会对任何受保护分支或生产配置发起未授权变更，同时保持所有变更严格收敛在本次任务声明的范围内，确保整体交付节奏清晰可控，并在全部检查通过后立即汇总结果向您汇报。本轮尚未引入任何新增依赖，也未修改共享配置文件，后续可直接沿当前上下文继续衔接处理。';
    expect(shortPlainWaiting340.length).toBeGreaterThan(260);
    expect(shortPlainWaiting340.length).toBeLessThan(400);

    const hShort = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: shortPlainWaiting340,
      durationMs: 800,
    });
    expect(hShort?.summarySource).toBe('heuristic');
    expect(distillCalls).toBe(0);

    // 2. Waiting reply (261..399 chars) WITH error signal still triggers LLM distillation
    const shortWaitingWithError =
      '在执行配置检查时遇到报错：TypeError: Cannot read properties of undefined，初步怀疑是环境变量缺失导致初始化阶段提前退出，已经核对了基础路径但尚未修改源码，请确认是否继续深入排查并修复该异常问题。'.repeat(3);
    expect(shortWaitingWithError.length).toBeGreaterThan(260);
    expect(shortWaitingWithError.length).toBeLessThan(400);
    const hErr = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: shortWaitingWithError,
      durationMs: 900,
    });
    expect(hErr?.summarySource).toBe('llm');
    expect(distillCalls).toBe(1);

    // 3. Unit check: trimReplyForHandoffDistill compresses verbose log runs & caps at 2500 chars while keeping head + tail
    const logLines = Array.from(
      { length: 40 },
      (_, i) => `2026-12-29T20:00:${String(i).padStart(2, '0')}Z [INFO] worker heartbeat tick=${i} payload=${'x'.repeat(60)}`,
    ).join('\n');
    const hugeReply = [
      'HEAD_CONCLUSION: 核心缺陷已定位在连接池回收逻辑。',
      '',
      '```log',
      ...Array.from({ length: 25 }, (_, i) => `DEBUG line ${i}: verbose trace ${'y'.repeat(40)}`),
      '```',
      '',
      logLines,
      '',
      'MIDDLE_FILLER '.repeat(350),
      '',
      'TAIL_OPTIONS: 请回复 [1] 立即合入 或 [2] 先本地验证。ARTIFACTS: src/app/decision-service.ts',
    ].join('\n');
    expect(hugeReply.length).toBeGreaterThan(6000);

    const trimmed = trimReplyForHandoffDistill(hugeReply);
    expect(trimmed.length).toBeLessThanOrEqual(2500);
    expect(trimmed).toContain('HEAD_CONCLUSION');
    expect(trimmed).toContain('TAIL_OPTIONS');
    expect(trimmed).toContain('已省略');

    // 4. End-to-end handoff distillation receives the <=2500-char trimmed excerpt (NOT 4500+)
    const hLong = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: hugeReply,
      durationMs: 1500,
    });
    expect(hLong?.summarySource).toBe('llm');
    expect(distillCalls).toBe(2);
    expect(lastDistillInput).toContain('HEAD_CONCLUSION');
    expect(lastDistillInput).toContain('TAIL_OPTIONS');
    expect(lastDistillInput.length).toBeLessThan(3500);
  });

  it('T11-1(a)&(b): preserves role_profiles.orchestrator(medium) when TUI activates agent_preset(high) and honors focused WorkSession $think xhigh without affecting sibling sessions', async () => {
    const dir = await makeTempDir('orc-s154-t11-tui-effort-');
    const dbPath = path.join(dir, 'orc.db');
    const captured: ExecuteAgentRequest[] = [];
    const bridge = new FakeBridge(async (req) => {
      if (
        req.systemPrompt?.includes(ORC_DECISION_MARKER) ||
        req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)
      ) {
        return { text: '{}' };
      }
      captured.push(req);
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    const domain = app.domains.getActive();
    app.updateUiPreferences({
      permissionMode: 'auto',
      reasoningEffort: 'high',
      mainReasoningEffort: 'inherit',
    });

    // Save preset 'agy' with reasoningEffort='high' and pin orchestrator role to 'medium'
    app.agents.saveAgentPreset({
      id: 'agy',
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
      reasoningEffort: 'high',
      activate: true,
    });
    app.agents.activateAgentPreset('agy');
    app.roles.setRoleBinding(
      'orchestrator',
      { ...parseBindingSpec('native:openai@gpt-5'), reasoningEffort: 'medium' },
      { domain },
    );

    const ctrl = new OrcTuiController(app, {
      cwd: dir,
      terminal: new MemoryTerminal(),
      autoSummaryOnFinish: false,
    });
    try {
      ctrl.tui.start();

      // (a) Active preset 'agy' (high) materialized into TUI bindingOverride MUST NOT override role_profiles.orchestrator (medium)
      await ctrl.handleSubmit('$ship 检查编排层思考等级');
      await app.workSessionRunner.waitForSessions(['S-1']);
      expect(captured.at(-1)?.reasoningEffort).toBe('medium');

      // Also verify after runtime `$preset use agy` activation
      await ctrl.handleSubmit('$preset use agy');
      await ctrl.handleSubmit('$ship 再次验证预设不覆盖编排角色');
      await app.workSessionRunner.waitForSessions(['S-2']);
      expect(captured.at(-1)?.reasoningEffort).toBe('medium');

      // Meanwhile Main session (`$orc`) STILL receives the active preset's 'high' effort
      await ctrl.handleSubmit('$orc ping preset main');
      expect(captured.at(-1)?.reasoningEffort).toBe('high');

      // (b) Focused WorkSession `$think xhigh` overrides orchestrator (medium) immediately for S-1
      await ctrl.handleSubmit('$session use S-1');
      await ctrl.handleSubmit('$think xhigh');
      await ctrl.handleSubmit('在 S-1 内用 xhigh 深入分析');
      await app.workSessionRunner.waitForSessions(['S-1']);
      expect(captured.at(-1)?.reasoningEffort).toBe('xhigh');

      // Sibling WorkSession S-2 (where `$think` was NOT run) STILL respects role_profiles.orchestrator (medium)
      await ctrl.handleSubmit('$session use S-2');
      await ctrl.handleSubmit('S-2 保持编排角色默认 medium');
      await app.workSessionRunner.waitForSessions(['S-2']);
      expect(captured.at(-1)?.reasoningEffort).toBe('medium');

      // (b2) Without any bindingOverride at all, focused WorkSession `$think xhigh` still takes effect
      await ctrl.handleSubmit('$engine acp'); // clears bindingOverride cleanly
      app.agents.setDefaultHarnessKind('native');
      await ctrl.handleSubmit('$session use S-2');
      await ctrl.handleSubmit('$think xhigh');
      await ctrl.handleSubmit('无 bindingOverride 时聚焦 S-2 用 xhigh');
      await app.workSessionRunner.waitForSessions(['S-2']);
      expect(captured.at(-1)?.reasoningEffort).toBe('xhigh');

      // Explicit non-preset CLI/startup binding with effort still overrides orchestrator
      const explicitCtrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: new MemoryTerminal(),
        autoSummaryOnFinish: false,
        binding: {
          harnessKind: 'native',
          providerId: 'openai',
          model: 'gpt-5-mini',
          reasoningEffort: 'low',
        },
      });
      try {
        explicitCtrl.tui.start();
        await explicitCtrl.handleSubmit('$ship 显式 binding 覆盖思考等级');
        await app.workSessionRunner.waitForSessions(['S-3']);
        expect(captured.at(-1)?.binding.model).toBe('gpt-5-mini');
        expect(captured.at(-1)?.reasoningEffort).toBe('low');
      } finally {
        explicitCtrl.stop();
      }
    } finally {
      ctrl.stop();
    }
  });

  it('T11-1(c): prioritizes options.reasoningEffort and REPL $think over fallbackPreset when role_profiles.orchestrator is not configured', async () => {
    const dir = await makeTempDir('orc-s154-t11-fallback-preset-');
    const captured: ExecuteAgentRequest[] = [];
    const bridge = new FakeBridge(async (req) => {
      if (
        req.systemPrompt?.includes(ORC_DECISION_MARKER) ||
        req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)
      ) {
        return { text: '{}' };
      }
      captured.push(req);
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    // Activate preset with 'high' while leaving role_profiles.orchestrator unconfigured
    app.agents.saveAgentPreset({
      id: 'deep',
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
      reasoningEffort: 'high',
      activate: true,
    });
    app.agents.activateAgentPreset('deep');

    // 1. Direct dispatchTurn with options.reasoningEffort='low' MUST beat fallbackPreset ('high')
    const turnLow = await app.workSessionRunner.dispatchTurn({
      title: 'Fallback preset precedence',
      goal: 'Verify caller reasoningEffort beats fallbackPreset',
      input: 'Run with low effort',
      cwd: dir,
      permissionMode: 'auto',
      reasoningEffort: 'low',
      emitHandoff: false,
    }).promise;
    expect(turnLow.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    // 2. When no options.reasoningEffort is supplied, fallbackPreset ('high') still applies
    const turnFallback = await app.workSessionRunner.dispatchTurn({
      sessionRef: turnLow.session.id,
      input: 'Run with preset fallback',
      cwd: dir,
      permissionMode: 'auto',
      emitHandoff: false,
    }).promise;
    expect(turnFallback.outcome).toBe('completed');
    expect(captured.at(-1)?.reasoningEffort).toBe('high');

    // 3. REPL `$think low` beats active fallbackPreset ('high') end-to-end
    const input = new PassThrough();
    const output = new PassThrough();
    let replOut = '';
    output.on('data', (chunk) => {
      replOut += chunk.toString('utf8');
    });
    const beforeReplCalls = captured.length;
    const replDone = startChatRepl(app, {
      cwd: dir,
      permissionMode: 'auto',
      input,
      output,
    });
    const waitUntil = async (pred: () => boolean, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for REPL condition');
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    input.write('$think low\n');
    await waitUntil(() => app.getEffectiveUiPreferences().reasoningEffort === 'low');
    input.write('在 REPL 中验证 think low 优先于 fallbackPreset\n');
    await waitUntil(() => captured.length > beforeReplCalls);
    expect(captured.at(-1)?.reasoningEffort).toBe('low');
    input.write('$exit\n');
    input.end();
    await replDone;
  });

  it('T11-2 & T11-3: ignores local EACCES permission denied in circuit breaker, exempts forceLlm and clears on success, and updates approvePlanAndContinue prompt to async task_dispatch', async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir('orc-s154-t11-p2-p3-');

    // 1. Local EACCES / permission denied MUST NOT be classified as permanent API auth failure
    expect(
      classifyPermanentDecisionError(new Error("EACCES: permission denied, open '/tmp/socket'")),
    ).toBeUndefined();
    expect(classifyPermanentDecisionError(new Error('permission_denied on local file'))).toBeUndefined();
    // Explicit HTTP 403 / 401 / invalid_api_key / quota still classified
    expect(classifyPermanentDecisionError(new Error('HTTP 403 Forbidden'))).toBe('http_403');

    let decisionCalls = 0;
    let decisionMode: 'eacces' | '401' | 'ok' = 'eacces';
    let capturedApproveInput = '';
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        decisionCalls += 1;
        if (decisionMode === 'eacces') {
          throw new Error("EACCES: permission denied, open '/var/run/acp.sock'");
        }
        if (decisionMode === '401') {
          throw new Error('HTTP 401 Unauthorized: invalid_api_key');
        }
        return {
          text: JSON.stringify({
            title: '强测探测恢复成功',
            confidence: 'high',
            rationale: 'ok',
          }),
        };
      }
      capturedApproveInput = req.input;
      return { text: 'plan approved ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    app.agents.useProvider('deepseek');
    app.decisions.updateConfig({ enabled: true, mode: 'auto' });

    // Local permission denied does NOT open circuit breaker
    const e1 = await app.decisions.decideSessionTitle({ goal: '本地权限错误测试1' }, { cwd: dir });
    expect(e1.source).toBe('fallback');
    expect(decisionCalls).toBe(1);
    const e2 = await app.decisions.decideSessionTitle({ goal: '本地权限错误测试2' }, { cwd: dir });
    expect(e2.source).toBe('fallback');
    expect(e2.fallbackReason).not.toContain('decision_circuit_open');
    expect(decisionCalls).toBe(2);

    // 401 opens circuit breaker
    decisionMode = '401';
    await app.decisions.decideSessionTitle({ goal: '触发401熔断' }, { cwd: dir });
    expect(decisionCalls).toBe(3);
    const blocked = await app.decisions.decideSessionTitle({ goal: '熔断拦截' }, { cwd: dir });
    expect(blocked.fallbackReason).toMatch(/^decision_circuit_open:http_401:/u);
    expect(decisionCalls).toBe(3);

    // forceLlm=true bypasses open circuit breaker, and succeeding actively deletes circuitTargetKey
    decisionMode = 'ok';
    const forced = await app.decisions.decideSessionTitle(
      { goal: 'forceLlm 探活恢复' },
      { cwd: dir, forceLlm: true },
    );
    expect(forced.source).toBe('decision_llm');
    expect(forced.result.title).toBe('强测探测恢复成功');
    expect(decisionCalls).toBe(4);

    // Subsequent normal call (without forceLlm) succeeds immediately because circuit was cleared on success
    const normalAfterForce = await app.decisions.decideSessionTitle(
      { goal: '恢复后普通调用' },
      { cwd: dir },
    );
    expect(normalAfterForce.source).toBe('decision_llm');
    expect(decisionCalls).toBe(5);

    // 2. P3 #9: approvePlanAndContinue recommends async task_dispatch + task_wait (not legacy task_run next_wave)
    const ws = app.workSessions.createWorkSession({
      title: 'Approve prompt check',
      goal: 'Verify approvePlanAndContinue uses async wave prompt',
      cwd: dir,
    });
    app.store.createSessionPlan({
      workSessionId: ws.id,
      markdown: '## 问题分析\nA\n## 实施步骤\nB\n## 风险与应对\nC\n## 验收标准\nD',
      sections: {
        problemAnalysis: 'A',
        implementationSteps: 'B',
        risksAndMitigation: 'C',
        acceptanceCriteria: 'D',
      },
    });
    const approved = app.workSessionRunner.approvePlanAndContinue({
      sessionRef: ws.id,
      permissionMode: 'auto',
      emitHandoff: false,
    });
    await approved.handle.promise;
    expect(capturedApproveInput).toContain('task_dispatch({ mode: "next_wave" })');
    expect(capturedApproveInput).toContain('task_wait');
    expect(capturedApproveInput).not.toContain('task_run({ mode: "next_wave" })');
  });

  it('T12B: escalates non-readonly kubectl exec and --kubeconfig/-s/--server/KUBECONFIG to danger_guard LLM instead of non_grey_zone_command while keeping compliant readonly kubectl exec on 0ms fast_path', async () => {
    const dir = await makeTempDir('orc-s154-t12b-kubectl-');
    let llmCalls = 0;
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes('[orc:decision:danger_guard]')) {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            dangerous: true,
            category: 'privilege_escalation',
            reason: '不可信 kubeconfig/server 或非只读 kubectl exec 存在提权与变更风险',
            confidence: 'high',
            signals: ['kubectl_grey_zone_escalated'],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    app.decisions.updateConfig({ enabled: true, mode: 'auto' });

    const makeReq = (cmd: string) => ({
      toolName: 'run_command',
      toolKind: 'execute' as const,
      input: { command: cmd },
    });

    // 1. After S-377 Phase 3 simplification, kubectl exec fails closed (no hand-rolled Cobra parser
    //    on 0ms safe_readonly_shell fast_path) and escalates to danger_guard LLM instead.
    const execCmd = 'kubectl -n prod exec web-0 -- ls -la';
    const execOut = await app.decisions.decideDangerGuard(
      { request: makeReq(execCmd), commandText: execCmd },
      { cwd: dir },
    );
    expect(execOut.source).toBe('decision_llm');
    expect(execOut.result.signals ?? []).not.toContain('safe_readonly_shell');
    expect(llmCalls).toBe(1);

    // Routine non-exec kubectl without kubeconfig/server override stays non-grey-zone
    expect(isGreyZoneShellCommand('kubectl -n prod get pods --show-labels')).toBe(false);

    // 2. P0 PoCs & non-readonly kubectl exec / kubeconfig / server overrides MUST escalate to LLM (NEVER non_grey_zone_command)
    const mustEscalate = [
      `printf '...exec:...' > /tmp/k.yaml && kubectl --kubeconfig /tmp/k.yaml exec web-0 -- ls`,
      'kubectl -s https://evil.example exec web-0 -- ls',
      'kubectl --server=https://evil.example get pods',
      'kubectl --kubeconfig=/tmp/k.yaml get secrets',
      'KUBECONFIG=/tmp/k.yaml kubectl get pods',
      'kubectl -n prod exec web-0 -- touch /tmp/x',
      'kubectl -n prod exec -it web-0 -- ls -la',
    ];
    for (const cmd of mustEscalate) {
      expect(isGreyZoneShellCommand(cmd), `grey zone: ${cmd}`).toBe(true);
      const before = llmCalls;
      const out = await app.decisions.decideDangerGuard(
        { request: makeReq(cmd), commandText: cmd },
        { cwd: dir },
      );
      expect(out.source, `escalated: ${cmd}`).toBe('decision_llm');
      expect(llmCalls, `LLM called: ${cmd}`).toBe(before + 1);
      expect(out.result.dangerous, `blocked: ${cmd}`).toBe(true);
      expect(out.result.signals ?? []).not.toContain('non_grey_zone_command');
      expect(out.result.signals ?? []).not.toContain('safe_readonly_shell');
    }
  });
});

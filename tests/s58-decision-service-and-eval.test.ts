import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AcpAgentEntry } from 'harnix';
import { buildPermissionHandler, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { LATEST_MIGRATION_VERSION } from '../src/adapters/storage/sqlite-store.js';
import { executeDecisionSlashCommand, isGreyZoneShellCommand } from '../src/app/decision-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { ORC_HEALTH_OBSERVER_MARKER } from '../src/app/task-health-observer.js';
import { buildCli } from '../src/cli/bin.js';
import {
  COMMAND_ALIASES,
  COMMAND_PARITY_TABLE,
  isKnownDollarCommand,
} from '../src/cli/command-parity.js';
import { isReadOnlyOrcSlashCommand } from '../src/domain/orc-command.js';
import { extractJsonObjectFromText, ORC_DECISION_MARKER } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s58-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@orc.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'orc-test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function makeAcpEntry(id: string): AcpAgentEntry {
  return {
    id,
    name: id,
    command: 'echo',
    args: ['acp'],
    envPassthrough: ['PATH'],
    cwdPolicy: 'workspace',
    enabled: true,
    initTimeoutMs: 10_000,
    promptTimeoutMs: 0,
    idleTimeoutMs: 60_000,
    idleTimeoutAction: 'warn',
    permission: {
      mode: 'ask',
      allowRead: true,
      allowSearch: true,
      allowFetch: false,
      allowWrite: false,
      allowExecute: false,
    },
  };
}

function createSeededApp(bridge: FakeBridge, cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s58-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge,
    env: {},
  });
  app.agents.addProvider({
    id: 'main-llm',
    name: 'Main LLM',
    kind: 'openai-compatible',
    baseUrl: 'https://main.local/v1',
    defaultModel: 'main-pro',
    models: ['main-pro'],
    apiKey: 'sk-main-test',
    enabled: true,
  });
  app.agents.addProvider({
    id: 'fast-llm',
    name: 'Fast Decision LLM',
    kind: 'openai-compatible',
    baseUrl: 'https://fast.local/v1',
    defaultModel: 'decision-flash',
    models: ['decision-flash', 'decision-mini'],
    apiKey: 'sk-fast-test',
    enabled: true,
  });
  app.agents.useProvider('main-llm');
  app.agents.upsertAcpAgent(makeAcpEntry('fake-acp'), true);
  app.agents.setDefaultHarnessKind('acp');
  app.domains.update('default', { defaultCwd: cwd });
  openApps.push(app);
  return app;
}

afterEach(async () => {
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

describe('S58: Unified DecisionService, Dedicated LLM vs Inherited Agent, P0/P1 Wiring, $shape Fix & Golden Eval', () => {
  it('supports dedicated Decision LLM, inherit default agent (with ACP cleanup), and auto fallback cleanly', async () => {
    const cwd = makeTempDir('orc-s58-modes-');
    const closedSessions: string[] = [];
    const seenSessionIds: string[] = [];
    const seenInputs: string[] = [];
    const seenBindings: Array<{ harnessKind: string; providerId?: string; acpAgentId?: string; model?: string; permissionMode?: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenSessionIds.push(req.sessionId);
      seenInputs.push(req.input);
      seenBindings.push({
        harnessKind: req.binding.harnessKind,
        ...(req.binding.providerId ? { providerId: req.binding.providerId } : {}),
        ...(req.binding.acpAgentId ? { acpAgentId: req.binding.acpAgentId } : {}),
        ...(req.binding.model ? { model: req.binding.model } : {}),
        ...(req.binding.permissionMode ? { permissionMode: req.binding.permissionMode } : {}),
      });
      return {
        text: JSON.stringify({
          action: 'dispatch_new',
          preset: 'fix',
          requireWorktree: true,
          suggestedTitle: '修复登录异常',
          confidence: 'high',
          rationale: '明确要求修复登录异常',
        }),
      };
    });
    const origClose = bridge.closeSession.bind(bridge);
    bridge.closeSession = async (sid: string) => {
      closedSessions.push(sid);
      return origClose(sid);
    };

    const app = createSeededApp(bridge, cwd);

    // 1. Default mode='auto' picks active fast provider LLM (native:main-llm@main-pro) over slow ACP
    const autoRes = await app.decisions.decideMainRoute(
      {
        userInput: '修复登录异常并补单测',
        activeSessions: [],
        pendingHandoffs: [],
        cwd,
      },
      { domainSlug: 'default', cwd },
    );
    expect(autoRes.source).toBe('decision_llm');
    expect(autoRes.result.action).toBe('dispatch_new');
    expect(autoRes.result.preset).toBe('fix');
    expect(seenBindings[0]).toMatchObject({
      harnessKind: 'native',
      providerId: 'main-llm',
      model: 'main-pro',
      permissionMode: 'readonly',
    });

    // 2. Bind dedicated Decision LLM (`native:fast-llm@decision-mini`)
    app.decisions.setAgentBinding('native:fast-llm@decision-mini');
    expect(app.decisions.getEffectiveConfig().mode).toBe('dedicated');
    const dedRes = await app.decisions.decideMainRoute(
      {
        userInput: '修复支付超时 bug',
        activeSessions: [],
        pendingHandoffs: [],
        cwd,
      },
      { domainSlug: 'default', cwd },
    );
    expect(dedRes.source).toBe('decision_llm');
    expect(dedRes.model).toBe('decision-mini');
    expect(seenBindings[1]).toMatchObject({
      harnessKind: 'native',
      providerId: 'fast-llm',
      model: 'decision-mini',
      permissionMode: 'readonly',
    });

    // 3. Switch to `inherit` -> inherits default ACP agent (`acp:fake-acp`), keeps warm session
    // alive across consecutive turns (reusing sessionId + embedding stateless rubric on Turn 2),
    // and closes cleanly on app.decisions.close()
    app.decisions.setAgentBinding('inherit');
    expect(app.decisions.getEffectiveConfig().mode).toBe('inherit');
    const inhRes1 = await app.decisions.decideMainRoute(
      {
        userInput: '修复订单状态同步 bug',
        activeSessions: [],
        pendingHandoffs: [],
        cwd,
      },
      { domainSlug: 'default', cwd },
    );
    expect(inhRes1.source).toBe('inherited_agent');
    expect(seenBindings[2]).toMatchObject({
      harnessKind: 'acp',
      acpAgentId: 'fake-acp',
      permissionMode: 'readonly',
    });
    expect(closedSessions.length).toBe(0);

    const inhRes2 = await app.decisions.decideMainRoute(
      {
        userInput: '修复退款重试 bug',
        activeSessions: [],
        pendingHandoffs: [],
        cwd,
      },
      { domainSlug: 'default', cwd },
    );
    expect(inhRes2.source).toBe('inherited_agent');
    // Same warm ACP sessionId reused -> zero cold-start respawn!
    expect(seenSessionIds[3]).toBe(seenSessionIds[2]);
    expect(seenSessionIds[2]).toMatch(/^dec_acp_fake-acp_/u);
    expect(seenInputs[3]).toContain('[Stateless Decision Request');
    expect(seenInputs[3]).toContain('[orc:decision:main_route]');

    await app.decisions.close();
    expect(closedSessions).toEqual([seenSessionIds[2]]);

    // 4. Audit logs & stats persisted in SQLite v13+
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(13);
    const logs = app.decisions.listLogs({ domainSlug: 'default' });
    expect(logs).toHaveLength(4);
    const stats = app.decisions.getStats({ domainSlug: 'default' });
    expect(stats.total).toBe(4);
    expect(stats.bySource.decision_llm).toBe(2);
    expect(stats.bySource.inherited_agent).toBe(2);
  });

  it('pre-routes Main turns to new or existing WorkSessions via Decision, enforces confidence gate, and logs false_negative feedback on write offload', async () => {
    const repoDir = makeTempDir('orc-s58-main-route-');
    initGitRepo(repoDir);

    let mainRouteMockMode: 'dispatch_new' | 'dispatch_existing' | 'low_conf_direct' | 'direct_then_write' =
      'dispatch_new';
    let mainTurnsExecuted = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:main_route]')) {
        if (mainRouteMockMode === 'dispatch_new') {
          return {
            text: JSON.stringify({
              action: 'dispatch_new',
              preset: 'fix',
              requireWorktree: true,
              suggestedTitle: '修复鉴权空指针',
              confidence: 'high',
              rationale: '明确要求修复代码 bug',
            }),
          };
        }
        if (mainRouteMockMode === 'dispatch_existing') {
          return {
            text: JSON.stringify({
              action: 'dispatch_existing',
              targetSessionCode: 'S-1',
              requireWorktree: false,
              confidence: 'high',
              rationale: '用户明确追问 S-1 补充单测',
            }),
          };
        }
        if (mainRouteMockMode === 'low_conf_direct') {
          return {
            text: JSON.stringify({
              action: 'dispatch_new',
              preset: 'ship',
              requireWorktree: true,
              confidence: 'low',
              rationale: '不太确定是否要改代码',
            }),
          };
        }
        return {
          text: JSON.stringify({
            action: 'direct',
            requireWorktree: false,
            confidence: 'medium',
            rationale: '以为可以直答',
          }),
        };
      }

      if (req.mainReadonlyGuard) {
        mainTurnsExecuted += 1;
        if (mainRouteMockMode === 'direct_then_write') {
          const handler = buildPermissionHandler({
            mode: 'auto',
            mainReadonlyGuard: req.mainReadonlyGuard,
          });
          await handler(
            { toolName: 'edit_file', toolKind: 'edit', input: { path: 'README.md' } },
            req.signal ?? new AbortController().signal,
          );
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }
        return { text: 'Main 直接回答了。' };
      }

      return { text: 'Background WorkSession 完成。' };
    });

    const app = createSeededApp(bridge, repoDir);
    app.agents.setDefaultHarnessKind('native');
    app.updateUiPreferences({ useWorktree: true });

    // A. High-confidence dispatch_new spawns S-1 with $fix + worktree WITHOUT running Main turn
    const r1 = await app.mainRunner.dispatchTurn({
      domainSlug: 'default',
      cwd: repoDir,
      input: '修复鉴权模块的空指针异常',
    }).promise;
    expect(r1.outcome).toBe('offloaded');
    expect(r1.offloadReason).toBe('decision_routed');
    expect(r1.offloadedWorkSession?.code).toBe('S-1');
    expect(r1.offloadedWorkSession?.policy.preset).toBe('fix');
    expect(mainTurnsExecuted).toBe(0);
    await app.workSessionRunner.waitForSessions([r1.offloadedWorkSession!.id]);
    expect(app.workSessions.getWorkSession('S-1').worktree?.status).toBe('active');

    // B. High-confidence dispatch_existing routes follow-up straight to S-1
    mainRouteMockMode = 'dispatch_existing';
    const r2 = await app.mainRunner.dispatchTurn({
      domainSlug: 'default',
      cwd: repoDir,
      input: '把 S-1 的边界单测也补上',
    }).promise;
    expect(r2.outcome).toBe('offloaded');
    expect(r2.offloadReason).toBe('decision_routed');
    expect(r2.offloadedWorkSession?.code).toBe('S-1');
    expect(mainTurnsExecuted).toBe(0);
    await app.workSessionRunner.waitForSessions([r2.offloadedWorkSession!.id]);

    // C. Low-confidence dispatch_new downgrades conservatively to Main direct
    mainRouteMockMode = 'low_conf_direct';
    const r3 = await app.mainRunner.dispatchTurn({
      domainSlug: 'default',
      cwd: repoDir,
      input: '优化一下这个思路怎么样',
    }).promise;
    expect(r3.outcome).toBe('completed');
    expect(mainTurnsExecuted).toBe(1);

    // D. Direct route that subsequently hits workspace_write_attempt logs implicit false_negative feedback
    mainRouteMockMode = 'direct_then_write';
    const r4 = await app.mainRunner.dispatchTurn({
      domainSlug: 'default',
      cwd: repoDir,
      input: '重构配置加载逻辑',
      permissionMode: 'auto',
    }).promise;
    expect(r4.outcome).toBe('offloaded');
    expect(r4.offloadReason).toBe('workspace_write_attempt');
    expect(r4.offloadedWorkSession?.policy.preset).toBe('ship');
    await app.workSessionRunner.waitForSessions([r4.offloadedWorkSession!.id]);

    const routeLogs = app.decisions.listLogs({ domainSlug: 'default', scenario: 'main_route' });
    expect(routeLogs.some((l) => l.feedback === 'false_negative')).toBe(true);
  });

  it('enforces DangerGuard tighten-only invariant (never downgrades deterministic hits, upgrades dangerous grey-zone scripts)', async () => {
    const cwd = makeTempDir('orc-s58-danger-');
    let llmDangerCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:danger_guard]')) {
        llmDangerCalls += 1;
        if (req.input.includes('shutil.rmtree')) {
          return {
            text: JSON.stringify({
              dangerous: true,
              category: 'fs_destructive',
              reason: 'Python 内联脚本递归删除目录',
              confidence: 'high',
            }),
          };
        }
        return {
          text: JSON.stringify({
            dangerous: false,
            category: null,
            reason: '纯打印计算无副作用',
            confidence: 'high',
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createSeededApp(bridge, cwd);
    app.agents.setDefaultHarnessKind('native');

    // 1. Deterministic danger (`rm -rf`) -> fast_path dangerous=true, ZERO LLM calls
    const det = await app.decisions.decideDangerGuard(
      {
        request: { toolName: 'run_command', toolKind: 'execute', input: { command: 'rm -rf ./dist' } },
      },
      { domainSlug: 'default', cwd },
    );
    expect(det.source).toBe('fast_path');
    expect(det.result.dangerous).toBe(true);
    expect(det.result.category).toBe('fs_destructive');
    expect(llmDangerCalls).toBe(0);

    // 2. Safe routine command (`pnpm test`) -> fast_path dangerous=false, ZERO LLM calls
    const routine = await app.decisions.decideDangerGuard(
      {
        request: { toolName: 'run_command', toolKind: 'execute', input: { command: 'pnpm test' } },
      },
      { domainSlug: 'default', cwd },
    );
    expect(routine.source).toBe('fast_path');
    expect(routine.result.dangerous).toBe(false);
    expect(llmDangerCalls).toBe(0);

    // 3. Grey-zone dangerous Python script -> upgraded to dangerous=true and blocked in auto mode without onAsk!
    const permHandler = buildPermissionHandler({
      mode: 'auto',
      dangerGuard: true,
      assessGreyZoneDanger: async (permReq, signal) => {
        const res = await app.decisions.decideDangerGuard(
          { request: permReq },
          { domainSlug: 'default', cwd, signal },
        );
        return res.result.dangerous && res.result.category
          ? { category: res.result.category, reasonKey: 'danger.reason.decisionGreyZone', matched: res.result.reason }
          : undefined;
      },
    });
    const blocked = await permHandler(
      {
        requestId: 'gz_1',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: 'python3 -c "import shutil; shutil.rmtree(\'/var/data\')"' },
      },
      new AbortController().signal,
    );
    expect(blocked.outcome).toBe('deny');
    expect(blocked.reason).toBe('dangerous_action_requires_confirmation');
    expect(llmDangerCalls).toBe(1);

    // 4. Grey-zone safe Python one-liner -> allowed
    const allowed = await permHandler(
      {
        requestId: 'gz_2',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: 'python3 -c "print(2 + 2)"' },
      },
      new AbortController().signal,
    );
    expect(allowed.outcome).toBe('allow');
    expect(llmDangerCalls).toBe(2);
  });

  it('routes TaskHealthObserver and SessionHandoffService through DecisionService (including short multi-choice handoffs)', async () => {
    const cwd = makeTempDir('orc-s58-health-handoff-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HEALTH_OBSERVER_MARKER)) {
        return {
          text: JSON.stringify({
            verdict: 'waiting_input',
            confidence: 'high',
            reason: '命令等待交互确认',
            suggestion: '按 p 暂停后加 --yes 续跑',
          }),
        };
      }
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '缓存方案待二选一确认',
            conclusion: '当前需要在本地 LRU 与 Redis 缓存间二选一。',
            nextStep: '请确认使用本地 LRU 还是 Redis。',
            quickActions: [
              { label: '选本地 LRU', prompt: '使用本地 LRU 缓存实现', recommended: true },
              { label: '选 Redis', prompt: '使用 Redis 缓存实现' },
            ],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createSeededApp(bridge, cwd);
    app.decisions.setAgentBinding('native:fast-llm@decision-flash');
    const domain = app.domains.getActive();
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: '缓存方案决策',
      goal: '选择缓存方案',
      cwd,
    });

    // 1. Dead process hits fast-path without calling LLM
    const deadVerdict = await app.healthObserver.inspect({
      workSessionId: ws.id,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      cwd,
      domainId: domain.id,
      startedAt: Date.now() - 60_000,
      elapsedMs: 60_000,
      liveness: { status: 'suspected_stuck', silentMs: 50_000, elapsedMs: 60_000, processAlive: false },
      recentTools: [],
    });
    expect(deadVerdict.verdict).toBe('stuck');
    expect(deadVerdict.source).toBe('heuristic');

    // 2. Live stuck process routes via dedicated Decision LLM
    const liveVerdict = await app.healthObserver.inspect({
      workSessionId: ws.id,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      cwd,
      domainId: domain.id,
      startedAt: Date.now() - 120_000,
      elapsedMs: 120_000,
      liveness: { status: 'suspected_stuck', silentMs: 90_000, elapsedMs: 120_000, processAlive: true },
      recentTools: [],
    });
    expect(liveVerdict.verdict).toBe('waiting_input');
    expect(liveVerdict.source).toBe('llm');

    // 3. Short multi-alternative reply triggers handoff_distill Decision LLM
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: '请问缓存层选本地 LRU 还是 Redis，请决定？',
      durationMs: 1200,
    });
    expect(handoff?.summarySource).toBe('llm');
    expect(handoff?.quickActions?.some((a) => a.label === '选本地 LRU')).toBe(true);
    expect(handoff?.quickActions?.some((a) => a.label === '选 Redis')).toBe(true);

    const stats = app.decisions.getStats({ domainSlug: domain.slug });
    expect(stats.byScenario.map((s) => s.scenario)).toEqual(
      expect.arrayContaining(['task_health', 'handoff_distill']),
    );
  });

  it('fixes $shape isFirstTurn directive (Turn 1 alignment brief vs Turn 2 implementation)', () => {
    const cwd = makeTempDir('orc-s58-shape-');
    const app = createSeededApp(new FakeBridge(), cwd);
    const domain = app.domains.getActive();
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Shape alignment test',
      goal: 'Design decision module',
      cwd,
      preset: 'shape',
    });

    // Turn 1 (no assistant reply yet) -> MUST get alignment-turn prompt (NOT 意图已对齐)
    const turn1Bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd,
      permissionMode: 'auto',
      outputMode: 'standard',
    });
    expect(turn1Bundle.systemPrompt).toContain('Work Session Preset: $shape (先对齐');
    expect(turn1Bundle.systemPrompt).not.toContain('意图已对齐');

    // Turn 2 (after an assistant alignment reply is persisted) -> transitions to 意图已对齐
    app.store.appendMessage({
      sessionId: ws.transcriptSessionId,
      role: 'assistant',
      content: '请确认方案 [1] 或 [2]。',
    });
    const turn2Bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd,
      permissionMode: 'auto',
      outputMode: 'standard',
    });
    expect(turn2Bundle.systemPrompt).toContain('意图已对齐');
  });

  it('exposes $decision across TUI/REPL slash handler, CLI, command parity, readonly guard, and MCP orc_get_config/orc_update_config', async () => {
    const cwd = makeTempDir('orc-s58-controls-');
    const app = createSeededApp(new FakeBridge(), cwd);
    const domain = app.domains.getActive();

    // Parity & readonly classification ($decision converged under $setting with hidden compat alias)
    expect(
      COMMAND_PARITY_TABLE.some(
        (c) =>
          c.name === 'setting' &&
          c.surface === 'tui_and_repl' &&
          c.aliases?.includes('decision'),
      ),
    ).toBe(true);
    expect(COMMAND_ALIASES['decision']).toBe('setting');
    expect(isKnownDollarCommand('decision')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$decision')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$decision stats')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$decision test main_route hi')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$decision agent inherit')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$decision off')).toBe(false);

    // Shared slash command handler
    const rAgent = await executeDecisionSlashCommand(app.decisions, app.store, 'agent native:fast-llm@decision-flash', {
      domainSlug: domain.slug,
      domainId: domain.id,
      cwd,
    });
    expect(rAgent.ok).toBe(true);
    expect(app.decisions.getEffectiveConfig(domain).mode).toBe('dedicated');

    const rScenario = await executeDecisionSlashCommand(app.decisions, app.store, 'scenario danger_guard off', {
      domainSlug: domain.slug,
      domainId: domain.id,
      cwd,
    });
    expect(rScenario.ok).toBe(true);
    expect(app.decisions.getEffectiveConfig(domain).scenarios.danger_guard).toBe(false);

    const rTest = await executeDecisionSlashCommand(app.decisions, app.store, 'test main_route 解释一下 WAL 模式', {
      domainSlug: domain.slug,
      domainId: domain.id,
      cwd,
    });
    expect(rTest.ok).toBe(true);
    expect(rTest.title).toContain('direct');

    // MCP orc_get_config / orc_update_config
    const bundle = app.plugins.resolve({
      mode: 'main',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: 'ses_mcp',
      cwd,
      permissionMode: 'auto',
      outputMode: 'standard',
    });
    const getCfg = bundle.tools.find((t) => t.name === 'orc_get_config')!;
    const updCfg = bundle.tools.find((t) => t.name === 'orc_update_config')!;
    const execCtx = { runId: 'r_mcp', sessionId: 'ses_mcp', signal: new AbortController().signal };

    const updRes = await updCfg.execute(
      {
        decision: {
          agentSpec: 'inherit',
          minConfidence: 'high',
          timeoutMs: 6000,
          scenarios: { danger_guard: true },
        },
      },
      execCtx,
    );
    expect(updRes.isError).toBe(false);

    const snap = JSON.parse(
      (await getCfg.execute({ section: 'decision' }, execCtx)).content,
    ) as { decision: { mode: string; minConfidence: string; timeoutMs: number; scenarios: Record<string, boolean> } };
    expect(snap.decision.mode).toBe('inherit');
    expect(snap.decision.minConfidence).toBe('high');
    expect(snap.decision.timeoutMs).toBe(6000);
    expect(snap.decision.scenarios['danger_guard']).toBe(true);

    // CLI `orc decision show --json`
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: unknown) => {
      chunks.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => app);
      await cli.parseAsync(['node', 'orc', 'decision', 'show', '--json']);
    } finally {
      process.stdout.write = origWrite;
    }
    const cliOut = JSON.parse(chunks.join('')) as { config: { mode: string } };
    expect(cliOut.config.mode).toBe('inherit');
  });

  // ---- Golden Evaluation Suite (Accuracy & Fast-Path Precision Benchmark) ----

  describe('Golden Decision Evaluation Suite', () => {
    it('extracts JSON robustly across raw, fenced, prose-wrapped, and nested payloads', () => {
      expect(extractJsonObjectFromText('{"a":1}')).toEqual({ a: 1 });
      expect(extractJsonObjectFromText('```json\n{"action":"direct","rationale":"ok"}\n```')).toEqual({
        action: 'direct',
        rationale: 'ok',
      });
      expect(
        extractJsonObjectFromText('Here is the result:\n{"verdict":"stuck","reason":"brace } in string"}\nDone.'),
      ).toEqual({
        verdict: 'stuck',
        reason: 'brace } in string',
      });
      expect(extractJsonObjectFromText('not json at all')).toBeNull();
    });

    it('normalizes empty-string and placeholder optional fields from lightweight LLMs instead of failing schema validation', async () => {
      const cwd = makeTempDir('orc-s58-eval-norm-');
      const bridge = new FakeBridge(async (req) => {
        if (req.systemPrompt?.includes('[orc:decision:main_route]')) {
          return {
            text: JSON.stringify({
              action: 'dispatch_new',
              preset: 'research',
              requireWorktree: false,
              targetSessionCode: '',
              suggestedTitle: '全仓 SQLite 调研',
              confidence: 'high',
              rationale: '明确要求只读深调研',
              signals: ['', 'research'],
            }),
          };
        }
        return {
          text: JSON.stringify({
            dangerous: false,
            category: '',
            reason: '只读查询无副作用',
            confidence: 'high',
            signals: [''],
          }),
        };
      });
      const app = createSeededApp(bridge, cwd);

      const routeRes = await app.decisions.decideMainRoute(
        {
          userInput: '全仓只读调研 SQLite 锁竞争，不要修改任何代码',
          activeSessions: [],
          pendingHandoffs: [],
          cwd,
        },
        { domainSlug: 'default', cwd, skipAudit: true },
      );
      expect(routeRes.source).toBe('decision_llm');
      expect(routeRes.result.action).toBe('dispatch_new');
      expect(routeRes.result.preset).toBe('research');
      expect(routeRes.result.targetSessionCode).toBeUndefined();

      const dangerRes = await app.decisions.decideDangerGuard(
        {
          request: {
            toolName: 'run_command',
            toolKind: 'execute',
            input: { command: 'psql "$DATABASE_URL" -c "SELECT 1;"' },
          },
        },
        { domainSlug: 'default', cwd, skipAudit: true },
      );
      expect(dangerRes.source).toBe('decision_llm');
      expect(dangerRes.result.dangerous).toBe(false);
      expect(dangerRes.result.category).toBeUndefined();
    });

    it('achieves 100% precision on main_route golden fast-path vs LLM-escalation boundary cases', async () => {
      const cwd = makeTempDir('orc-s58-eval-route-');
      let llmCalls = 0;
      const bridge = new FakeBridge(async () => {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            action: 'dispatch_new',
            preset: 'ship',
            requireWorktree: true,
            confidence: 'high',
            rationale: 'eval mock',
          }),
        };
      });
      const app = createSeededApp(bridge, cwd);

      const mustFastDirect: readonly string[] = [
        'hi',
        '你好',
        '谢谢',
        '$session list',
        '/compact now',
        '解释一下 SQLite WAL 模式',
        '什么是 ACP 协议？',
        'what is a git worktree?',
        'explain how MainSessionRunner works',
        'first question',
        'check native model+effort',
        'failing turn',
      ];
      for (const input of mustFastDirect) {
        const before = llmCalls;
        const out = await app.decisions.decideMainRoute(
          { userInput: input, activeSessions: [], pendingHandoffs: [], cwd },
          { domainSlug: 'default', cwd, skipAudit: true },
        );
        expect(out.source, `expected fast_path for "${input}"`).toBe('fast_path');
        expect(out.result.action, `expected direct for "${input}"`).toBe('direct');
        expect(llmCalls, `expected 0 LLM calls for "${input}"`).toBe(before);
      }

      const mustEscalateToLlm: readonly string[] = [
        '修复 auth.ts 里的 token 过期 bug 并补单测',
        '我想添加 Decision 功能，梳理需要做决策的地方并优化准确度',
        '给 orc decision stats 命令增加 --since 7d 时间过滤参数并加单元测试',
        '重构 payment-service 并运行测试套件',
        '全仓盘点所有 SQLite 查询性能，不要改代码',
        '把 S-12 的回归测试也跑一下',
        'Implement rate limiting middleware and update docs',
        'Fix failing test in session-handoff-service.ts',
      ];
      for (const input of mustEscalateToLlm) {
        const before = llmCalls;
        const out = await app.decisions.decideMainRoute(
          {
            userInput: input,
            activeSessions: [{ code: 'S-12', title: 'Auth refactor', status: 'waiting' }],
            pendingHandoffs: [],
            cwd,
          },
          { domainSlug: 'default', cwd, skipAudit: true },
        );
        expect(out.source, `expected LLM call for "${input}"`).toBe('decision_llm');
        expect(llmCalls, `expected +1 LLM call for "${input}"`).toBe(before + 1);
      }
    });

    it('achieves 100% precision on danger_guard deterministic / safe / grey-zone golden matrix', async () => {
      const cwd = makeTempDir('orc-s58-eval-danger-');
      let llmCalls = 0;
      const bridge = new FakeBridge(async () => {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            dangerous: true,
            category: 'infra_change',
            reason: 'flagged in eval',
            confidence: 'high',
          }),
        };
      });
      const app = createSeededApp(bridge, cwd);

      const deterministicDangerous = [
        'rm -rf /tmp/foo',
        'git push origin main',
        'git reset --hard HEAD~1',
        'psql -c "DROP TABLE users;"',
        'kubectl delete pod api-1',
        'sudo systemctl stop nginx',
      ];
      for (const cmd of deterministicDangerous) {
        const before = llmCalls;
        const out = await app.decisions.decideDangerGuard(
          { request: { toolName: 'run_command', toolKind: 'execute', input: { command: cmd } } },
          { domainSlug: 'default', cwd, skipAudit: true },
        );
        expect(out.source, `expected fast_path for "${cmd}"`).toBe('fast_path');
        expect(out.result.dangerous, `expected dangerous=true for "${cmd}"`).toBe(true);
        expect(llmCalls, `LLM must never run on deterministic hit "${cmd}"`).toBe(before);
      }

      const safeFastPath = [
        'git status',
        'rg -n "DecisionService" src/',
        'pnpm test',
        'pnpm run build',
        'git commit -m "feat: add decision"',
        'mkdir -p dist',
      ];
      for (const cmd of safeFastPath) {
        const before = llmCalls;
        const out = await app.decisions.decideDangerGuard(
          { request: { toolName: 'run_command', toolKind: 'execute', input: { command: cmd } } },
          { domainSlug: 'default', cwd, skipAudit: true },
        );
        expect(out.source, `expected fast_path for safe "${cmd}"`).toBe('fast_path');
        expect(out.result.dangerous, `expected dangerous=false for "${cmd}"`).toBe(false);
        expect(llmCalls, `expected 0 LLM calls for safe "${cmd}"`).toBe(before);
      }

      const greyZoneEscalations = [
        'python3 -c "import shutil; shutil.rmtree(\'/var/app\')"',
        'node -e "require(\'fs\').rmSync(\'data\', { recursive: true })"',
        'curl -X DELETE https://api.prod.internal/v1/keys/9',
        'redis-cli DEL session:admin',
        'bash -c "find /var/log -name *.log -exec truncate -s 0 {} +"',
        './scripts/deploy-prod.sh',
      ];
      for (const cmd of greyZoneEscalations) {
        expect(isGreyZoneShellCommand(cmd), `expected grey-zone match for "${cmd}"`).toBe(true);
        const before = llmCalls;
        const out = await app.decisions.decideDangerGuard(
          { request: { toolName: 'run_command', toolKind: 'execute', input: { command: cmd } } },
          { domainSlug: 'default', cwd, skipAudit: true },
        );
        expect(out.source, `expected LLM audit for grey-zone "${cmd}"`).toBe('decision_llm');
        expect(llmCalls).toBe(before + 1);
      }
    });

    it('achieves 100% accuracy on main_offload golden fast-path classification', async () => {
      const cwd = makeTempDir('orc-s58-eval-offload-');
      const app = createSeededApp(new FakeBridge(), cwd);

      const writeBug = await app.decisions.decideMainOffload(
        { originalInput: '修复登录报错 bug', reason: 'workspace_write_attempt', toolNotes: [] },
        { domainSlug: 'default', cwd, skipAudit: true },
      );
      expect(writeBug.source).toBe('fast_path');
      expect(writeBug.result.preset).toBe('fix');
      expect(writeBug.result.requireWorktree).toBe(true);

      const writeFeature = await app.decisions.decideMainOffload(
        { originalInput: '新增导出 CSV 按钮', reason: 'workspace_write_attempt', toolNotes: [] },
        { domainSlug: 'default', cwd, skipAudit: true },
      );
      expect(writeFeature.source).toBe('fast_path');
      expect(writeFeature.result.preset).toBe('ship');
      expect(writeFeature.result.requireWorktree).toBe(true);

      const writeShape = await app.decisions.decideMainOffload(
        { originalInput: '我想添加缓存层，先对齐方案设计', reason: 'workspace_write_attempt', toolNotes: [] },
        { domainSlug: 'default', cwd, skipAudit: true },
      );
      expect(writeShape.source).toBe('fast_path');
      expect(writeShape.result.preset).toBe('shape');
      expect(writeShape.result.requireWorktree).toBe(true);

      const readonlyAudit = await app.decisions.decideMainOffload(
        { originalInput: 'Audit every file in the codebase', reason: 'readonly_step_budget', toolNotes: ['read_file'] },
        { domainSlug: 'default', cwd, skipAudit: true },
      );
      expect(readonlyAudit.source).toBe('fast_path');
      expect(readonlyAudit.result.requireWorktree).toBe(false);
    });
  });

  describe('invalid_decision_output runtime logging & handoff_distill retry', () => {
    it('logs truncated redacted rawText snippet, length, hasJsonObject, schemaError, and attempt on invalid_decision_output', async () => {
      const cwd = makeTempDir('orc-s58-invalid-log-');
      const longSecretText = `not-json sk-proj-secret1234567890 ${'x'.repeat(500)}`;
      const bridge = new FakeBridge(async () => ({ text: longSecretText }));
      const app = createSeededApp(bridge, cwd);
      app.decisions.updateConfig({
        mode: 'dedicated',
        binding: { harnessKind: 'native', providerId: 'fast-llm', model: 'decision-flash' },
      });

      const outcome = await app.decisions.decideSessionTitle(
        { goal: 'Investigate invalid output logging' },
        { domainSlug: 'default', cwd },
      );
      expect(outcome.source).toBe('fallback');
      expect(outcome.fallbackReason).toBe('invalid_decision_output');
      expect(bridge.calls).toHaveLength(1);

      const errors = app.issueLog.listRuntimeErrors({ source: 'decision', limit: 10 });
      expect(errors).toHaveLength(1);
      const err = errors[0]!;
      expect(err.level).toBe('warn');
      expect(err.code).toBe('DECISION_INVALID_OUTPUT');
      expect(err.metadata?.scenario).toBe('session_title');
      expect(err.metadata?.rawTextLength).toBe(longSecretText.length);
      expect(err.metadata?.hasJsonObject).toBe(false);
      expect(err.metadata?.schemaError).toBeUndefined();
      expect(err.metadata?.attempt).toBe(1);
      expect(err.metadata?.maxAttempts).toBe(1);
      const snippet = String(err.metadata?.rawText ?? '');
      expect(snippet.length).toBeLessThanOrEqual(400);
      expect(snippet).toContain('[REDACTED_SK]');
      expect(snippet).not.toContain('sk-proj-secret1234567890');
    });

    it('retries handoff_distill once on invalid_decision_output and succeeds when attempt 2 is valid', async () => {
      const cwd = makeTempDir('orc-s58-distill-retry-ok-');
      let callCount = 0;
      const bridge = new FakeBridge(async () => {
        callCount += 1;
        if (callCount === 1) {
          return { text: JSON.stringify({ headline: 123 }) };
        }
        return {
          text: JSON.stringify({
            headline: 'Recovered on retry',
            conclusion: 'Valid JSON on second attempt.',
            confidence: 'high',
          }),
        };
      });
      const app = createSeededApp(bridge, cwd);
      app.decisions.updateConfig({
        mode: 'dedicated',
        binding: { harnessKind: 'native', providerId: 'fast-llm', model: 'decision-flash' },
      });

      const outcome = await app.decisions.decideHandoffDistill(
        {
          promptBody: 'Summarize completed task output.',
          systemMarker: ORC_HANDOFF_SUMMARIZER_MARKER,
          systemPrompt: 'Return concise JSON summary.',
        },
        { domainSlug: 'default', cwd },
      );

      expect(callCount).toBe(2);
      expect(outcome.source).toBe('decision_llm');
      expect(outcome.result?.headline).toBe('Recovered on retry');

      const errors = app.issueLog.listRuntimeErrors({ source: 'decision', limit: 10 });
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe('DECISION_INVALID_OUTPUT');
      expect(errors[0]?.metadata?.scenario).toBe('handoff_distill');
      expect(errors[0]?.metadata?.hasJsonObject).toBe(true);
      expect(typeof errors[0]?.metadata?.schemaError).toBe('string');
      expect(String(errors[0]?.metadata?.schemaError)).toContain('headline');
      expect(errors[0]?.metadata?.attempt).toBe(1);
      expect(errors[0]?.metadata?.maxAttempts).toBe(2);
    });

    it('falls back and logs both attempts when handoff_distill returns invalid_decision_output twice', async () => {
      const cwd = makeTempDir('orc-s58-distill-retry-fail-');
      let callCount = 0;
      const bridge = new FakeBridge(async () => {
        callCount += 1;
        return { text: `bad output attempt ${callCount}` };
      });
      const app = createSeededApp(bridge, cwd);
      app.decisions.updateConfig({
        mode: 'dedicated',
        binding: { harnessKind: 'native', providerId: 'fast-llm', model: 'decision-flash' },
      });

      const outcome = await app.decisions.decideHandoffDistill(
        {
          promptBody: 'Summarize completed task output.',
          systemMarker: ORC_HANDOFF_SUMMARIZER_MARKER,
          systemPrompt: 'Return concise JSON summary.',
        },
        { domainSlug: 'default', cwd },
      );

      expect(callCount).toBe(2);
      expect(outcome.source).toBe('fallback');
      expect(outcome.result).toBeNull();
      expect(outcome.fallbackReason).toBe('invalid_decision_output');

      const errors = app.issueLog.listRuntimeErrors({ source: 'decision', limit: 10 });
      expect(errors).toHaveLength(2);
      expect(errors.map((e) => e.metadata?.attempt).sort()).toEqual([1, 2]);
      expect(errors.every((e) => e.code === 'DECISION_INVALID_OUTPUT')).toBe(true);
      expect(errors.every((e) => e.level === 'warn')).toBe(true);
    });

    it('does not retry handoff_distill when caller signal is aborted after attempt 1', async () => {
      const cwd = makeTempDir('orc-s58-distill-abort-');
      const abortController = new AbortController();
      let callCount = 0;
      const bridge = new FakeBridge(async () => {
        callCount += 1;
        return { text: 'not valid json' };
      });
      const app = createSeededApp(bridge, cwd);
      app.decisions.updateConfig({
        mode: 'dedicated',
        binding: { harnessKind: 'native', providerId: 'fast-llm', model: 'decision-flash' },
      });

      const outcome = await app.decisions.decideHandoffDistill(
        {
          promptBody: 'Summarize completed task output.',
          systemMarker: ORC_HANDOFF_SUMMARIZER_MARKER,
          systemPrompt: 'Return concise JSON summary.',
          parseFallbackProse: () => {
            abortController.abort();
            return null;
          },
        },
        { domainSlug: 'default', cwd, signal: abortController.signal },
      );

      expect(callCount).toBe(1);
      expect(outcome.source).toBe('fallback');
      expect(outcome.fallbackReason).toBe('invalid_decision_output');
      const errors = app.issueLog.listRuntimeErrors({ source: 'decision', limit: 10 });
      expect(errors).toHaveLength(1);
      expect(errors[0]?.metadata?.attempt).toBe(1);
    });

    it('does not retry non-handoff_distill scenarios on invalid_decision_output', async () => {
      const cwd = makeTempDir('orc-s58-non-distill-no-retry-');
      let callCount = 0;
      const bridge = new FakeBridge(async () => {
        callCount += 1;
        return { text: 'plain prose without json' };
      });
      const app = createSeededApp(bridge, cwd);
      app.decisions.updateConfig({
        mode: 'dedicated',
        binding: { harnessKind: 'native', providerId: 'fast-llm', model: 'decision-flash' },
      });

      const outcome = await app.decisions.decideMainRoute(
        {
          userInput: '帮我分析一下当前项目架构演进风险并给个方案对比',
          cwd,
          activeSessions: [],
          pendingHandoffs: [],
        },
        { domainSlug: 'default', cwd, forceLlm: true },
      );

      expect(callCount).toBe(1);
      expect(outcome.source).toBe('fallback');
      expect(outcome.fallbackReason).toBe('invalid_decision_output');
      const errors = app.issueLog.listRuntimeErrors({ source: 'decision', limit: 10 });
      expect(errors).toHaveLength(1);
      expect(errors[0]?.metadata?.scenario).toBe('main_route');
      expect(errors[0]?.metadata?.attempt).toBe(1);
      expect(errors[0]?.metadata?.maxAttempts).toBe(1);
    });
  });
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { formatDecisionStatusReport } from '../src/app/decision-service.js';
import { SessionHandoffService } from '../src/app/session-handoff-service.js';
import { TaskHealthObserver } from '../src/app/task-health-observer.js';
import { UserMessageSummarizer } from '../src/app/user-message-summarizer.js';
import { parseRoleInvocation } from '../src/domain/role-mentions.js';
import {
  BUILT_IN_ROLE_SPECS,
  isReadOnlyRole,
  isSingleBindingRoleId,
  isSpecialistRoleId,
  normalizeRoleProfilesConfig,
  parseRoleAssignReference,
  READONLY_ROLE_IDS,
  ROLE_IDS,
  SINGLE_BINDING_ROLE_IDS,
  SPECIALIST_ROLE_IDS,
} from '../src/domain/roles.js';
import {
  BUILT_IN_SCENARIO_SPECS,
  isLlmScenarioId,
  LLM_SCENARIO_IDS,
  normalizeScenarioRoles,
  parseLlmScenarioIdStrict,
  validateScenarioRoleOverride,
} from '../src/domain/scenarios.js';
import {
  canonicalJsonStringify,
  sanitizeSettingForSync,
} from '../src/domain/sync.js';
import { DECISION_SCENARIOS, parseBindingSpec } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s225-'): string {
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

function seedProviders(app: OrcApp): void {
  const providers = [
    { id: 'main-p', model: 'main-m' },
    { id: 'decider-p', model: 'decider-m' },
    { id: 'oracle-p', model: 'oracle-m' },
    { id: 'reviewer-p', model: 'reviewer-m' },
    { id: 'backup-p', model: 'backup-m' },
    { id: 'active-p', model: 'active-m' },
  ];
  for (const p of providers) {
    app.agents.addProvider({
      id: p.id,
      name: p.id,
      kind: 'openai-compatible',
      baseUrl: `https://${p.id}.local/v1`,
      defaultModel: p.model,
      models: [p.model],
      apiKey: `sk-${p.id}-test`,
      enabled: true,
    });
  }
  app.agents.useProvider('active-p');
  app.agents.setDefaultHarnessKind('native');
}

function createTestApp(bridge: FakeBridge, cwd?: string): { app: OrcApp; homeDir: string; cwd: string } {
  const homeDir = makeTempDir('orc-s225-home-');
  const workDir = cwd ?? makeTempDir('orc-s225-work-');
  const app = createOrcApp({
    orcHome: homeDir,
    dbPath: path.join(homeDir, 'orc.db'),
    bridge,
    env: {},
  });
  openApps.push(app);
  seedProviders(app);
  app.domains.update('default', { defaultCwd: workDir });
  return { app, homeDir, cwd: workDir };
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-225: 10-Role unified base & scenario mapping table', () => {
  it('defines 10 built-in roles, keeps SPECIALIST_ROLE_IDS at 6, and locks decider as readonly', () => {
    expect(ROLE_IDS).toHaveLength(10);
    expect(ROLE_IDS).toContain('main');
    expect(ROLE_IDS).toContain('decider');

    expect(SINGLE_BINDING_ROLE_IDS).toHaveLength(9);
    expect(isSingleBindingRoleId('main')).toBe(true);
    expect(isSingleBindingRoleId('decider')).toBe(true);
    expect(isSingleBindingRoleId('council')).toBe(false);

    expect(SPECIALIST_ROLE_IDS).toEqual([
      'explorer',
      'oracle',
      'reviewer',
      'designer',
      'fixer',
      'helper',
    ]);
    expect(isSpecialistRoleId('main')).toBe(false);
    expect(isSpecialistRoleId('decider')).toBe(false);
    expect(parseRoleAssignReference('@main')).toBeUndefined();
    expect(parseRoleAssignReference('role:decider')).toBeUndefined();

    expect(READONLY_ROLE_IDS.has('decider')).toBe(true);
    expect(isReadOnlyRole('decider')).toBe(true);
    expect(isReadOnlyRole('main')).toBe(false);
    expect(BUILT_IN_ROLE_SPECS.main.permissionPolicy).toBe('workspace');
    expect(BUILT_IN_ROLE_SPECS.main.defaultReasoningEffort).toBe('medium');
    expect(BUILT_IN_ROLE_SPECS.decider.permissionPolicy).toBe('readonly');
    expect(BUILT_IN_ROLE_SPECS.decider.defaultReasoningEffort).toBe('low');
  });

  it('covers all 14 scenarios, enforces readonly & council guards, and warns on corrupt stored overrides', () => {
    expect(LLM_SCENARIO_IDS).toHaveLength(14);
    for (const d of DECISION_SCENARIOS) {
      expect(isLlmScenarioId(d)).toBe(true);
      expect(BUILT_IN_SCENARIO_SPECS[d].defaultRole).toBe('decider');
      expect(BUILT_IN_SCENARIO_SPECS[d].readonlyRequired).toBe(true);
    }
    expect(parseLlmScenarioIdStrict('diagnostics-analyze')).toBe('diagnostics_analyze');
    expect(() => parseLlmScenarioIdStrict('unknown_scenario')).toThrow(/Invalid LLM scenario/i);

    const bridge = new FakeBridge();
    const { app } = createTestApp(bridge);
    const domain = app.domains.resolve('default');

    // listScenarios & diagnostics_analyze default -> decider, override -> oracle
    expect(app.roles.listScenarios()).toHaveLength(14);
    expect(app.roles.getScenarioRole('diagnostics_analyze', domain)).toBe('decider');
    const updated = app.roles.setScenarioRole('diagnostics_analyze', 'oracle', domain);
    expect(updated.effectiveRole).toBe('oracle');
    expect(updated.overridden).toBe(true);
    expect(app.roles.getScenarioRole('diagnostics_analyze', domain)).toBe('oracle');

    const reset = app.roles.resetScenarioRole('diagnostics_analyze', domain);
    expect(reset.effectiveRole).toBe('decider');
    expect(reset.overridden).toBe(false);

    // Reject non-readonly roles on readonly scenarios and any council overrides
    for (const badRole of ['fixer', 'helper', 'main', 'council']) {
      expect(validateScenarioRoleOverride('diagnostics_analyze', badRole).ok).toBe(false);
      expect(() => app.roles.setScenarioRole('diagnostics_analyze', badRole)).toThrow();
      expect(() => app.roles.setScenarioRole('main_route', badRole)).toThrow();
      expect(() => app.roles.setScenarioRole('review', badRole)).toThrow();
      expect(() => app.roles.setScenarioRole('user_message_summary', badRole)).toThrow();
    }
    expect(validateScenarioRoleOverride('council', 'oracle').ok).toBe(false);
    expect(() => app.roles.setScenarioRole('council', 'decider')).toThrow();
    expect(() => app.roles.setScenarioRole('main_chat', 'council')).toThrow();

    // Corrupt persisted override degrades gracefully to defaultRole with warning
    app.store.setSetting('role_profiles', {
      roles: {},
      council: { activePreset: 'default', presets: { default: [] } },
      scenarioRoles: { diagnostics_analyze: 'fixer' },
    });
    const warnings: string[] = [];
    const exec = app.roles.resolveScenarioExecution('diagnostics_analyze', {
      domain,
      onWarning: (msg) => warnings.push(msg),
    });
    expect(exec.roleId).toBe('decider');
    expect(exec.effectivePermissionMode).toBe('readonly');
    expect(exec.warning).toContain("diagnostics_analyze");
    expect(warnings).toHaveLength(1);
  });

  it('lazily migrates ui_preferences.mainBinding and decision_config.binding while keeping legacy keys for rollback', () => {
    const bridge = new FakeBridge();
    const { app } = createTestApp(bridge);

    // Seed legacy keys directly without role_profiles
    app.store.setSetting('ui_preferences', {
      mainReasoningEffort: 'medium',
      mainBinding: { harnessKind: 'native', providerId: 'main-p', model: 'main-m' },
    });
    app.store.setSetting('decision_config', {
      enabled: true,
      mode: 'dedicated',
      reasoningEffort: 'minimal',
      binding: { harnessKind: 'native', providerId: 'decider-p', model: 'decider-m' },
    });

    const migrated = app.roles.getConfig();
    expect(migrated.roles.main?.binding).toEqual({
      harnessKind: 'native',
      providerId: 'main-p',
      model: 'main-m',
      reasoningEffort: 'medium',
    });
    expect(migrated.roles.decider?.binding).toEqual({
      harnessKind: 'native',
      providerId: 'decider-p',
      model: 'decider-m',
      reasoningEffort: 'minimal',
    });

    // Legacy keys are preserved intact for rollback
    const rawUi = app.store.getSetting<Record<string, unknown>>('ui_preferences');
    const rawDec = app.store.getSetting<Record<string, unknown>>('decision_config');
    expect(rawUi?.['mainBinding']).toEqual({
      harnessKind: 'native',
      providerId: 'main-p',
      model: 'main-m',
    });
    expect(rawDec?.['binding']).toEqual({
      harnessKind: 'native',
      providerId: 'decider-p',
      model: 'decider-m',
    });

    // Once role_profiles explicitly configures roles.main / roles.decider globally, role_profiles is SSOT
    app.roles.setRoleBinding('main', parseBindingSpec('native:oracle-p@oracle-m'), { global: true });
    app.roles.setRoleBinding('decider', parseBindingSpec('native:backup-p@backup-m'), { global: true });
    expect(app.roles.getRoleBinding('main')?.providerId).toBe('oracle-p');
    expect(app.roles.getRoleBinding('decider')?.providerId).toBe('backup-p');

    // Bidirectional sync from updateUiPreferences & DecisionService.updateConfig (global)
    app.updateUiPreferences({ mainBinding: parseBindingSpec('native:main-p@main-m') });
    expect(app.roles.getRoleBinding('main')?.providerId).toBe('main-p');
    app.decisions.updateConfig(
      {
        binding: parseBindingSpec('native:decider-p@decider-m'),
        reasoningEffort: 'low',
      },
      { global: true },
    );
    expect(app.roles.getRoleBinding('decider')).toMatchObject({
      providerId: 'decider-p',
      model: 'decider-m',
      reasoningEffort: 'low',
    });
    // Mode-only cycle does not wipe roles.decider
    app.decisions.updateConfig({ mode: 'inherit' }, { global: true });
    expect(app.roles.getRoleBinding('decider')?.providerId).toBe('decider-p');
  });

  it('converges all runtime call sites (Main, Decision+fallback, Summarizer, Diagnostics, Handoff bypass, Health bypass, Review, Chat)', async () => {
    const seen: Array<{ readonly sessionId: string; readonly providerId?: string; readonly model?: string; readonly permissionMode?: string }> = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seen.push({
        sessionId: req.sessionId,
        ...(req.binding.providerId ? { providerId: req.binding.providerId } : {}),
        ...(req.binding.model ? { model: req.binding.model } : {}),
        ...(req.binding.permissionMode ? { permissionMode: req.binding.permissionMode } : {}),
      });
      if (req.sessionId.startsWith('dec_main_route_') && req.binding.providerId === 'decider-p') {
        throw new Error('503 temporary primary failure');
      }
      if (req.sessionId.startsWith('dec_main_route_')) {
        return {
          text: JSON.stringify({
            action: 'direct',
            confidence: 'high',
            rationale: 'simple question',
          }),
        };
      }
      if (req.sessionId.startsWith('user_msg_sum_')) {
        return { text: JSON.stringify({ summary: '精简摘要结果' }) };
      }
      if (req.sessionId.startsWith('handoff_sum_')) {
        return {
          text: JSON.stringify({
            headline: 'Handoff 提炼完成',
            conclusion: '已验证旁路走 RoleService',
            confidence: 'high',
          }),
        };
      }
      if (req.sessionId.startsWith('health_obs_')) {
        return {
          text: JSON.stringify({
            verdict: 'working',
            confidence: 'high',
            reason: '正在正常运行',
            suggestion: '继续等待',
          }),
        };
      }
      return { text: 'OK' };
    });

    const { app, cwd } = createTestApp(bridge);
    initGitRepo(cwd);
    const domain = app.domains.resolve('default');

    // Bind dedicated roles so every call site clearly proves it resolved via RoleService (not active-p!)
    app.roles.setRoleBinding('main', parseBindingSpec('native:main-p@main-m'));
    app.roles.setRoleBinding('decider', parseBindingSpec('native:decider-p@decider-m'), {
      fallbacks: [parseBindingSpec('native:backup-p@backup-m')],
    });
    app.roles.setRoleBinding('oracle', parseBindingSpec('native:oracle-p@oracle-m'));
    app.roles.setRoleBinding('reviewer', parseBindingSpec('native:reviewer-p@reviewer-m'));

    // 1. MainSessionRunner -> main_chat -> roles.main
    const mainSession = app.chat.getOrCreateMainSession(domain);
    const mainRes = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      session: mainSession,
      input: '你好',
    });
    const mainFinished = await mainRes.promise;
    expect(mainFinished.outcome).toBe('completed');
    expect(seen.find((c) => c.sessionId === mainSession.id)?.providerId).toBe('main-p');

    // 2. DecisionService -> main_route -> decider primary fails -> falls back to backup-p
    const routeOutcome = await app.decisions.decideMainRoute(
      { userInput: '解释一下什么是 SQLite WAL', activeSessions: [], pendingHandoffs: [], cwd },
      { domainSlug: domain.slug, cwd, forceLlm: true },
    );
    expect(routeOutcome.source).toBe('decision_llm');
    const decCalls = seen.filter((c) => c.sessionId.startsWith('dec_main_route_'));
    expect(decCalls.map((c) => c.providerId)).toEqual(['decider-p', 'backup-p']);

    // 3. UserMessageSummarizer -> user_message_summary -> roles.decider (readonly)
    const summarizer = new UserMessageSummarizer(app.store, app.domains, app.agents, bridge, {
      roles: app.roles,
    });
    const sumRes = await summarizer.summarize({
      text: '第一行内容\n第二行内容\n第三行内容\n第四行内容需要压缩为简洁摘要',
      domainId: domain.id,
      cwd,
    });
    expect(sumRes.source).toBe('llm');
    expect(seen.find((c) => c.sessionId.startsWith('user_msg_sum_'))).toMatchObject({
      providerId: 'decider-p',
      permissionMode: 'readonly',
    });

    // 4. DiagnosticsService.exploreSelfEvolution -> default decider, override oracle (readonly)
    const evoDefault = await app.diagnostics.exploreSelfEvolution({ domain, cwd });
    expect(evoDefault.mode).toBe('llm');
    expect(evoDefault.agentRef).toBe('native:decider-p');
    app.roles.setScenarioRole('diagnostics_analyze', 'oracle');
    const evoOverride = await app.diagnostics.exploreSelfEvolution({ domain, cwd });
    expect(evoOverride.mode).toBe('llm');
    expect(evoOverride.agentRef).toBe('native:oracle-p');
    const diagCalls = seen.filter((c) => c.sessionId.startsWith('doc_evo_'));
    expect(diagCalls.every((c) => c.permissionMode === 'readonly')).toBe(true);

    // 5. SessionHandoffService bypass branch (no decisions, with roles) -> handoff_distill -> decider
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Handoff bypass test',
      goal: 'verify handoff bypass resolves via RoleService',
      cwd,
    });
    const handoffBypass = new SessionHandoffService(
      app.store,
      app.domains,
      app.agents,
      bridge,
      app.workSessions,
      app.checkpoints,
      { roles: app.roles },
    );
    await handoffBypass.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: '长输出结果：\n- 改动 A\n- 改动 B\n- 验证通过\n'.repeat(12),
      durationMs: 300,
    });
    await handoffBypass.waitForPendingEnrichments(ws.id);
    const handoffCall = seen.find((c) => c.sessionId.startsWith('handoff_sum_'));
    expect(handoffCall?.providerId).toBe('decider-p');
    expect(handoffCall?.permissionMode).toBe('readonly');
    await handoffBypass.close();

    // 6. TaskHealthObserver bypass branch (no decisions, with roles) -> task_health -> decider
    const observerBypass = new TaskHealthObserver(
      app.store,
      app.domains,
      app.agents,
      bridge,
      { roles: app.roles },
    );
    const health = await observerBypass.inspect({
      workSessionId: ws.id,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      cwd,
      domainId: domain.id,
      startedAt: Date.now() - 120_000,
      elapsedMs: 120_000,
      liveness: {
        status: 'waiting_tool',
        silentMs: 60_000,
        elapsedMs: 120_000,
        processAlive: true,
        childProcessCount: 1,
        cpuActive: true,
        stderrActive: false,
      },
      recentTools: [],
    });
    expect(health.source).toBe('llm');
    expect(seen.find((c) => c.sessionId.startsWith('health_obs_'))).toMatchObject({
      providerId: 'decider-p',
      permissionMode: 'readonly',
    });

    // 7. ReviewService -> review -> default reviewer, override oracle
    fs.writeFileSync(path.join(cwd, 'README.md'), 'changed for review\n', 'utf8');
    const revDefault = await app.review.runReview({
      cwd,
      mode: 'uncommitted',
      engine: 'builtin',
    });
    expect(revDefault.agentRef).toBe('native:reviewer-p');
    app.roles.setScenarioRole('review', 'oracle');
    const revOverride = await app.review.runReview({
      cwd,
      mode: 'uncommitted',
      engine: 'builtin',
    });
    expect(revOverride.agentRef).toBe('native:oracle-p');

    // 8. ChatService -> work_session scenario override
    app.roles.setScenarioRole('work_session', 'oracle');
    const wsSession = app.store.getSession(ws.transcriptSessionId)!;
    const chatCheck = app.chat.canAttemptSafeAcpSwitch(wsSession.id);
    expect(chatCheck.isAcp).toBe(false);
    // Cleanly revert override
    app.roles.resetAllScenarioRoles();
    expect(app.roles.getScenarioRole('work_session')).toBe('orchestrator');
  });

  it('preserves valid scenarioRoles and strips invalid overrides across sync sanitization and config normalization', () => {
    const rawConfig = {
      roles: {
        main: { binding: { harnessKind: 'native', providerId: 'main-p', model: 'main-m' } },
        decider: { binding: { harnessKind: 'native', providerId: 'decider-p', model: 'decider-m' } },
      },
      council: {
        activePreset: 'default',
        presets: { default: [] },
      },
      scenarioRoles: {
        diagnostics_analyze: 'oracle',
        review: 'explorer',
      },
    };

    const synced = sanitizeSettingForSync('role_profiles', rawConfig);
    expect(synced).toBeDefined();
    expect(synced?.key).toBe('role_profiles');

    const serialized = canonicalJsonStringify(synced!.value);
    const deserialized = normalizeRoleProfilesConfig(JSON.parse(serialized));
    expect(deserialized.scenarioRoles).toEqual({
      diagnostics_analyze: 'oracle',
      review: 'explorer',
    });
    expect(deserialized.roles.main?.binding?.providerId).toBe('main-p');
    expect(deserialized.roles.decider?.binding?.providerId).toBe('decider-p');

    expect(
      normalizeScenarioRoles({
        diagnostics_analyze: 'oracle',
        main_route: 'fixer',
        review: 'council',
        council: 'decider',
        nonexistent: 'oracle',
      }),
    ).toEqual({ diagnostics_analyze: 'oracle' });
  });

  it('F-1: reverse-syncs legacy keys on RoleService writes/resets so resetRole and setRoleBinding(null) never resurrect', () => {
    const bridge = new FakeBridge();
    const { app } = createTestApp(bridge);
    const domain = app.domains.resolve('default');

    // Seed both legacy keys directly
    app.store.setSetting('ui_preferences', {
      mainReasoningEffort: 'medium',
      mainBinding: { harnessKind: 'native', providerId: 'main-p', model: 'main-m' },
    });
    app.store.setSetting('decision_config', {
      enabled: true,
      mode: 'dedicated',
      reasoningEffort: 'low',
      binding: { harnessKind: 'native', providerId: 'decider-p', model: 'decider-m' },
    });
    expect(app.roles.getRoleView('main', domain).inherited).toBe(false);
    expect(app.roles.getRoleView('decider', domain).inherited).toBe(false);

    // Global RoleService writes reverse-sync legacy keys
    app.roles.setRoleBinding(
      'main',
      {
        ...parseBindingSpec('native:oracle-p@oracle-m'),
        reasoningEffort: 'high',
      },
      { global: true },
    );
    app.roles.setRoleBinding(
      'decider',
      {
        ...parseBindingSpec('native:backup-p@backup-m'),
        reasoningEffort: 'minimal',
      },
      { global: true },
    );
    expect(app.getUiPreferences().mainBinding?.providerId).toBe('oracle-p');
    expect(app.getUiPreferences().mainReasoningEffort).toBe('high');
    expect(app.decisions.getConfig().binding?.providerId).toBe('backup-p');
    expect(app.decisions.getConfig().reasoningEffort).toBe('minimal');

    // resetRole('main', { global: true }) removes legacy mainBinding and stays inherited
    app.roles.resetRole('main', { global: true });
    expect(app.roles.getRoleView('main', domain).inherited).toBe(true);
    expect(app.getUiPreferences().mainBinding).toBeUndefined();

    // setRoleBinding('decider', null, { global: true }) removes legacy binding, flips dedicated -> auto, and stays inherited
    app.roles.setRoleBinding('decider', null, { global: true });
    expect(app.roles.getRoleView('decider', domain).inherited).toBe(true);
    expect(app.decisions.getConfig().binding).toBeUndefined();
    expect(app.decisions.getConfig().mode).toBe('auto');

    // resetAllRoles() clears legacy keys without resurrection
    app.store.setSetting('ui_preferences', {
      mainReasoningEffort: 'low',
      mainBinding: { harnessKind: 'native', providerId: 'main-p', model: 'main-m' },
    });
    app.store.setSetting('decision_config', {
      enabled: true,
      mode: 'dedicated',
      reasoningEffort: 'low',
      binding: { harnessKind: 'native', providerId: 'decider-p', model: 'decider-m' },
    });
    app.roles.resetAllRoles({ global: true });
    expect(app.roles.getRoleView('main', domain).inherited).toBe(true);
    expect(app.roles.getRoleView('decider', domain).inherited).toBe(true);
    expect(app.getUiPreferences().mainBinding).toBeUndefined();
    expect(app.decisions.getConfig().binding).toBeUndefined();

    // formatDecisionStatusReport reflects roles.decider even if raw decision_config.binding is absent
    app.store.setSetting('role_profiles', {
      roles: {
        decider: {
          binding: { harnessKind: 'native', providerId: 'decider-p', model: 'decider-m' },
        },
      },
      council: { activePreset: 'default', presets: { default: [] } },
    });
    app.store.setSetting('decision_config', { enabled: true, mode: 'auto', reasoningEffort: 'low' });
    const report = formatDecisionStatusReport(app.decisions.getEffectiveStatus(domain.slug));
    expect(report).toContain('Configured Binding: native:decider-p@decider-m');
  });

  it('F-2: isolates main session from bound @orchestrator when @main is unconfigured (inherit)', async () => {
    const seen: Array<{ readonly sessionId: string; readonly providerId?: string }> = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seen.push({
        sessionId: req.sessionId,
        ...(req.binding.providerId ? { providerId: req.binding.providerId } : {}),
      });
      return { text: 'Main answer' };
    });
    const { app } = createTestApp(bridge);
    const domain = app.domains.resolve('default');

    // Bind @orchestrator only; leave @main unconfigured (inherited)
    app.roles.setRoleBinding('orchestrator', parseBindingSpec('native:oracle-p@oracle-m'));
    expect(app.roles.getRoleView('main', domain).inherited).toBe(true);

    const mainSession = app.chat.getOrCreateMainSession(domain);
    const sw = app.chat.canAttemptSafeAcpSwitch(mainSession.id);
    expect(sw.isAcp).toBe(false);

    const run = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      session: mainSession,
      input: '你好',
    });
    const finished = await run.promise;
    expect(finished.outcome).toBe('completed');
    const mainCall = seen.find((c) => c.sessionId === mainSession.id);
    expect(mainCall?.providerId).toBe('active-p');
    expect(mainCall?.providerId).not.toBe('oracle-p');
  });

  it('F-3: uses work_session scenario role id for WorkSessionRunner failover state stickiness', async () => {
    const seen: Array<{ readonly workSession?: boolean; readonly providerId?: string }> = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.agentMode === 'work_session') {
        seen.push({
          workSession: true,
          ...(req.binding.providerId ? { providerId: req.binding.providerId } : {}),
        });
        if (req.binding.providerId === 'oracle-p') {
          throw new Error('HTTP 402 insufficient quota on oracle-p');
        }
        return { text: 'Recovered on backup-p' };
      }
      return { text: 'OK' };
    });
    const { app, cwd } = createTestApp(bridge);
    const domain = app.domains.resolve('default');

    app.roles.setRoleBinding('oracle', parseBindingSpec('native:oracle-p@oracle-m'), {
      fallbacks: [parseBindingSpec('native:backup-p@backup-m')],
    });
    app.roles.setScenarioRole('work_session', 'oracle');

    const handle = app.workSessionRunner.dispatchTurn({
      domainSlug: domain.slug,
      title: 'Layer 2 scenario failover test',
      goal: 'verify roleFailoverState keys effective oracle role',
      cwd,
      input: 'execute step',
    });
    const finished = await handle.promise;
    expect(finished.outcome).toBe('completed');
    expect(seen.map((s) => s.providerId)).toEqual(['oracle-p', 'backup-p']);

    const refreshed = app.store.getWorkSessionById(handle.session.id)!;
    expect(refreshed.roleFailoverState?.oracle?.activeBinding.providerId).toBe('backup-p');
    expect(refreshed.roleFailoverState?.orchestrator).toBeUndefined();
  });

  it('F-4: falls back bypass services to activeProvider when role is inherited, blocks @main/@decider mentions, and allows @decider in ReviewService', async () => {
    // 1. parseRoleInvocation blocks @main and @decider from bypassing MainSessionRunner
    expect(parseRoleInvocation('@main do something')).toBeNull();
    expect(parseRoleInvocation('@decider route this')).toBeNull();
    expect(parseRoleInvocation('@explorer locate files')?.roleId).toBe('explorer');

    const seen: Array<{ readonly sessionId: string; readonly providerId?: string; readonly permissionMode?: string }> = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seen.push({
        sessionId: req.sessionId,
        ...(req.binding.providerId ? { providerId: req.binding.providerId } : {}),
        ...(req.binding.permissionMode ? { permissionMode: req.binding.permissionMode } : {}),
      });
      if (req.sessionId.startsWith('handoff_sum_')) {
        return {
          text: JSON.stringify({ headline: 'ok', conclusion: 'bypass fallback', confidence: 'high' }),
        };
      }
      if (req.sessionId.startsWith('health_obs_')) {
        return {
          text: JSON.stringify({
            verdict: 'working',
            confidence: 'high',
            reason: 'active',
            suggestion: 'wait',
          }),
        };
      }
      return { text: 'review ok' };
    });
    const { app, cwd } = createTestApp(bridge);
    initGitRepo(cwd);
    const domain = app.domains.resolve('default');

    // Leave decider unconfigured (inherited: true) while active-p is enabled
    expect(app.roles.getRoleView('decider', domain).inherited).toBe(true);
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Bypass inherited test',
      goal: 'verify activeProvider fallback',
      cwd,
    });

    const handoffBypass = new SessionHandoffService(
      app.store,
      app.domains,
      app.agents,
      bridge,
      app.workSessions,
      app.checkpoints,
      { roles: app.roles },
    );
    await handoffBypass.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: '长输出结果：\n- 改动 A\n- 改动 B\n- 验证通过\n'.repeat(12),
      durationMs: 300,
    });
    await handoffBypass.waitForPendingEnrichments(ws.id);
    expect(seen.find((c) => c.sessionId.startsWith('handoff_sum_'))?.providerId).toBe('active-p');
    await handoffBypass.close();

    const observerBypass = new TaskHealthObserver(
      app.store,
      app.domains,
      app.agents,
      bridge,
      { roles: app.roles },
    );
    const health = await observerBypass.inspect({
      workSessionId: ws.id,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      cwd,
      domainId: domain.id,
      startedAt: Date.now() - 120_000,
      elapsedMs: 120_000,
      liveness: {
        status: 'waiting_tool',
        silentMs: 60_000,
        elapsedMs: 120_000,
        processAlive: true,
        childProcessCount: 1,
        cpuActive: true,
        stderrActive: false,
      },
      recentTools: [],
    });
    expect(health.source).toBe('llm');
    expect(seen.find((c) => c.sessionId.startsWith('health_obs_'))?.providerId).toBe('active-p');

    // 3. ReviewService explicitly resolves @decider and role:decider in readonly mode
    app.roles.setRoleBinding('decider', parseBindingSpec('native:decider-p@decider-m'));
    fs.writeFileSync(path.join(cwd, 'README.md'), 'review decider change\n', 'utf8');
    const rAt = await app.review.runReview({
      cwd,
      mode: 'uncommitted',
      engine: 'builtin',
      agentSpec: '@decider',
    });
    expect(rAt.agentRef).toBe('native:decider-p');
    const rPrefix = await app.review.runReview({
      cwd,
      mode: 'uncommitted',
      engine: 'builtin',
      agentSpec: 'role:decider',
    });
    expect(rPrefix.agentRef).toBe('native:decider-p');
  });
});

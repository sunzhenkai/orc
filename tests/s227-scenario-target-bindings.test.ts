import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { SessionHandoffService } from '../src/app/session-handoff-service.js';
import { TaskHealthObserver } from '../src/app/task-health-observer.js';
import { UserMessageSummarizer } from '../src/app/user-message-summarizer.js';
import { runCliEntrypoint } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { parseScenarioSetArgs } from '../src/cli/setting-command-helpers.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { SettingsOverlayComponent, type SettingsOverlayData } from '../src/cli/tui/components/settings-overlay.js';
import { normalizeRoleProfilesConfig } from '../src/domain/roles.js';
import {
  normalizeScenarioTargets,
  validateScenarioTargetOverride,
} from '../src/domain/scenarios.js';
import { canonicalJsonStringify, sanitizeSettingForSync } from '../src/domain/sync.js';
import { parseBindingSpec } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s227-'): string {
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
    { id: 'active-p', model: 'active-m' },
    { id: 'main-p', model: 'main-m' },
    { id: 'decider-p', model: 'decider-m' },
    { id: 'oracle-p', model: 'oracle-m' },
    { id: 'reviewer-p', model: 'reviewer-m' },
    { id: 'preset-p', model: 'preset-m1' },
    { id: 'preset-p2', model: 'preset-m2' },
    { id: 'direct-p', model: 'direct-m' },
    { id: 'backup-p', model: 'backup-m' },
  ];
  for (const p of providers) {
    app.agents.addProvider({
      id: p.id,
      name: p.id,
      kind: 'openai-compatible',
      baseUrl: `https://${p.id}.local/v1`,
      defaultModel: p.model,
      models: [p.model, `${p.model}-alt`],
      apiKey: `sk-${p.id}-test`,
      enabled: true,
    });
  }
  app.agents.useProvider('active-p');
  app.agents.setDefaultHarnessKind('native');
}

function createTestApp(bridge: FakeBridge, cwd?: string): { app: OrcApp; homeDir: string; cwd: string } {
  const homeDir = makeTempDir('orc-s227-home-');
  const workDir = cwd ?? makeTempDir('orc-s227-work-');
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

describe('S-227: Scenario 3-way target bindings (role | preset | binding)', () => {
  it('validates ScenarioTargetOverride strictly and normalizes legacy scenarioRoles with backward compatibility', () => {
    // Reject council overrides for all 3 kinds
    expect(validateScenarioTargetOverride('council', { kind: 'role', roleId: 'oracle' }).ok).toBe(false);
    expect(validateScenarioTargetOverride('council', { kind: 'preset', presetId: 'fast' }).ok).toBe(false);
    expect(
      validateScenarioTargetOverride('council', {
        kind: 'binding',
        binding: { harnessKind: 'native', providerId: 'direct-p', model: 'direct-m' },
      }).ok,
    ).toBe(false);

    // Role validation delegates to validateScenarioRoleOverride
    expect(validateScenarioTargetOverride('diagnostics_analyze', { kind: 'role', roleId: 'fixer' }).ok).toBe(false);
    expect(validateScenarioTargetOverride('diagnostics_analyze', { kind: 'role', roleId: 'oracle' })).toEqual({
      ok: true,
      target: { kind: 'role', roleId: 'oracle' },
    });

    // Preset validation trims/lowercases and rejects blank
    expect(validateScenarioTargetOverride('session_title', { kind: 'preset', presetId: '   ' }).ok).toBe(false);
    expect(validateScenarioTargetOverride('session_title', { kind: 'preset', presetId: '  Fast-Title  ' })).toEqual({
      ok: true,
      target: { kind: 'preset', presetId: 'fast-title' },
    });

    // Binding validation requires providerId/acpAgentId and strips permissionMode on readonly scenarios
    expect(
      validateScenarioTargetOverride('main_route', {
        kind: 'binding',
        binding: { harnessKind: 'native' },
      }).ok,
    ).toBe(false);
    expect(
      validateScenarioTargetOverride('main_route', {
        kind: 'binding',
        binding: { harnessKind: 'acp' },
      }).ok,
    ).toBe(false);
    const readonlyBinding = validateScenarioTargetOverride('main_route', {
      kind: 'binding',
      binding: {
        harnessKind: 'native',
        providerId: 'direct-p',
        model: 'direct-m',
        permissionMode: 'auto',
        reasoningEffort: 'low',
      },
    });
    expect(readonlyBinding).toEqual({
      ok: true,
      target: {
        kind: 'binding',
        binding: {
          harnessKind: 'native',
          providerId: 'direct-p',
          model: 'direct-m',
          reasoningEffort: 'low',
        },
      },
    });

    // Workspace scenario keeps valid permissionMode
    const wsBinding = validateScenarioTargetOverride('work_session', {
      kind: 'binding',
      binding: {
        harnessKind: 'native',
        providerId: 'direct-p',
        model: 'direct-m',
        permissionMode: 'readonly',
      },
    });
    expect(wsBinding).toEqual({
      ok: true,
      target: {
        kind: 'binding',
        binding: {
          harnessKind: 'native',
          providerId: 'direct-p',
          model: 'direct-m',
          permissionMode: 'readonly',
        },
      },
    });

    // normalizeScenarioTargets prefers scenarioTargets over legacy scenarioRoles
    expect(
      normalizeScenarioTargets(
        {
          review: { kind: 'preset', presetId: 'fast' },
          diagnostics_analyze: { kind: 'role', roleId: 'explorer' },
        },
        {
          review: 'oracle',
          diagnostics_analyze: 'oracle',
          handoff_distill: 'oracle',
        },
      ),
    ).toEqual({
      review: { kind: 'preset', presetId: 'fast' },
      diagnostics_analyze: { kind: 'role', roleId: 'explorer' },
      handoff_distill: { kind: 'role', roleId: 'oracle' },
    });

    // Corrupt explicit scenarioTargets entry does NOT silently resurrect stale scenarioRoles
    expect(
      normalizeScenarioTargets(
        { review: { kind: 'preset', presetId: '' } },
        { review: 'oracle' },
      ),
    ).toEqual({});

    // normalizeRoleProfilesConfig keeps scenarioRoles synced for role targets & strips stale entries for preset/binding
    const normalized = normalizeRoleProfilesConfig({
      roles: {},
      council: { activePreset: 'default', presets: { default: [] } },
      scenarioRoles: {
        review: 'oracle',
        session_title: 'explorer',
        handoff_distill: 'oracle',
      },
      scenarioTargets: {
        review: { kind: 'preset', presetId: 'deep-review' },
        session_title: { kind: 'role', roleId: 'oracle' },
      },
    });
    expect(normalized.scenarioTargets).toEqual({
      review: { kind: 'preset', presetId: 'deep-review' },
      session_title: { kind: 'role', roleId: 'oracle' },
      handoff_distill: { kind: 'role', roleId: 'oracle' },
    });
    expect(normalized.scenarioRoles).toEqual({
      session_title: 'oracle',
      handoff_distill: 'oracle',
    });

    // Sync sanitization round-trip preserves scenarioTargets intact
    const synced = sanitizeSettingForSync('role_profiles', normalized);
    expect(synced?.key).toBe('role_profiles');
    const roundTripped = normalizeRoleProfilesConfig(
      JSON.parse(canonicalJsonStringify(synced!.value)),
    );
    expect(roundTripped.scenarioTargets).toEqual(normalized.scenarioTargets);
    expect(roundTripped.scenarioRoles).toEqual(normalized.scenarioRoles);
  });

  it('supports RoleService CRUD, preset dynamic resolution, missing-preset fallback+warning, direct binding readonly guard, and parseScenarioTargetSpec', () => {
    const bridge = new FakeBridge();
    const { app } = createTestApp(bridge);
    const domain = app.domains.resolve('default');

    app.agents.saveAgentPreset({
      id: 'fast-mini',
      label: 'Fast Mini',
      binding: parseBindingSpec('native:preset-p@preset-m1'),
      reasoningEffort: 'minimal',
    });
    app.roles.setRoleBinding('decider', parseBindingSpec('native:decider-p@decider-m'));

    // parseScenarioTargetSpec supports role / @role / preset: / bare preset / binding spec
    expect(app.roles.parseScenarioTargetSpec('oracle')).toEqual({ kind: 'role', roleId: 'oracle' });
    expect(app.roles.parseScenarioTargetSpec('role:explorer')).toEqual({ kind: 'role', roleId: 'explorer' });
    expect(app.roles.parseScenarioTargetSpec('@reviewer')).toEqual({ kind: 'role', roleId: 'reviewer' });
    expect(app.roles.parseScenarioTargetSpec('preset:fast-mini')).toEqual({ kind: 'preset', presetId: 'fast-mini' });
    expect(app.roles.parseScenarioTargetSpec('fast-mini')).toEqual({ kind: 'preset', presetId: 'fast-mini' });
    expect(app.roles.parseScenarioTargetSpec('native:direct-p@direct-m')).toEqual({
      kind: 'binding',
      binding: { harnessKind: 'native', providerId: 'direct-p', model: 'direct-m' },
    });
    expect(() => app.roles.parseScenarioTargetSpec('preset:nonexistent')).toThrow(/Unknown agent preset/i);

    // Reject setting missing preset
    expect(() =>
      app.roles.setScenarioTarget('session_title', { kind: 'preset', presetId: 'missing-preset' }),
    ).toThrow(/not found/i);

    // Setting a global role target syncs both scenarioTargets and legacy scenarioRoles
    const roleView = app.roles.setScenarioRole('diagnostics_analyze', 'oracle', { global: true });
    expect(roleView.targetKind).toBe('role');
    expect(roleView.effectiveRole).toBe('oracle');
    expect(roleView.overridden).toBe(true);
    let stored = app.store.getSetting<Record<string, unknown>>('role_profiles')!;
    expect((stored['scenarioTargets'] as Record<string, unknown>)['diagnostics_analyze']).toEqual({
      kind: 'role',
      roleId: 'oracle',
    });
    expect((stored['scenarioRoles'] as Record<string, unknown>)['diagnostics_analyze']).toBe('oracle');

    // Switching same scenario to a preset deletes legacy scenarioRoles entry
    const presetView = app.roles.setScenarioTarget(
      'diagnostics_analyze',
      {
        kind: 'preset',
        presetId: 'fast-mini',
      },
      { global: true },
    );
    expect(presetView.targetKind).toBe('preset');
    expect(presetView.presetId).toBe('fast-mini');
    expect(presetView.presetLabel).toBe('Fast Mini');
    expect(presetView.presetMissing).toBe(false);
    expect(presetView.overridden).toBe(true);
    expect(presetView.bindingLabel).toContain('native:preset-p@preset-m1');
    stored = app.store.getSetting<Record<string, unknown>>('role_profiles')!;
    expect((stored['scenarioRoles'] as Record<string, unknown>)['diagnostics_analyze']).toBeUndefined();

    // Dynamic preset lookup: editing preset updates resolveScenarioExecution immediately
    const execBefore = app.roles.resolveScenarioExecution('diagnostics_analyze', { domain });
    expect(execBefore.binding.providerId).toBe('preset-p');
    expect(execBefore.effectiveReasoningEffort).toBe('minimal');
    expect(execBefore.effectivePermissionMode).toBe('readonly');

    app.agents.saveAgentPreset({
      id: 'fast-mini',
      label: 'Fast Mini v2',
      binding: parseBindingSpec('native:preset-p2@preset-m2'),
      reasoningEffort: 'high',
    });
    const execAfter = app.roles.resolveScenarioExecution('diagnostics_analyze', { domain });
    expect(execAfter.binding.providerId).toBe('preset-p2');
    expect(execAfter.binding.model).toBe('preset-m2');
    expect(execAfter.effectiveReasoningEffort).toBe('high');
    expect(execAfter.effectivePermissionMode).toBe('readonly');

    // Caller overrideBinding takes precedence over preset target
    const execOverride = app.roles.resolveScenarioExecution('diagnostics_analyze', {
      domain,
      overrideBinding: {
        harnessKind: 'native',
        providerId: 'backup-p',
        model: 'backup-m',
        permissionMode: 'auto',
      },
    });
    expect(execOverride.binding.providerId).toBe('backup-p');
    expect(execOverride.effectivePermissionMode).toBe('readonly');

    // Missing preset emits warning and gracefully falls back to defaultRole
    app.agents.removeAgentPreset('fast-mini');
    const missingView = app.roles.getScenarioView('diagnostics_analyze', domain);
    expect(missingView.targetKind).toBe('preset');
    expect(missingView.presetMissing).toBe(true);
    expect(missingView.warning).toContain('fast-mini');

    const warnings: string[] = [];
    const execMissing = app.roles.resolveScenarioExecution('diagnostics_analyze', {
      domain,
      onWarning: (msg) => warnings.push(msg),
    });
    expect(execMissing.roleId).toBe('decider');
    expect(execMissing.binding.providerId).toBe('decider-p');
    expect(execMissing.overridden).toBe(false);
    expect(execMissing.presetMissing).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('fast-mini');

    // Direct binding strictly enforces readonlyRequired even if stored with permissionMode: 'auto'
    app.store.setSetting('role_profiles', {
      roles: {},
      council: { activePreset: 'default', presets: { default: [] } },
      scenarioTargets: {
        handoff_distill: {
          kind: 'binding',
          binding: {
            harnessKind: 'native',
            providerId: 'direct-p',
            model: 'direct-m',
            permissionMode: 'auto',
            reasoningEffort: 'low',
          },
        },
      },
    });
    const directExec = app.roles.resolveScenarioExecution('handoff_distill', {
      domain,
      callerPermissionMode: 'auto',
    });
    expect(directExec.targetKind).toBe('binding');
    expect(directExec.binding.providerId).toBe('direct-p');
    expect(directExec.effectivePermissionMode).toBe('readonly');
    expect(directExec.effectiveReasoningEffort).toBe('low');

    // Reset clears both scenarioTargets and scenarioRoles
    app.roles.resetScenarioTarget('handoff_distill', { global: true });
    expect(app.roles.getScenarioView('handoff_distill').targetKind).toBe('default');
  });

  it('honors preset and binding overrides in DecisionService (inherit / auto / explicit failure)', () => {
    const bridge = new FakeBridge();
    const { app } = createTestApp(bridge);
    const domain = app.domains.resolve('default');

    app.agents.saveAgentPreset({
      id: 'dec-preset',
      label: 'Decision Preset',
      binding: parseBindingSpec('native:preset-p@preset-m1'),
      reasoningEffort: 'minimal',
    });
    app.roles.setRoleBinding('decider', parseBindingSpec('native:decider-p@decider-m'), {
      fallbacks: [parseBindingSpec('native:backup-p@backup-m')],
    });

    // inherit mode honors preset override
    app.roles.setScenarioTarget('main_route', { kind: 'preset', presetId: 'dec-preset' });
    app.decisions.updateConfig({ mode: 'inherit' });
    const inheritPreset = app.decisions.resolveExecutionTarget(domain, undefined, undefined, 'main_route');
    expect(inheritPreset.target?.resolved.binding.providerId).toBe('preset-p');
    expect(inheritPreset.target?.presetId).toBe('dec-preset');

    // auto mode surfaces preset label in getEffectiveStatus
    app.decisions.updateConfig({ mode: 'auto' });
    const autoStatus = app.decisions.getEffectiveStatus(domain.slug, 'main_route');
    expect(autoStatus.effectiveLabel).toContain('auto · preset:dec-preset');

    // inherit mode honors direct binding override
    app.roles.setScenarioTarget('main_route', {
      kind: 'binding',
      binding: parseBindingSpec('native:direct-p@direct-m'),
    });
    app.decisions.updateConfig({ mode: 'inherit' });
    const inheritBinding = app.decisions.resolveExecutionTarget(domain, undefined, undefined, 'main_route');
    expect(inheritBinding.target?.resolved.binding.providerId).toBe('direct-p');
    expect(inheritBinding.target?.targetKind).toBe('binding');

    // dedicated/auto explicit failure on unresolvable direct binding does NOT substitute decider fallbacks
    app.roles.resetAllScenarioTargets(domain);
    app.domains.updatePolicy(domain.slug, { decision: null, roles: { decider: null } });
    app.store.setSetting('role_profiles', {
      roles: {
        decider: {
          binding: parseBindingSpec('native:decider-p@decider-m'),
          fallbacks: [parseBindingSpec('native:backup-p@backup-m')],
        },
      },
      council: { activePreset: 'default', presets: { default: [] } },
      scenarioTargets: {
        main_route: {
          kind: 'binding',
          binding: { harnessKind: 'native', providerId: 'deleted-provider', model: 'm' },
        },
      },
    });
    app.decisions.updateConfig(
      { mode: 'dedicated', binding: parseBindingSpec('native:decider-p@decider-m') },
      { global: true },
    );
    const failedExplicit = app.decisions.resolveExecutionTarget(domain, undefined, undefined, 'main_route');
    expect(failedExplicit.target).toBeUndefined();
    expect(failedExplicit.unavailableReason).toContain('role_binding_unavailable:main_route:binding');

    // inherit mode preserves warning when preset was deleted and decider is unconfigured
    app.store.setSetting('decision_config', { enabled: true, mode: 'inherit' });
    app.store.setSetting('role_profiles', {
      roles: {},
      council: { activePreset: 'default', presets: { default: [] } },
      scenarioTargets: {
        main_route: { kind: 'preset', presetId: 'gone-preset' },
      },
    });
    const missingPresetInherit = app.decisions.resolveExecutionTarget(domain, undefined, undefined, 'main_route');
    expect(missingPresetInherit.target?.source).toBe('inherited_agent');
    expect(missingPresetInherit.warning).toContain('gone-preset');
  });

  it('honors preset and direct binding in WorkSessionRunner, ChatService, MainSessionRunner, and readonly services without breaking roleFailoverState', async () => {
    const seen: Array<{
      readonly sessionId: string;
      readonly agentMode?: string;
      readonly providerId?: string;
      readonly model?: string;
      readonly effort?: string;
      readonly permissionMode?: string;
    }> = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seen.push({
        sessionId: req.sessionId,
        ...(req.agentMode ? { agentMode: req.agentMode } : {}),
        ...(req.binding.providerId ? { providerId: req.binding.providerId } : {}),
        ...(req.binding.model ? { model: req.binding.model } : {}),
        ...(req.reasoningEffort ? { effort: req.reasoningEffort } : {}),
        ...(req.binding.permissionMode ? { permissionMode: req.binding.permissionMode } : {}),
      });
      if (req.agentMode === 'work_session' && req.binding.providerId === 'preset-p') {
        throw new Error('HTTP 402 insufficient quota on preset-p');
      }
      if (req.agentMode === 'work_session' && req.binding.providerId === 'oracle-p') {
        throw new Error('HTTP 402 insufficient quota on oracle-p');
      }
      if (req.sessionId.startsWith('user_msg_sum_')) {
        return { text: JSON.stringify({ summary: 'preset 摘要' }) };
      }
      if (req.sessionId.startsWith('handoff_sum_')) {
        return { text: JSON.stringify({ headline: 'ok', conclusion: 'binding', confidence: 'high' }) };
      }
      if (req.sessionId.startsWith('health_obs_')) {
        return {
          text: JSON.stringify({
            verdict: 'working',
            confidence: 'high',
            reason: 'ok',
            suggestion: 'wait',
          }),
        };
      }
      return { text: 'OK' };
    });

    const { app, cwd } = createTestApp(bridge);
    initGitRepo(cwd);
    const domain = app.domains.resolve('default');

    app.agents.saveAgentPreset({
      id: 'ws-preset',
      label: 'WS Preset',
      binding: parseBindingSpec('native:preset-p2@preset-m2'),
      reasoningEffort: 'high',
    });
    app.agents.saveAgentPreset({
      id: 'ws-fail-preset',
      label: 'WS Fail Preset',
      binding: parseBindingSpec('native:preset-p@preset-m1'),
      reasoningEffort: 'medium',
    });
    app.roles.setRoleBinding('orchestrator', parseBindingSpec('native:oracle-p@oracle-m'), {
      fallbacks: [parseBindingSpec('native:backup-p@backup-m')],
    });

    // 1. work_session bound to preset uses preset binding & effort (not orchestrator)
    app.roles.setScenarioTarget('work_session', { kind: 'preset', presetId: 'ws-preset' });
    const wsPresetRun = app.workSessionRunner.dispatchTurn({
      domainSlug: domain.slug,
      title: 'WS preset test',
      goal: 'use ws-preset',
      cwd,
      input: 'run task',
    });
    const wsPresetDone = await wsPresetRun.promise;
    expect(wsPresetDone.outcome).toBe('completed');
    const wsPresetCall = seen.find(
      (c) => c.sessionId === wsPresetRun.session.transcriptSessionId,
    );
    expect(wsPresetCall).toMatchObject({
      providerId: 'preset-p2',
      model: 'preset-m2',
      effort: 'high',
    });

    // 2. work_session pinned to a failing preset does NOT fail over into roleFailoverState.orchestrator
    app.roles.setScenarioTarget('work_session', { kind: 'preset', presetId: 'ws-fail-preset' });
    const wsNoFailover = app.workSessionRunner.dispatchTurn({
      domainSlug: domain.slug,
      title: 'WS preset no failover',
      goal: 'ensure no failover into role candidates',
      cwd,
      input: 'run task',
    });
    const wsNoFailoverDone = await wsNoFailover.promise;
    expect(wsNoFailoverDone.outcome).toBe('failed');
    const refreshedNoFail = app.store.getWorkSessionById(wsNoFailover.session.id)!;
    expect(refreshedNoFail.roleFailoverState).toBeUndefined();

    // 3. work_session_quick bound to direct binding uses direct binding
    app.roles.setScenarioTarget('work_session_quick', {
      kind: 'binding',
      binding: { harnessKind: 'native', providerId: 'direct-p', model: 'direct-m' },
    });
    const quickRun = app.workSessionRunner.dispatchTurn({
      domainSlug: domain.slug,
      title: 'Quick direct binding',
      goal: 'use direct-p',
      preset: 'quick',
      cwd,
      input: 'quick task',
    });
    const quickDone = await quickRun.promise;
    expect(quickDone.outcome).toBe('completed');
    expect(seen.find((c) => c.sessionId === quickRun.session.transcriptSessionId)).toMatchObject({
      providerId: 'direct-p',
      model: 'direct-m',
    });

    // 4. Role override on work_session preserves roleFailoverState stickiness
    app.roles.setRoleBinding('oracle', parseBindingSpec('native:oracle-p@oracle-m'), {
      fallbacks: [parseBindingSpec('native:backup-p@backup-m')],
    });
    app.roles.setScenarioRole('work_session', 'oracle');
    const wsFailover = app.workSessionRunner.dispatchTurn({
      domainSlug: domain.slug,
      title: 'WS role failover',
      goal: 'verify sticky failover intact',
      cwd,
      input: 'run task',
    });
    const wsFailoverDone = await wsFailover.promise;
    expect(wsFailoverDone.outcome).toBe('completed');
    const refreshedFailover = app.store.getWorkSessionById(wsFailover.session.id)!;
    expect(refreshedFailover.roleFailoverState?.oracle?.activeBinding.providerId).toBe('backup-p');

    // 4b. When work_session is re-pointed to a preset, ChatService ignores stale roleFailoverState
    app.roles.setScenarioTarget('work_session', { kind: 'preset', presetId: 'ws-preset' });
    const wsSwitchedExec = app.roles.resolveScenarioExecution('work_session', { domain });
    expect(wsSwitchedExec.binding.providerId).toBe('preset-p2');
    const wsFailoverTranscript = app.store.getSession(refreshedFailover.transcriptSessionId)!;
    expect(app.chat.canAttemptSafeAcpSwitch(wsFailoverTranscript.id).isAcp).toBe(false);

    // 5. MainSessionRunner honors preset on main_chat
    app.roles.setScenarioTarget('main_chat', { kind: 'preset', presetId: 'ws-preset' });
    const mainSession = app.chat.getOrCreateMainSession(domain);
    const mainRun = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      session: mainSession,
      input: 'hello',
    });
    await mainRun.promise;
    expect(seen.find((c) => c.sessionId === mainSession.id)).toMatchObject({
      providerId: 'preset-p2',
      model: 'preset-m2',
      effort: 'high',
    });

    // 6. Readonly scenarios honor preset / binding and keep readonly permissionMode
    app.roles.setScenarioTarget('user_message_summary', { kind: 'preset', presetId: 'ws-preset' });
    const summarizer = new UserMessageSummarizer(app.store, app.domains, app.agents, bridge, {
      roles: app.roles,
    });
    await summarizer.summarize({
      text: '第一行内容\n第二行内容\n第三行内容\n第四行内容需要压缩为简洁摘要',
      domainId: domain.id,
      cwd,
    });
    expect(seen.find((c) => c.sessionId.startsWith('user_msg_sum_'))).toMatchObject({
      providerId: 'preset-p2',
      permissionMode: 'readonly',
    });

    app.roles.setScenarioTarget('diagnostics_analyze', {
      kind: 'binding',
      binding: { harnessKind: 'native', providerId: 'direct-p', model: 'direct-m' },
    });
    const diagRes = await app.diagnostics.exploreSelfEvolution({ domain, cwd });
    expect(diagRes.agentRef).toBe('native:direct-p');

    app.roles.setScenarioTarget('review', { kind: 'preset', presetId: 'ws-preset' });
    fs.writeFileSync(path.join(cwd, 'README.md'), 'changed\n', 'utf8');
    const reviewRes = await app.review.runReview({ cwd, mode: 'uncommitted', engine: 'builtin' });
    expect(reviewRes.agentRef).toBe('native:preset-p2');

    app.roles.setScenarioTarget('handoff_distill', {
      kind: 'binding',
      binding: { harnessKind: 'native', providerId: 'direct-p', model: 'direct-m' },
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
      workSessionId: wsPresetRun.session.id,
      turnOutcome: 'completed',
      replyText: '长输出结果：\n- 改动 A\n- 改动 B\n'.repeat(15),
      durationMs: 200,
    });
    await handoffBypass.waitForPendingEnrichments(wsPresetRun.session.id);
    expect(seen.find((c) => c.sessionId.startsWith('handoff_sum_'))).toMatchObject({
      providerId: 'direct-p',
      permissionMode: 'readonly',
    });
    await handoffBypass.close();

    app.roles.setScenarioTarget('task_health', { kind: 'preset', presetId: 'ws-preset' });
    const observerBypass = new TaskHealthObserver(
      app.store,
      app.domains,
      app.agents,
      bridge,
      { roles: app.roles },
    );
    await observerBypass.inspect({
      workSessionId: wsPresetRun.session.id,
      sessionCode: wsPresetRun.session.code,
      sessionTitle: wsPresetRun.session.title,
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
    expect(seen.find((c) => c.sessionId.startsWith('health_obs_'))).toMatchObject({
      providerId: 'preset-p2',
      permissionMode: 'readonly',
    });
  });

  it('wires CLI (orc role scenarios / scenario set|list|reset) for role, preset, and direct binding + effort', async () => {
    const bridge = new FakeBridge();
    const { homeDir, app } = createTestApp(bridge);
    app.agents.saveAgentPreset({
      id: 'cli-fast',
      label: 'CLI Fast',
      binding: parseBindingSpec('native:preset-p@preset-m1'),
      reasoningEffort: 'minimal',
    });
    await app.close();
    openApps.pop();

    const runCli = async (
      args: readonly string[],
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      let stdout = '';
      let stderr = '';
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += String(chunk);
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += String(chunk);
        return true;
      }) as typeof process.stderr.write;
      const origExitCode = process.exitCode;
      process.exitCode = 0;
      let exitCode = 0;
      const origExit = process.exit.bind(process.exit);
      process.exit = ((code?: number) => {
        exitCode = code ?? 0;
        throw new Error(`__EXIT_${exitCode}__`);
      }) as typeof process.exit;
      try {
        await runCliEntrypoint(['node', 'orc', ...args], () =>
          createOrcApp({
            orcHome: homeDir,
            dbPath: path.join(homeDir, 'orc.db'),
            bridge,
            env: {},
          }),
        );
        if (exitCode === 0 && typeof process.exitCode === 'number') {
          exitCode = process.exitCode;
        }
      } catch (err) {
        if (!(err instanceof Error && err.message.startsWith('__EXIT_'))) {
          stderr += err instanceof Error ? err.message : String(err);
          exitCode = 1;
        }
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
        process.exit = origExit;
        process.exitCode = origExitCode;
      }
      return { stdout, stderr, exitCode };
    };

    // Role override
    const roleRes = await runCli(['role', 'scenario', 'set', 'diagnostics_analyze', 'oracle', '-y', '--json']);
    expect(roleRes.exitCode).toBe(0);
    expect(JSON.parse(roleRes.stdout)).toMatchObject({
      id: 'diagnostics_analyze',
      targetKind: 'role',
      effectiveRole: 'oracle',
      overridden: true,
    });

    // Preset override via preset:<id>
    const presetRes = await runCli(['role', 'scenario', 'set', 'session_title', 'preset:cli-fast', '-y', '--json']);
    expect(presetRes.exitCode).toBe(0);
    expect(JSON.parse(presetRes.stdout)).toMatchObject({
      id: 'session_title',
      targetKind: 'preset',
      presetId: 'cli-fast',
      presetMissing: false,
      overridden: true,
    });

    // Preset override via --preset <id>
    const presetFlagRes = await runCli(['role', 'scenario', 'set', 'handoff_distill', '--preset', 'cli-fast', '-y', '--json']);
    expect(presetFlagRes.exitCode).toBe(0);
    expect(JSON.parse(presetFlagRes.stdout)).toMatchObject({
      id: 'handoff_distill',
      targetKind: 'preset',
      presetId: 'cli-fast',
    });

    // Direct binding + --effort
    const bindRes = await runCli([
      'role',
      'scenario',
      'set',
      'main_route',
      'native:direct-p@direct-m',
      '--effort',
      'low',
      '-y',
      '--json',
    ]);
    expect(bindRes.exitCode).toBe(0);
    expect(JSON.parse(bindRes.stdout)).toMatchObject({
      id: 'main_route',
      targetKind: 'binding',
      overridden: true,
      directBinding: {
        harnessKind: 'native',
        providerId: 'direct-p',
        model: 'direct-m',
        reasoningEffort: 'low',
      },
    });

    // Reject --effort on non-binding targets and reject spec + --preset conflict
    const badEffort = await runCli(['role', 'scenario', 'set', 'review', 'oracle', '--effort', 'high']);
    expect(badEffort.exitCode).not.toBe(0);
    const badCombo = await runCli(['role', 'scenario', 'set', 'review', 'oracle', '--preset', 'cli-fast']);
    expect(badCombo.exitCode).not.toBe(0);

    // Delete preset and check human-readable table surfaces MISSING marker
    const cleanupApp = createOrcApp({
      orcHome: homeDir,
      dbPath: path.join(homeDir, 'orc.db'),
      bridge,
      env: {},
    });
    cleanupApp.agents.removeAgentPreset('cli-fast');
    await cleanupApp.close();

    const listTable = await runCli(['role', 'scenarios']);
    expect(listTable.exitCode).toBe(0);
    expect(listTable.stdout).toContain('preset:cli-fast (MISSING)');
    expect(listTable.stdout).toContain('missing→default');
    expect(listTable.stdout).toContain('native:direct-p@direct-m');
    expect(listTable.stdout).toContain('@oracle');
    expect(listTable.stdout).toContain('locked');

    // Reset single & all
    const resetOne = await runCli(['role', 'scenario', 'reset', 'main_route', '-y', '--json']);
    expect(resetOne.exitCode).toBe(0);
    expect(JSON.parse(resetOne.stdout).targetKind).toBe('default');

    const resetAll = await runCli(['role', 'scenario', 'reset', 'all', '-y', '--json']);
    expect(resetAll.exitCode).toBe(0);
    expect((JSON.parse(resetAll.stdout).scenarios as Array<{ overridden: boolean }>).every((s) => !s.overridden)).toBe(true);
  });

  it('wires REPL ($role scenario) and TUI (SettingsOverlay + OrcTuiController) for all 3 target kinds', async () => {
    const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
    const stripAnsi = (s: string) => s.replace(ANSI_RE, '');
    const waitFor = async (fn: () => boolean, timeoutMs = 4000): Promise<void> => {
      const start = Date.now();
      while (!fn()) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`waitFor timed out after ${timeoutMs}ms`);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    const bridge = new FakeBridge();
    const { app, cwd } = createTestApp(bridge);
    app.agents.saveAgentPreset({
      id: 'repl-fast',
      label: 'REPL Fast',
      binding: parseBindingSpec('native:preset-p@preset-m1'),
      reasoningEffort: 'minimal',
    });

    // 1. REPL tests
    const input = new PassThrough();
    const output = new PassThrough();
    let replOut = '';
    let promptCount = 0;
    output.on('data', (chunk) => {
      const text = String(chunk);
      replOut += text;
      if (stripAnsi(text).includes(':main>')) {
        promptCount += 1;
      }
    });
    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      replOut += String(chunk);
      return true;
    }) as typeof process.stdout.write;

    try {
      const replPromise = startChatRepl(app, { cwd, input, output });
      await waitFor(() => promptCount >= 1);

      const send = async (cmd: string): Promise<string> => {
        const beforePrompts = promptCount;
        const beforeLen = replOut.length;
        input.write(`${cmd}\n`);
        await waitFor(() => promptCount > beforePrompts);
        return stripAnsi(replOut.slice(beforeLen));
      };

      const setRole = await send('$role scenario set diagnostics_analyze @oracle');
      expect(setRole).toContain('@oracle');
      const setPreset = await send('$role scenario set session_title --preset repl-fast');
      expect(setPreset).toContain('preset:repl-fast');
      const setBinding = await send('$role scenario set main_route native:direct-p@direct-m --effort low');
      expect(setBinding).toContain('native:direct-p@direct-m');
      expect(setBinding).toContain('think:low');

      app.agents.removeAgentPreset('repl-fast');
      const listed = await send('$role scenarios');
      expect(listed).toContain('preset:repl-fast (MISSING)');
      expect(listed).toContain('missing→default');
      expect(listed).toContain('native:direct-p@direct-m');

      await send('$role scenario reset all');
      expect(app.roles.listScenarios().every((s) => !s.overridden)).toBe(true);

      input.write('$exit\n');
      await replPromise;
    } finally {
      process.stdout.write = origOut;
    }

    // 2. SettingsOverlay renders scenarioOverrideCount and scenarioMissingCount
    const overlayData: SettingsOverlayData = {
      domainSlug: 'default',
      locale: 'en-US',
      languagePreference: 'auto',
      outputMode: 'standard',
      permissionMode: 'ask',
      dangerGuard: true,
      deliveryMode: 'auto_local_confirm_remote',
      injectWorkspaceContext: true,
      autoWorktree: false,
      mainReasoningEffort: 'medium',
      defaultSessionStyle: 'sage',
      roleTotalCount: 10,
      roleCustomCount: 0,
      scenarioTotalCount: 14,
      scenarioOverrideCount: 2,
      scenarioMissingCount: 1,
      presetCount: 0,
      providerCount: 1,
      reviewSaveByDefault: false,
      decisionEnabled: true,
      decisionMode: 'auto',
      wrapAutoCommit: false,
      wrapHookCount: 0,
      kbSourceCount: 0,
      mcpServerCount: 0,
      hookCount: 0,
      hookEnabledCount: 0,
      skillPolicyCount: 0,
    };
    const overlay = new SettingsOverlayComponent(overlayData, () => {}, () => {});
    try {
      overlay.handleInput('2');
      expect(overlay.getActiveTab()).toBe('agents');
      const rendered = stripAnsi(overlay.render(120).join('\n'));
      expect(rendered).toContain('14 scenarios · 2 overrides · 1 missing');
    } finally {
      overlay.dispose();
    }

    // 3. OrcTuiController scenario picker renders all 3 target kinds & handles preset/role/binding/reset
    app.agents.saveAgentPreset({
      id: 'tui-fast',
      label: 'TUI Fast',
      binding: parseBindingSpec('native:preset-p2@preset-m2'),
      reasoningEffort: 'high',
    });
    const memTerm: Terminal = {
      columns: 110,
      rows: 32,
      kittyProtocolActive: false,
      start: () => {},
      stop: () => {},
      drainInput: () => Promise.resolve(),
      write: () => {},
      moveBy: () => {},
      hideCursor: () => {},
      showCursor: () => {},
      clearLine: () => {},
      clearFromCursor: () => {},
      clearScreen: () => {},
      setTitle: () => {},
      setProgress: () => {},
    };
    const tui = new OrcTuiController(app, { cwd, terminal: memTerm });
    try {
      const activeDomain = app.domains.getActive();
      await (tui as unknown as { handleRoleSlashCommand: (args: string) => Promise<void> }).handleRoleSlashCommand(
        'scenario set review preset:tui-fast',
      );
      expect(app.roles.getScenarioView('review', activeDomain).targetKind).toBe('preset');
      expect(app.roles.getScenarioView('review', activeDomain).presetId).toBe('tui-fast');

      await (tui as unknown as { handleRoleSlashCommand: (args: string) => Promise<void> }).handleRoleSlashCommand(
        'scenario set diagnostics_analyze native:direct-p@direct-m --effort high',
      );
      expect(app.roles.getScenarioView('diagnostics_analyze', activeDomain)).toMatchObject({
        targetKind: 'binding',
        directBinding: {
          harnessKind: 'native',
          providerId: 'direct-p',
          model: 'direct-m',
          reasoningEffort: 'high',
        },
      });

      // Verify picker renders scenario target labels and opens without throwing
      (tui as unknown as { openScenarioMappingsPicker: () => void }).openScenarioMappingsPicker();
      const overlayStack = (
        tui as unknown as {
          tui?: {
            overlayStack?: Array<{
              component?: { render: (w: number) => string[]; handleInput?: (d: string) => void };
            }>;
          };
        }
      ).tui?.overlayStack;
      const topComp = overlayStack?.at(-1)?.component;
      const pickerText = stripAnsi((topComp?.render(100) ?? []).join('\n'));
      expect(pickerText).toContain('(1/14)');
      expect(pickerText).toContain('binding:native:direct-p@direct-m · think:high');

      // Filter to review & council (items 13-14 beyond the 12-row viewport)
      for (const ch of 'review') topComp?.handleInput?.(ch);
      const reviewText = stripAnsi((topComp?.render(100) ?? []).join('\n'));
      expect(reviewText).toContain('preset:tui-fast');
      for (let i = 0; i < 6; i += 1) topComp?.handleInput?.('\x7f');
      for (const ch of 'council') topComp?.handleInput?.(ch);
      const councilText = stripAnsi((topComp?.render(100) ?? []).join('\n'));
      expect(councilText).toContain('locked');

      // Verify 3-way target action picker renders Role / Preset / Direct Binding / Reset
      (tui as unknown as { openScenarioTargetActionPicker: (id: string) => void }).openScenarioTargetActionPicker('review');
      const actionComp = overlayStack?.at(-1)?.component;
      const actionText = stripAnsi((actionComp?.render(100) ?? []).join('\n'));
      expect(actionText).toContain('Bind to Role');
      expect(actionText).toContain('Bind to Preset');
      expect(actionText).toContain('Bind to Direct Agent + Provider + Model');
      expect(actionText).toContain('Reset to Default');

      // Also verify direct binding picker excludes presets
      const directItems = (
        tui as unknown as {
          buildCandidateBindingItems: (opts: { includeInherit?: boolean; includePresets?: boolean }) => Array<{ id: string }>;
        }
      ).buildCandidateBindingItems({ includeInherit: false, includePresets: false });
      expect(directItems.some((item) => item.id.startsWith('preset:'))).toBe(false);
    } finally {
      tui.stop();
    }
  });

  it('fixes REVIEW_DIFF findings F-1..F-6 (effort precedence, readonly enforcement, no stale resurrection, direct binding validation, strict arg parsing, status labels)', async () => {
    const seen: Array<{
      readonly sessionId: string;
      readonly providerId?: string;
      readonly effort?: string;
      readonly permissionMode?: string;
    }> = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seen.push({
        sessionId: req.sessionId,
        ...(req.binding.providerId ? { providerId: req.binding.providerId } : {}),
        ...(req.reasoningEffort ? { effort: req.reasoningEffort } : {}),
        ...(req.binding.permissionMode ? { permissionMode: req.binding.permissionMode } : {}),
      });
      return { text: 'OK' };
    });

    const { app, homeDir, cwd } = createTestApp(bridge);
    const domain = app.domains.resolve('default');
    app.agents.saveAgentPreset({
      id: 'main-high',
      label: 'Main High',
      binding: parseBindingSpec('native:preset-p2@preset-m2'),
      reasoningEffort: 'high',
    });

    // F-1: main_chat preset/binding reasoningEffort survives non-explicit UI default 'medium'
    app.roles.setScenarioTarget('main_chat', { kind: 'preset', presetId: 'main-high' }, domain);
    const mainSession = app.chat.getOrCreateMainSession(domain);
    const rPreset = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      session: mainSession,
      input: 'preset effort check',
      reasoningEffort: 'medium',
    });
    await rPreset.promise;
    expect(seen.at(-1)).toMatchObject({ providerId: 'preset-p2', effort: 'high' });

    // Direct chat.sendMessage also preserves preset effort against non-explicit caller default
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'direct chat preset effort check',
      reasoningEffort: 'medium',
    });
    expect(seen.at(-1)).toMatchObject({ providerId: 'preset-p2', effort: 'high' });

    // Direct binding with explicit effort survives default 'medium', while explicitReasoningEffort overrides it
    app.roles.setScenarioTarget(
      'main_chat',
      {
        kind: 'binding',
        binding: {
          harnessKind: 'native',
          providerId: 'direct-p',
          model: 'direct-m',
          reasoningEffort: 'low',
        },
      },
      domain,
    );
    const rBind = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      session: mainSession,
      input: 'binding effort check',
      reasoningEffort: 'medium',
    });
    await rBind.promise;
    expect(seen.at(-1)).toMatchObject({ providerId: 'direct-p', effort: 'low' });

    const rExplicit = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      session: mainSession,
      input: 'explicit effort override',
      reasoningEffort: 'xhigh',
      explicitReasoningEffort: true,
    });
    await rExplicit.promise;
    expect(seen.at(-1)).toMatchObject({ providerId: 'direct-p', effort: 'xhigh' });

    // Direct binding WITHOUT explicit effort strips role default so caller default 'medium' is preserved
    app.roles.setScenarioTarget(
      'main_chat',
      {
        kind: 'binding',
        binding: { harnessKind: 'native', providerId: 'direct-p', model: 'direct-m' },
      },
      domain,
    );
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'binding no effort check',
      reasoningEffort: 'low',
    });
    expect(seen.at(-1)).toMatchObject({ providerId: 'direct-p', effort: 'low' });

    // F-2: readonly role / readonly direct binding cannot be escalated to 'auto' in MainSessionRunner or ChatService
    app.roles.setScenarioTarget(
      'main_chat',
      {
        kind: 'binding',
        binding: {
          harnessKind: 'native',
          providerId: 'direct-p',
          model: 'direct-m',
          permissionMode: 'readonly',
        },
      },
      domain,
    );
    const rMainRo = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      session: mainSession,
      input: 'main readonly guard',
      permissionMode: 'auto',
    });
    await rMainRo.promise;
    expect(seen.at(-1)?.permissionMode).toBe('readonly');

    app.roles.setScenarioTarget('main_chat', { kind: 'role', roleId: 'oracle' }, domain);
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'main oracle readonly guard',
      permissionMode: 'auto',
    });
    expect(seen.at(-1)?.permissionMode).toBe('readonly');

    app.roles.setScenarioTarget('work_session_quick', { kind: 'role', roleId: 'oracle' }, domain);
    const quickWs = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Quick readonly guard',
      goal: 'ensure readonly preserved',
      preset: 'quick',
      cwd,
    });
    await app.chat.sendMessage({
      sessionId: quickWs.transcriptSessionId,
      workSessionId: quickWs.id,
      agentMode: 'work_session',
      input: 'quick readonly check',
      permissionMode: 'auto',
    });
    expect(seen.at(-1)?.permissionMode).toBe('readonly');

    // F-3: invalid scenarioTargets[id] never resurrects legacy scenarioRoles[id]
    const normalizedNoResurrect = normalizeRoleProfilesConfig({
      roles: {},
      council: { activePreset: 'default', presets: { default: [] } },
      scenarioRoles: { review: 'oracle', handoff_distill: 'explorer' },
      scenarioTargets: { review: { kind: 'preset', presetId: '' } },
    });
    expect(normalizedNoResurrect.scenarioTargets).toEqual({
      handoff_distill: { kind: 'role', roleId: 'explorer' },
    });
    expect(normalizedNoResurrect.scenarioRoles).toEqual({
      handoff_distill: 'explorer',
    });

    // F-4: RoleService.setScenarioTarget validates direct binding target
    expect(() =>
      app.roles.setScenarioTarget(
        'review',
        {
          kind: 'binding',
          binding: { harnessKind: 'native', providerId: 'nonexistent-provider', model: 'm' },
        },
        domain,
      ),
    ).toThrow();

    // F-5: strict flag parser handles --flag=value, missing values, unknown flags, and invalid efforts
    expect(parseScenarioSetArgs(['--preset=main-high'])).toEqual({ rawSpec: 'preset:main-high' });
    expect(parseScenarioSetArgs(['native:direct-p@direct-m', '--effort=high'])).toEqual({
      rawSpec: 'native:direct-p@direct-m',
      effort: 'high',
    });
    expect(() => parseScenarioSetArgs(['--preset'])).toThrow(/Missing value for --preset/i);
    expect(() => parseScenarioSetArgs(['--preset', '--effort', 'low'])).toThrow(
      /Missing value for --preset/i,
    );
    expect(() => parseScenarioSetArgs(['native:direct-p@direct-m', '--effort'])).toThrow(
      /Missing value for --effort/i,
    );
    expect(() => parseScenarioSetArgs(['native:direct-p@direct-m', '--unknown', 'x'])).toThrow(
      /Unknown option/i,
    );
    expect(() => parseScenarioSetArgs(['native:direct-p@direct-m', '--effort=bogus'])).toThrow(
      /Invalid reasoning effort/i,
    );

    // F-6: TUI WorkSession label & Main status reflect scenario overrides; TUI slash handles invalid --effort without throwing
    app.roles.setScenarioTarget('main_chat', { kind: 'preset', presetId: 'main-high' }, domain);
    app.roles.setScenarioTarget('work_session_quick', { kind: 'preset', presetId: 'main-high' }, domain);
    const memTerm: Terminal = {
      columns: 110,
      rows: 32,
      kittyProtocolActive: false,
      start: () => {},
      stop: () => {},
      drainInput: () => Promise.resolve(),
      write: () => {},
      moveBy: () => {},
      hideCursor: () => {},
      showCursor: () => {},
      clearLine: () => {},
      clearFromCursor: () => {},
      clearScreen: () => {},
      setTitle: () => {},
      setProgress: () => {},
    };
    const tui = new OrcTuiController(app, { cwd, terminal: memTerm });
    try {
      const wsLabel = (
        tui as unknown as {
          resolveWorkSessionDispatchLabel: (quick: boolean, d: typeof domain) => string;
        }
      ).resolveWorkSessionDispatchLabel(true, domain);
      expect(wsLabel).toContain('preset:main-high');

      const mainLabel = (
        tui as unknown as {
          formatMainChatTargetLabel: (
            s: ReturnType<OrcApp['roles']['getScenarioView']>,
          ) => string | undefined;
        }
      ).formatMainChatTargetLabel(app.roles.getScenarioView('main_chat', domain));
      expect(mainLabel).toContain('preset:main-high');

      // Invalid --effort inside TUI slash command must not throw
      await expect(
        (tui as unknown as { handleRoleSlashCommand: (args: string) => Promise<void> }).handleRoleSlashCommand(
          'scenario set review native:direct-p@direct-m --effort bogus',
        ),
      ).resolves.toBeUndefined();
    } finally {
      tui.stop();
    }

    // Also verify `orc main show --json` includes mainScenario metadata
    await app.close();
    openApps.pop();
    const origOut = process.stdout.write.bind(process.stdout);
    let cliOut = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      cliOut += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await runCliEntrypoint(['node', 'orc', 'main', 'show', '--json'], () =>
        createOrcApp({
          orcHome: homeDir,
          dbPath: path.join(homeDir, 'orc.db'),
          bridge,
          env: {},
        }),
      );
    } finally {
      process.stdout.write = origOut;
    }
    expect(JSON.parse(cliOut).mainScenario).toMatchObject({
      targetKind: 'preset',
      presetId: 'main-high',
    });
  });
});

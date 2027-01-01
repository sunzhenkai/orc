import { describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  formatMutationScope,
  formatMutationScopeTag,
  resolveMutationScope,
} from '../src/app/mutation-scope.js';
import {
  formatDomainPolicySummary,
  mergeDomainPolicy,
  normalizeStoredDomainPolicy,
  resolveEffectiveDomainPolicy,
  validateDomainPolicy,
} from '../src/domain/domain-policy.js';

function createTestApp() {
  const app = createOrcApp({ dbPath: ':memory:', env: {} });
  app.agents.addProvider({
    id: 'openai',
    kind: 'openai-compatible',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    enabled: true,
    apiKey: 'sk-test-openai',
  });
  app.agents.addProvider({
    id: 'anthropic',
    kind: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4',
    enabled: true,
    apiKey: 'sk-test-anthropic',
  });
  return app;
}

describe('S-248 T2 · MutationScope, DomainPolicy & Service Layer Isolation', () => {
  it('resolveMutationScope enforces precedence and rejects combining --global with --domain', () => {
    const app = createTestApp();
    try {
      const work = app.domains.create({ slug: 'work', name: 'Work' });
      const active = app.domains.getActive();

      // Default scope -> active domain
      const defScope = resolveMutationScope(app.domains);
      expect(defScope.kind).toBe('domain');
      expect(formatMutationScope(defScope)).toBe(`domain:${active.slug}`);
      expect(formatMutationScopeTag(defScope)).toBe(`[scope: domain:${active.slug}]`);

      // Explicit domain
      const workScope = resolveMutationScope(app.domains, { domain: 'work' });
      expect(workScope.kind).toBe('domain');
      if (workScope.kind === 'domain') {
        expect(workScope.domain.id).toBe(work.id);
      }
      expect(formatMutationScope(workScope)).toBe('domain:work');
      expect(formatMutationScopeTag(workScope)).toBe('[scope: domain:work]');

      // Explicit global
      const globalScope = resolveMutationScope(app.domains, { global: true });
      expect(globalScope).toEqual({ kind: 'global' });
      expect(formatMutationScope(globalScope)).toBe('global');
      expect(formatMutationScopeTag(globalScope)).toBe('[scope: global]');

      // defaultScope = 'global'
      expect(resolveMutationScope(app.domains, { defaultScope: 'global' })).toEqual({
        kind: 'global',
      });

      // Conflict: both --global and --domain
      expect(() =>
        resolveMutationScope(app.domains, { global: true, domain: 'work' }),
      ).toThrow(/Cannot combine --global with --domain/);

      // Unknown domain throws
      expect(() => resolveMutationScope(app.domains, { domain: 'missing' })).toThrow(/not found/);
    } finally {
      void app.close();
    }
  });

  it('DomainPolicy supports scenarioTargets, scenarioRoles, and council overrides cleanly', () => {
    const validated = validateDomainPolicy({
      scenarioTargets: {
        review: { kind: 'role', roleId: 'oracle' },
        main_route: {
          kind: 'binding',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5-mini' },
        },
      },
      scenarioRoles: {
        review: 'oracle',
      },
      council: {
        master: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        activePreset: 'fast',
        presets: {
          fast: [
            {
              name: 'alpha',
              binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
              enabled: true,
            },
          ],
        },
      },
    });
    expect(validated?.scenarioTargets?.review).toEqual({ kind: 'role', roleId: 'oracle' });
    expect(validated?.council?.activePreset).toBe('fast');
    expect(validated?.council?.presets?.['fast']).toHaveLength(1);
    expect(formatDomainPolicySummary(validated)).toContain('scenarios=2');
    expect(formatDomainPolicySummary(validated)).toContain('council');

    const normalized = normalizeStoredDomainPolicy(validated);
    expect(normalized).toEqual(validated);

    // Merge null clears individual entries
    const merged = mergeDomainPolicy(validated, {
      scenarioTargets: { review: null },
      scenarioRoles: { review: null },
      council: { master: null },
    });
    expect(merged?.scenarioTargets?.review).toBeUndefined();
    expect(merged?.scenarioTargets?.main_route).toBeDefined();
    expect(merged?.council?.master).toBeUndefined();
    expect(merged?.council?.activePreset).toBe('fast');

    // Effective policy overlays domain over global
    const effective = resolveEffectiveDomainPolicy(
      {
        scenarioTargets: {
          review: { kind: 'role', roleId: 'reviewer' },
          handoff_distill: { kind: 'role', roleId: 'explorer' },
        },
        council: {
          master: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
          activePreset: 'default',
          presets: { default: [] },
        },
      },
      merged,
    );
    expect(effective.scenarioTargets.handoff_distill).toEqual({ kind: 'role', roleId: 'explorer' });
    expect(effective.scenarioTargets.main_route?.kind).toBe('binding');
    expect(effective.council.master?.model).toBe('gpt-5');
    expect(effective.council.activePreset).toBe('fast');
    expect(effective.council.presets['fast']).toHaveLength(1);
  });

  it('RoleService isolates role, fallback, scenario, and council writes to active domain by default', () => {
    const app = createTestApp();
    try {
      const work = app.domains.create({ slug: 'work', name: 'Work' });
      const personal = app.domains.create({ slug: 'personal', name: 'Personal' });

      // Set a global baseline first
      const globalFixer = app.roles.setRoleBinding(
        'fixer',
        { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
        { global: true },
      );
      expect(globalFixer.scope).toBe('global');

      // Switch to work domain and mutate fixer, main, decider, scenario, council (WITHOUT --global)
      app.domains.use('work');
      const workFixer = app.roles.setRoleBinding('fixer', {
        harnessKind: 'native',
        providerId: 'anthropic',
        model: 'claude-sonnet-4',
      });
      expect(workFixer.scope).toBe('domain:work');

      app.roles.addRoleFallback('fixer', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-5',
      });

      // Global must remain untouched
      expect(app.roles.getConfig().roles.fixer?.binding?.providerId).toBe('openai');
      expect(app.roles.getConfig().roles.fixer?.fallbacks).toBeUndefined();
      // Personal domain still inherits global
      expect(app.roles.getRoleBinding('fixer', personal)?.providerId).toBe('openai');
      // Work domain sees its override
      expect(app.roles.getRoleBinding('fixer', work)?.providerId).toBe('anthropic');
      expect(app.roles.getRoleProfile('fixer', work)?.fallbacks).toHaveLength(1);

      // main & decider in domain scope align with domain.policy.session / decision, NEVER touch global
      app.roles.setRoleBinding('main', {
        harnessKind: 'native',
        providerId: 'anthropic',
        model: 'claude-sonnet-4',
        reasoningEffort: 'high',
      });
      app.roles.setRoleBinding('decider', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-5',
        reasoningEffort: 'low',
      });
      expect(app.getUiPreferences().mainBinding).toBeUndefined();
      expect(app.decisions.getConfig().binding).toBeUndefined();
      expect(app.domains.get('work')?.policy?.session?.mainBinding?.providerId).toBe('anthropic');
      expect(app.domains.get('work')?.policy?.decision?.binding?.providerId).toBe('openai');

      // Scenario target in domain scope does not leak to global or personal
      const workScenario = app.roles.setScenarioTarget('review', {
        kind: 'role',
        roleId: 'oracle',
      });
      expect(workScenario.scope).toBe('domain:work');
      expect(app.roles.getScenarioView('review', work).effectiveRole).toBe('oracle');
      expect(app.roles.getScenarioView('review', personal).effectiveRole).toBe('reviewer');
      expect(app.roles.getConfig().scenarioTargets?.review).toBeUndefined();

      // Council in domain scope does not leak to global or personal
      app.roles.setCouncilMaster({
        harnessKind: 'native',
        providerId: 'anthropic',
        model: 'claude-sonnet-4',
      });
      app.roles.setCouncilSeat('alpha', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-5',
      });
      expect(app.roles.getCouncilConfig(work).master?.providerId).toBe('anthropic');
      expect(app.roles.getCouncilConfig(work).presets['default']).toHaveLength(1);
      expect(app.roles.getCouncilConfig(personal).master).toBeUndefined();
      expect(app.roles.getConfig().council.master).toBeUndefined();

      // Domain reset clears ONLY domain override and falls back cleanly to global
      app.roles.resetRole('fixer');
      expect(app.roles.getRoleBinding('fixer', work)?.providerId).toBe('openai');
      expect(app.roles.getConfig().roles.fixer?.binding?.providerId).toBe('openai');

      app.roles.resetScenarioTarget('review');
      expect(app.roles.getScenarioView('review', work).effectiveRole).toBe('reviewer');

      app.roles.resetAllRoles();
      expect(app.roles.getConfig().roles.fixer?.binding?.providerId).toBe('openai');
      expect(app.domains.get('work')?.policy?.roles).toBeUndefined();
      expect(app.domains.get('work')?.policy?.council).toBeUndefined();
    } finally {
      void app.close();
    }
  });

  it('OrcApp, DecisionService, ReviewService, WorktreeService, PromptService, and AgentService isolate domain writes from global', () => {
    const app = createTestApp();
    try {
      const work = app.domains.create({ slug: 'work', name: 'Work' });
      const personal = app.domains.create({ slug: 'personal', name: 'Personal' });
      app.domains.use('work');

      // 1. OrcApp.updateScopedPreferences
      const prefRes = app.updateScopedPreferences({
        outputMode: 'minimal',
        language: 'zh',
        useWorktree: false,
        mainBinding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
      });
      expect(formatMutationScope(prefRes.scope)).toBe('domain:work');
      expect(app.getUiPreferences().outputMode).toBe('standard');
      expect(app.getUiPreferences().mainBinding).toBeUndefined();
      expect(app.domains.get('work')?.policy?.session?.outputMode).toBe('minimal');
      expect(app.domains.get('work')?.policy?.roles?.main?.binding?.providerId).toBe('anthropic');
      expect(app.domains.get('personal')?.policy?.session).toBeUndefined();

      // 2. DecisionService.updateConfig (defaults to active domain)
      app.decisions.updateConfig({
        mode: 'dedicated',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
        timeoutMs: 9_000,
      });
      expect(app.decisions.getConfig().binding).toBeUndefined();
      expect(app.decisions.getEffectiveConfig(work).binding?.providerId).toBe('openai');
      expect(app.decisions.getEffectiveConfig(work).timeoutMs).toBe(9_000);
      expect(app.decisions.getEffectiveConfig(personal).binding).toBeUndefined();
      expect(app.roles.getRoleBinding('decider', work)?.providerId).toBe('openai');
      expect(app.roles.getConfig().roles.decider).toBeUndefined();

      // 3. ReviewService.updatePreferences (defaults to active domain)
      app.review.updatePreferences({ defaultEngine: 'builtin', saveByDefault: true });
      expect(app.review.getPreferences().saveByDefault).toBe(false);
      expect(app.review.getEffectivePreferences(work).saveByDefault).toBe(true);
      expect(app.review.getEffectivePreferences(personal).saveByDefault).toBe(false);

      // 4. WorktreeService.setPreferenceEnabled (defaults to active domain)
      app.worktrees.setPreferenceEnabled(false);
      expect(app.worktrees.getPreferenceEnabled()).toBe(true);
      expect(app.worktrees.isAutoWorktreeEnabled(work)).toBe(false);
      expect(app.worktrees.isAutoWorktreeEnabled(personal)).toBe(true);

      // 5. PromptService.setOverride / unsetOverride (defaults to active domain)
      const promptSet = app.prompts.setOverride('role:fixer', 'Work domain fixer guidance');
      expect(formatMutationScope(promptSet.scope)).toBe('domain:work');
      expect(app.prompts.getGlobalOverrides().roles?.fixer).toBeUndefined();
      expect(app.prompts.getDomainOverrides(work).roles?.fixer?.content).toBe(
        'Work domain fixer guidance',
      );
      const promptUnset = app.prompts.unsetOverride('role:fixer');
      expect(promptUnset.removed).toBe(true);
      expect(app.prompts.getDomainOverrides(work).roles?.fixer).toBeUndefined();

      // 6. AgentService.activateAgentPreset (defaults to active domain)
      app.agents.saveAgentPreset({
        id: 'claude-high',
        binding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        reasoningEffort: 'high',
      });
      const beforeHarnix = app.agents.getHarnixSettings();
      const activated = app.agents.activateAgentPreset('claude-high');
      expect(formatMutationScope(activated.scope)).toBe('domain:work');
      expect(app.agents.getActiveAgentPresetId()).toBeUndefined();
      expect(app.agents.getHarnixSettings()).toEqual(beforeHarnix);
      expect(app.domains.get('work')?.policy?.session?.mainBinding?.providerId).toBe('anthropic');
      expect(app.domains.get('work')?.policy?.session?.mainReasoningEffort).toBe('high');
      expect(app.domains.get('work')?.policy?.roles?.main?.binding?.providerId).toBe('anthropic');

      // Explicit global: true mutates global
      const globalActivated = app.agents.activateAgentPreset('claude-high', { global: true });
      expect(formatMutationScope(globalActivated.scope)).toBe('global');
      expect(app.agents.getActiveAgentPresetId()).toBe('claude-high');
    } finally {
      void app.close();
    }
  });
});

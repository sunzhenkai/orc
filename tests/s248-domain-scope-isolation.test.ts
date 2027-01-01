import { describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@mariozechner/pi-tui';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { executeMcpSlashCommand, executeSkillSlashCommand } from '../src/cli/extension-commands.js';
import { executeKbSlashCommand } from '../src/cli/kb-wrap-commands.js';
import {
  applyDeliverySettingCommand,
  applyLanguageSettingCommand,
  applyMainSettingCommand,
  applyOutputSettingCommand,
  executeScopedDecisionSlashCommand,
  extractMutationScopeFlags,
} from '../src/cli/setting-command-helpers.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

function makeFakeTerminal(): Terminal {
  return {
    columns: 120,
    rows: 36,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
  };
}

function createSeededApp(): OrcApp {
  const app = createOrcApp({ dbPath: ':memory:', env: {} });
  app.agents.addProvider({
    id: 'openai',
    kind: 'openai-compatible',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
    apiKey: 'sk-test-openai',
  });
  app.agents.addProvider({
    id: 'anthropic',
    kind: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4',
    models: ['claude-sonnet-4'],
    enabled: true,
    apiKey: 'sk-test-anthropic',
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
  app.domains.create({ slug: 'work', name: 'Work' });
  app.domains.create({ slug: 'personal', name: 'Personal' });
  app.domains.use('work');
  return app;
}

async function runCli(app: OrcApp, args: string[]): Promise<{ stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origClose = app.close.bind(app);
  app.close = async () => {};
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const program = buildCli(() => app);
    program.exitOverride();
    await program.parseAsync(['node', 'orc', '-y', ...args]);
    return { stdout, stderr };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    app.close = origClose;
  }
}

describe('S-248 · End-to-End Domain Scope Isolation Regression Suite', () => {
  it('isolates RoleService & orc role (set, fallback, reset, scenario, council) to active domain by default', async () => {
    const app = createSeededApp();
    try {
      // Seed global baseline explicitly with --global
      const globalSet = await runCli(app, [
        'role',
        'set',
        'fixer',
        'native:openai@gpt-5',
        '--global',
      ]);
      expect(globalSet.stdout).toContain('[scope: global]');
      expect(app.roles.getConfig().roles.fixer?.binding?.providerId).toBe('openai');

      // 1. Default `orc role set` writes ONLY active domain ('work'), leaving global and 'personal' untouched
      const workSet = await runCli(app, [
        'role',
        'set',
        'fixer',
        'native:anthropic@claude-sonnet-4',
      ]);
      expect(workSet.stdout).toContain('[scope: domain:work]');
      expect(app.roles.getConfig().roles.fixer?.binding?.providerId).toBe('openai');
      expect(app.roles.getRoleBinding('fixer', app.domains.get('work'))?.providerId).toBe(
        'anthropic',
      );
      expect(app.roles.getRoleBinding('fixer', app.domains.get('personal'))?.providerId).toBe(
        'openai',
      );

      // 2. `-d personal` writes ONLY 'personal' domain
      const personalFb = await runCli(app, [
        'role',
        'fallback',
        'add',
        'fixer',
        'native:anthropic@claude-sonnet-4',
        '-d',
        'personal',
      ]);
      expect(personalFb.stdout).toContain('[scope: domain:personal]');
      expect(app.roles.getConfig().roles.fixer?.fallbacks).toBeUndefined();
      expect(app.roles.getRoleProfile('fixer', app.domains.get('personal'))?.fallbacks).toHaveLength(
        1,
      );
      expect(app.roles.getRoleProfile('fixer', app.domains.get('work'))?.fallbacks).toBeUndefined();

      // 3. Combining --global and -d is rejected
      await expect(
        runCli(app, [
          'role',
          'set',
          'fixer',
          'native:openai@gpt-5',
          '--global',
          '-d',
          'work',
        ]),
      ).rejects.toThrow(/Cannot combine --global with --domain/);

      // 4. Changing main & decider in domain scope NEVER overwrites global ui_preferences / decision_config
      await runCli(app, ['role', 'set', 'main', 'native:anthropic@claude-sonnet-4']);
      await runCli(app, ['role', 'set', 'decider', 'native:openai@gpt-5-mini']);
      expect(app.getUiPreferences().mainBinding).toBeUndefined();
      expect(app.decisions.getConfig().binding).toBeUndefined();
      expect(app.domains.get('work')?.policy?.session?.mainBinding?.providerId).toBe('anthropic');
      expect(app.domains.get('work')?.policy?.decision?.binding?.model).toBe('gpt-5-mini');
      expect(app.domains.get('personal')?.policy?.session?.mainBinding).toBeUndefined();

      // 5. Domain-level scenarioTargets & council overrides resolve over global and reset back cleanly
      await runCli(app, ['role', 'scenario', 'set', 'review', 'oracle', '--global']);
      expect(app.roles.getScenarioView('review', app.domains.get('work')).effectiveRole).toBe(
        'oracle',
      );
      const workSc = await runCli(app, [
        'role',
        'scenario',
        'set',
        'review',
        'native:anthropic@claude-sonnet-4',
      ]);
      expect(workSc.stdout).toContain('[scope: domain:work]');
      expect(app.roles.getScenarioView('review', app.domains.get('work')).targetKind).toBe(
        'binding',
      );
      expect(app.roles.getScenarioView('review', app.domains.get('personal')).effectiveRole).toBe(
        'oracle',
      );

      await runCli(app, ['role', 'scenario', 'reset', 'review']);
      expect(app.roles.getScenarioView('review', app.domains.get('work')).effectiveRole).toBe(
        'oracle',
      );

      await runCli(app, ['role', 'council', 'master', 'native:openai@gpt-5', '--global']);
      const workCouncil = await runCli(app, [
        'role',
        'council',
        'master',
        'native:anthropic@claude-sonnet-4',
      ]);
      expect(workCouncil.stdout).toContain('[scope: domain:work]');
      expect(app.roles.getCouncilConfig(app.domains.get('work')).master?.providerId).toBe(
        'anthropic',
      );
      expect(app.roles.getCouncilConfig(app.domains.get('personal')).master?.providerId).toBe(
        'openai',
      );

      // Reset domain role falls back cleanly to global
      const resetWork = await runCli(app, ['role', 'reset', 'fixer']);
      expect(resetWork.stdout).toContain('[scope: domain:work]');
      expect(app.roles.getRoleBinding('fixer', app.domains.get('work'))?.providerId).toBe('openai');
      expect(app.roles.getConfig().roles.fixer?.binding?.providerId).toBe('openai');
    } finally {
      await app.close();
    }
  });

  it('isolates domain-default CLI commands (main, decision, lang, worktree, review, prompt, preset) vs --global', async () => {
    const app = createSeededApp();
    try {
      // main
      await runCli(app, ['main', 'think', 'high']);
      await runCli(app, ['main', 'style', 'orchestrator']);
      expect(app.getUiPreferences().mainReasoningEffort).toBe('low');
      expect(app.getUiPreferences().defaultSessionStyle).toBe('sage');
      expect(app.getEffectiveUiPreferences('work').mainReasoningEffort).toBe('high');
      expect(app.getEffectiveUiPreferences('work').defaultSessionStyle).toBe('orchestrator');
      expect(app.getEffectiveUiPreferences('personal').mainReasoningEffort).toBe('low');

      // decision
      await runCli(app, ['decision', 'timeout', '9500']);
      expect(app.decisions.getConfig().timeoutMs).not.toBe(9500);
      expect(app.decisions.getEffectiveConfig('work').timeoutMs).toBe(9500);
      expect(app.decisions.getEffectiveConfig('personal').timeoutMs).not.toBe(9500);

      // lang
      await runCli(app, ['lang', 'zh']);
      expect(app.getUiPreferences().language).toBe('auto');
      expect(app.getEffectiveUiPreferences('work').language).toBe('zh-CN');
      expect(app.getEffectiveUiPreferences('personal').language).toBe('auto');

      // worktree mode
      await runCli(app, ['worktree', 'mode', 'off']);
      expect(app.worktrees.getPreferenceEnabled()).toBe(true);
      expect(app.worktrees.isAutoWorktreeEnabled('work')).toBe(false);
      expect(app.worktrees.isAutoWorktreeEnabled('personal')).toBe(true);

      // review prefs
      await runCli(app, ['review', 'prefs', 'set', '--engine', 'builtin', '--save', 'on']);
      expect(app.review.getPreferences().saveByDefault).toBe(false);
      expect(app.review.getEffectivePreferences('work').saveByDefault).toBe(true);
      expect(app.review.getEffectivePreferences('personal').saveByDefault).toBe(false);

      // prompt set/unset
      await runCli(app, ['prompt', 'set', 'role:fixer', '--content', 'Work-only rule']);
      expect(app.prompts.getGlobalOverrides().roles?.fixer).toBeUndefined();
      expect(app.prompts.getDomainOverrides('work').roles?.fixer?.content).toBe('Work-only rule');
      await runCli(app, ['prompt', 'unset', 'role:fixer']);
      expect(app.prompts.getDomainOverrides('work').roles?.fixer).toBeUndefined();

      // preset use (domain default vs --global)
      app.agents.saveAgentPreset({
        id: 'claude-low',
        binding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        reasoningEffort: 'low',
      });
      await runCli(app, ['preset', 'use', 'claude-low']);
      expect(app.agents.getActiveAgentPresetId()).toBeUndefined();
      expect(app.domains.get('work')?.policy?.session?.mainBinding?.providerId).toBe('anthropic');
      expect(app.domains.get('personal')?.policy?.session?.mainBinding).toBeUndefined();

      await runCli(app, ['preset', 'use', 'claude-low', '--global']);
      expect(app.agents.getActiveAgentPresetId()).toBe('claude-low');
    } finally {
      await app.close();
    }
  });

  it('enforces explicit --global / --domain guards on provider use, agent use, and registry CLI commands', async () => {
    const app = createSeededApp();
    try {
      await expect(runCli(app, ['provider', 'use', 'anthropic'])).rejects.toThrow(/--global/);
      await expect(runCli(app, ['agent', 'use', 'native'])).rejects.toThrow(/--global/);
      await expect(
        runCli(app, ['kb', 'add', 'wiki1', '--kind', 'local-markdown', '--dir', '/tmp/w']),
      ).rejects.toThrow(/--global/);
      await expect(
        runCli(app, ['mcp', 'add', 'srv1', '--transport', 'stdio', '--command', 'echo']),
      ).rejects.toThrow(/--global/);
      await expect(
        runCli(app, [
          'hook',
          'add',
          'hk1',
          '--transport',
          'exec',
          '--event',
          'handoff.created',
          '--command',
          'echo',
        ]),
      ).rejects.toThrow(/--global/);
      await expect(
        runCli(app, ['skill', 'policy', 'set', 'my-skill', '--load-mode', 'eager']),
      ).rejects.toThrow(/--global/);

      // Explicit --domain / --global succeeds
      const kbOk = await runCli(app, [
        'kb',
        'add',
        'wiki1',
        '--kind',
        'local-markdown',
        '--dir',
        '/tmp/w',
        '--domain',
        'work',
      ]);
      expect(kbOk.stdout).toContain('[scope: domain:work]');

      const provOk = await runCli(app, ['provider', 'use', 'anthropic', '--global']);
      expect(provOk.stdout).toContain('[scope: global]');
    } finally {
      await app.close();
    }
  });

  it('isolates REPL/TUI setting-command-helpers & MCP orc_update_config to active domain by default', async () => {
    const app = createSeededApp();
    try {
      const work = app.domains.resolve('work');

      // 1. Flag parser rejects --global + --domain
      expect(() => extractMutationScopeFlags('minimal --global --domain work')).toThrow(
        /Cannot combine --global with --domain/,
      );

      // 2. REPL/TUI helpers default to active domain, support --domain and --global
      const outRes = applyOutputSettingCommand(app, 'standard', 'minimal', work);
      expect(outRes.kind).toBe('updated');
      if (outRes.kind === 'updated') {
        expect(outRes.scopeTag).toBe('[scope: domain:work]');
      }
      expect(app.getUiPreferences().outputMode).toBe('standard');
      expect(app.getEffectiveUiPreferences('work').outputMode).toBe('minimal');

      const delRes = applyDeliverySettingCommand(app, 'confirm_all -d personal', work);
      expect(delRes.kind).toBe('updated');
      if (delRes.kind === 'updated') {
        expect(delRes.scopeTag).toBe('[scope: domain:personal]');
      }
      expect(app.getEffectiveUiPreferences('personal').deliveryMode).toBe('confirm_all');
      expect(app.getEffectiveUiPreferences('work').deliveryMode).toBe('auto_local_confirm_remote');

      const mainRes = applyMainSettingCommand(app, 'think high', { activeDomain: work });
      expect(mainRes.kind).toBe('think');
      if (mainRes.kind === 'think') {
        expect(mainRes.scopeTag).toBe('[scope: domain:work]');
      }
      expect(app.getUiPreferences().mainReasoningEffort).toBe('low');

      const langRes = applyLanguageSettingCommand(app, 'zh --global', undefined, work);
      expect(langRes.kind).toBe('updated');
      if (langRes.kind === 'updated') {
        expect(langRes.scopeTag).toBe('[scope: global]');
      }
      expect(app.getUiPreferences().language).toBe('zh-CN');

      const decRes = await executeScopedDecisionSlashCommand(app, 'timeout 7500', {
        domain: work,
        cwd: process.cwd(),
      });
      expect(decRes.ok).toBe(true);
      expect(decRes.title).toContain('[scope: domain:work]');
      expect(app.decisions.getEffectiveConfig('work').timeoutMs).toBe(7500);
      expect(app.decisions.getConfig().timeoutMs).not.toBe(7500);

      // 3. MCP orc_update_config
      const bundle = app.plugins.resolve({
        mode: 'main',
        domainId: work.id,
        domainSlug: work.slug,
        sessionId: 'ses_mcp_s248',
        cwd: process.cwd(),
        permissionMode: 'auto',
      });
      const updateCfg = bundle.tools.find((t) => t.name === 'orc_update_config')!;
      const execCtx = {
        runId: 'r_s248',
        sessionId: 'ses_mcp_s248',
        signal: new AbortController().signal,
      };

      // Default -> domain:work, global untouched
      const mcpDom = await updateCfg.execute(
        {
          preferences: { useWorktree: false },
          role: { action: 'set', roleId: 'oracle', spec: 'native:anthropic@claude-sonnet-4' },
          reviewPreferences: { saveByDefault: true },
          knowledgeRetrieval: { timeoutMs: 4500 },
          postCompletion: { enabled: false },
        },
        execCtx,
      );
      expect(mcpDom.isError).toBe(false);
      const mcpDomJson = JSON.parse(mcpDom.content) as { ok: boolean; scope: string };
      expect(mcpDomJson.ok).toBe(true);
      expect(mcpDomJson.scope).toBe('domain:work');
      expect(app.getUiPreferences().useWorktree).toBe(true);
      expect(app.getEffectiveUiPreferences('work').useWorktree).toBe(false);
      expect(app.roles.getConfig().roles.oracle).toBeUndefined();
      expect(app.roles.getRoleBinding('oracle', app.domains.get('work'))?.providerId).toBe(
        'anthropic',
      );
      expect(app.review.getPreferences().saveByDefault).toBe(false);
      expect(app.review.getEffectivePreferences('work').saveByDefault).toBe(true);
      expect(app.domains.get('work')?.policy?.knowledgeRetrieval?.timeoutMs).toBe(4500);
      expect(app.domains.get('work')?.policy?.postCompletion?.enabled).toBe(false);

      // Rejects scope: 'global' combined with domain
      const mcpConflict = await updateCfg.execute(
        { scope: 'global', domain: 'work', preferences: { outputMode: 'minimal' } },
        execCtx,
      );
      expect(mcpConflict.isError).toBe(true);
      expect(mcpConflict.content).toMatch(/Cannot combine scope='global' with domain/);

      // Rejects global-only targets without scope: 'global'
      const mcpBlockedGlobal = await updateCfg.execute({ defaultHarness: 'pi' }, execCtx);
      expect(mcpBlockedGlobal.isError).toBe(true);
      expect(mcpBlockedGlobal.content).toMatch(/requires explicit scope: "global"/);

      const mcpBlockedProv = await updateCfg.execute({ activeProviderId: 'anthropic' }, execCtx);
      expect(mcpBlockedProv.isError).toBe(true);
      expect(mcpBlockedProv.content).toMatch(/requires explicit scope: "global"/);

      // Explicit scope: 'global' succeeds and returns scope: 'global'
      const mcpGlobalOk = await updateCfg.execute(
        { scope: 'global', activeProviderId: 'anthropic' },
        execCtx,
      );
      expect(mcpGlobalOk.isError).toBe(false);
      expect((JSON.parse(mcpGlobalOk.content) as { scope: string }).scope).toBe('global');
      expect(app.agents.getActiveProviderId()).toBe('anthropic');
    } finally {
      await app.close();
    }
  });

  it('F-1: orc role set main / orc main agent in domain scope does not hijack inherited roles, and domain preset use updates domain.defaultBinding cleanly', async () => {
    const app = createSeededApp();
    try {
      // Seed domain defaultBinding on work to openai@gpt-5
      app.domains.update('work', {
        defaultBinding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
      });

      // Setting @main in domain scope must NOT hijack inherited specialist roles (@fixer, @reviewer, @orchestrator)
      await runCli(app, ['role', 'set', 'main', 'native:anthropic@claude-sonnet-4']);
      const workAfterMain = app.domains.resolve('work');
      expect(app.roles.getRoleBinding('main', workAfterMain)?.providerId).toBe('anthropic');
      expect(app.roles.getRoleView('fixer', workAfterMain).effectiveLabel).toContain('openai@gpt-5');
      expect(app.roles.getRoleView('reviewer', workAfterMain).effectiveLabel).toContain('openai@gpt-5');
      expect(app.roles.getRoleView('orchestrator', workAfterMain).effectiveLabel).toContain('openai@gpt-5');

      // Same for `orc main agent`
      await runCli(app, ['main', 'agent', 'native:openai@gpt-5-mini']);
      const workAfterMainCmd = app.domains.resolve('work');
      expect(app.roles.getRoleBinding('main', workAfterMainCmd)?.model).toBe('gpt-5-mini');
      expect(app.roles.getRoleView('fixer', workAfterMainCmd).effectiveLabel).toContain('openai@gpt-5');

      // `preset use` in domain scope updates domain.defaultBinding without being shadowed by stale mainBinding
      app.agents.saveAgentPreset({
        id: 'claude-work',
        binding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        reasoningEffort: 'low',
      });
      await runCli(app, ['preset', 'use', 'claude-work']);
      const workAfterPreset = app.domains.resolve('work');
      expect(workAfterPreset.defaultBinding?.providerId).toBe('anthropic');
      expect(workAfterPreset.defaultBinding?.model).toBe('claude-sonnet-4');
      expect(app.roles.getRoleView('fixer', workAfterPreset).effectiveLabel).toContain(
        'anthropic@claude-sonnet-4',
      );
      expect(app.domains.resolve('personal').defaultBinding).toBeUndefined();
      expect(app.agents.getActiveAgentPresetId()).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('F-2: CLI provider add-catalog and TUI $model/$agent/$provider use/$engine never mutate global state without --global', async () => {
    const app = createOrcApp({ dbPath: ':memory:', env: {}, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        kind: 'openai-compatible',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-5-mini'],
        enabled: true,
        apiKey: 'sk-test-openai',
      });
      app.agents.addProvider({
        id: 'anthropic',
        kind: 'anthropic',
        name: 'Anthropic',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-sonnet-4',
        models: ['claude-sonnet-4'],
        enabled: true,
        apiKey: 'sk-test-anthropic',
      });
      app.agents.useProvider('openai');
      app.agents.setDefaultHarnessKind('native');
      app.domains.create({ slug: 'work', name: 'Work' });
      app.domains.create({ slug: 'personal', name: 'Personal' });
      app.domains.use('work');

      // 1. CLI `orc provider add-catalog`: default does NOT activate globally; --activate without --global is rejected
      await runCli(app, ['provider', 'add-catalog', 'deepseek']);
      expect(app.agents.getActiveProviderId()).toBe('openai');
      await expect(
        runCli(app, ['provider', 'add-catalog', 'deepseek', '--activate']),
      ).rejects.toThrow(/--global/);
      expect(app.agents.getActiveProviderId()).toBe('openai');

      const catalogGlobal = await runCli(app, [
        'provider',
        'add-catalog',
        'deepseek',
        '--activate',
        '--global',
      ]);
      expect(catalogGlobal.stdout).toContain('[scope: global]');
      expect(app.agents.getActiveProviderId()).toBe('deepseek');
      app.agents.useProvider('openai');

      // 2. TUI $model / $provider use / $engine / $agent
      const ctrl = new OrcTuiController(app, { cwd: process.cwd(), terminal: makeFakeTerminal() });
      ctrl.tui.start();
      try {
        // $model writes active domain's @main, NOT global harnix_settings or active_provider_id
        const beforeNative = app.agents.getHarnixSettings().native;
        await ctrl.handleSubmit('$model gpt-5-mini');
        expect(app.agents.getHarnixSettings().native).toEqual(beforeNative);
        expect(app.agents.getActiveProviderId()).toBe('openai');
        expect(app.domains.resolve('work').policy?.session?.mainBinding?.model).toBe('gpt-5-mini');
        expect(app.domains.resolve('personal').policy?.session?.mainBinding).toBeUndefined();

        // $provider use without --global is refused; with --global succeeds
        await ctrl.handleSubmit('$provider use anthropic');
        expect(app.agents.getActiveProviderId()).toBe('openai');
        await ctrl.handleSubmit('$provider use anthropic --global');
        expect(app.agents.getActiveProviderId()).toBe('anthropic');
        app.agents.useProvider('openai');

        // $engine without --global is refused; with --global succeeds
        await ctrl.handleSubmit('$engine pi');
        expect(app.getUiPreferences().llmHarnessKind).toBe('native');
        expect(app.agents.getHarnixSettings().defaultKind).toBe('native');
        await ctrl.handleSubmit('$engine pi --global');
        expect(app.getUiPreferences().llmHarnessKind).toBe('pi');
        expect(app.agents.getHarnixSettings().defaultKind).toBe('pi');

        // $agent without --global is refused; with --global succeeds
        await ctrl.handleSubmit('$agent native:anthropic@claude-sonnet-4');
        expect(app.agents.getActiveProviderId()).toBe('openai');
        await ctrl.handleSubmit('$agent native:anthropic@claude-sonnet-4 --global');
        expect(app.agents.getActiveProviderId()).toBe('anthropic');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('F-3: $kb retrieval defaults to active domain and $kb add/default, $mcp profile set, $skill policy set enforce scope guard', async () => {
    const app = createSeededApp();
    try {
      // $kb retrieval defaults to active domain ('work'), leaving global and 'personal' untouched
      const krDom = await executeKbSlashCommand(app, {
        domainSlug: 'work',
        cwd: process.cwd(),
        rest: 'retrieval timeout 6200',
      });
      expect(krDom.ok).toBe(true);
      expect(krDom.title).toContain('[scope: domain:work]');
      expect(app.knowledgeRetrieval.getConfig('work').timeoutMs).toBe(6200);
      expect(app.knowledgeRetrieval.getConfig('personal').timeoutMs).not.toBe(6200);
      expect(app.store.getSetting('knowledge_retrieval_config')).toBeUndefined();

      // Explicit --global updates global knowledge_retrieval_config
      const krGlobal = await executeKbSlashCommand(app, {
        domainSlug: 'work',
        cwd: process.cwd(),
        rest: 'retrieval timeout 7100 --global',
      });
      expect(krGlobal.ok).toBe(true);
      expect(krGlobal.title).toContain('[scope: global]');
      expect(app.knowledgeRetrieval.getConfig('personal').timeoutMs).toBe(7100);
      expect(app.knowledgeRetrieval.getConfig('work').timeoutMs).toBe(6200);

      // Registry scope guards in shared handlers ($kb add, $kb default, $mcp profile set, $skill policy set)
      await expect(
        executeKbSlashCommand(app, {
          domainSlug: 'work',
          cwd: process.cwd(),
          rest: 'add kb1 --kind local-markdown --dir /tmp/kb1',
        }),
      ).rejects.toThrow(/--global/);
      const kbAdded = await executeKbSlashCommand(app, {
        domainSlug: 'work',
        cwd: process.cwd(),
        rest: 'add kb1 --kind local-markdown --dir /tmp/kb1 --domain work',
      });
      expect(kbAdded.ok).toBe(true);
      expect(kbAdded.title).toContain('[scope: domain:work]');

      await expect(
        executeKbSlashCommand(app, {
          domainSlug: 'work',
          cwd: process.cwd(),
          rest: 'default kb1',
        }),
      ).rejects.toThrow(/--global/);
      const kbDefaultOk = await executeKbSlashCommand(app, {
        domainSlug: 'work',
        cwd: process.cwd(),
        rest: 'default kb1 --global',
      });
      expect(kbDefaultOk.ok).toBe(true);
      expect(kbDefaultOk.title).toContain('[scope: global]');

      await expect(
        executeMcpSlashCommand(app, {
          domainSlug: 'work',
          rest: 'profile set ops --server-tool demo:status',
        }),
      ).rejects.toThrow(/--global/);
      const mcpOk = await executeMcpSlashCommand(app, {
        domainSlug: 'work',
        rest: 'profile set ops --server-tool demo:status --domain work',
      });
      expect(mcpOk.ok).toBe(true);
      expect(mcpOk.title).toContain('[scope: domain:work]');

      expect(() =>
        executeSkillSlashCommand(app, {
          rest: 'policy set my-skill --load-mode eager',
        }),
      ).toThrow(/--global/);
      const skillOk = executeSkillSlashCommand(app, {
        rest: 'policy set my-skill --load-mode eager --domain work',
      });
      expect(skillOk.ok).toBe(true);
      expect(skillOk.title).toContain('[scope: domain:work]');
    } finally {
      await app.close();
    }
  });

  it('F-4: MCP orc_prompt defaults to active domain and orc_update_config guards global-only targets and preferences', async () => {
    const app = createSeededApp();
    try {
      const work = app.domains.resolve('work');
      const bundle = app.plugins.resolve({
        mode: 'main',
        domainId: work.id,
        domainSlug: work.slug,
        sessionId: 'ses_mcp_f4',
        cwd: process.cwd(),
        permissionMode: 'auto',
      });
      const promptTool = bundle.tools.find((t) => t.name === 'orc_prompt')!;
      const updateCfg = bundle.tools.find((t) => t.name === 'orc_update_config')!;
      const execCtx = {
        runId: 'r_f4',
        sessionId: 'ses_mcp_f4',
        signal: new AbortController().signal,
      };

      // orc_prompt defaults prompt_set/prompt_unset to active domain ('work')
      const setDom = await promptTool.execute(
        { action: 'prompt_set', target: 'role:fixer', content: 'Work-only prompt rule' },
        execCtx,
      );
      expect(setDom.isError).toBe(false);
      expect((JSON.parse(setDom.content) as { scope: string }).scope).toBe('domain:work');
      expect(app.prompts.getGlobalOverrides().roles?.fixer).toBeUndefined();
      expect(app.prompts.getDomainOverrides('work').roles?.fixer?.content).toBe(
        'Work-only prompt rule',
      );
      expect(app.prompts.getDomainOverrides('personal').roles?.fixer).toBeUndefined();

      // Explicit scope: 'global' writes global prompt_overrides
      const setGlobal = await promptTool.execute(
        {
          action: 'prompt_set',
          scope: 'global',
          target: 'role:fixer',
          content: 'Global prompt rule',
        },
        execCtx,
      );
      expect(setGlobal.isError).toBe(false);
      expect((JSON.parse(setGlobal.content) as { scope: string }).scope).toBe('global');
      expect(app.prompts.getGlobalOverrides().roles?.fixer?.content).toBe('Global prompt rule');

      // orc_update_config guards acpReadonlyOnly, acpTimeouts, providerEnabled, knowledge (default/update/remove/add without domains)
      for (const payload of [
        { acpReadonlyOnly: true },
        { acpTimeouts: { agentId: 'codex', promptTimeoutMs: 30000 } },
        { providerEnabled: { id: 'anthropic', enabled: false } },
        { knowledge: { action: 'add', id: 'kb-g', kind: 'local-markdown', rootDir: '/tmp/kb' } },
        { knowledge: { action: 'default', id: 'kb-g' } },
        { knowledge: { action: 'update', id: 'kb-g', enabled: false } },
        { knowledge: { action: 'remove', id: 'kb-g' } },
      ]) {
        const res = await updateCfg.execute(payload, execCtx);
        expect(res.isError).toBe(true);
        expect(res.content).toMatch(/requires explicit scope: "global"/);
      }

      // Global-only preferences keys under scope: 'domain' must error instead of silently dropping
      for (const prefPatch of [
        { expandDetails: true },
        { showSessionSidebar: false },
        { llmHarnessKind: 'pi' },
      ]) {
        const res = await updateCfg.execute({ preferences: prefPatch }, execCtx);
        expect(res.isError).toBe(true);
        expect(res.content).toMatch(/requires explicit scope: "global"/);
      }
    } finally {
      await app.close();
    }
  });

  it('F-5: domain resetAllRoles clears scenarioTargets/scenarioRoles, domain @decider overrides global inherit, and domain decision agent auto overrides global dedicated', async () => {
    const app = createSeededApp();
    try {
      // 1. RoleService.resetAllRoles({ domain: 'work' }) clears domain scenarioTargets & scenarioRoles
      app.roles.setScenarioTarget('review', { kind: 'role', roleId: 'oracle' }, { domain: 'work' });
      expect(app.domains.resolve('work').policy?.scenarioTargets?.review).toBeDefined();
      app.roles.resetAllRoles({ domain: 'work' });
      const workAfterReset = app.domains.resolve('work');
      expect(workAfterReset.policy?.scenarioTargets).toBeUndefined();
      expect(workAfterReset.policy?.scenarioRoles).toBeUndefined();

      // 2. Domain @decider binding overrides global mode: 'inherit'
      app.decisions.updateConfig({ mode: 'inherit', binding: null }, { global: true });
      app.roles.setRoleBinding(
        'decider',
        { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        { domain: 'work' },
      );
      const workStatus = app.decisions.getEffectiveStatus('work');
      expect(workStatus.effectiveLabel).toContain('anthropic');
      expect(app.decisions.getEffectiveStatus('personal').effectiveLabel).not.toContain(
        'anthropic',
      );

      // 3. `orc decision agent auto` in domain overrides global dedicated decider
      app.decisions.setAgentBinding('native:anthropic@claude-sonnet-4', { global: true });
      expect(app.decisions.getEffectiveStatus('personal').effectiveLabel).toContain('anthropic');
      await runCli(app, ['decision', 'agent', 'auto']);
      const workAutoStatus = app.decisions.getEffectiveStatus('work');
      expect(workAutoStatus.config.mode).toBe('auto');
      expect(workAutoStatus.config.binding).toBeUndefined();
      expect(app.decisions.getEffectiveStatus('personal').config.mode).toBe('dedicated');
    } finally {
      await app.close();
    }
  });

  it('F-6: orc_get_config returns active domain council config and role fallbacks deduplicate against domain-overridden primary', async () => {
    const app = createSeededApp();
    try {
      const work = app.domains.resolve('work');

      // 1. orc_get_config({ section: 'roles' }) returns active domain effective council
      app.roles.setCouncilMaster(
        { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
        { global: true },
      );
      app.roles.setCouncilMaster(
        { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        { domain: 'work' },
      );
      const bundle = app.plugins.resolve({
        mode: 'main',
        domainId: work.id,
        domainSlug: work.slug,
        sessionId: 'ses_mcp_f6',
        cwd: process.cwd(),
        permissionMode: 'auto',
      });
      const getCfg = bundle.tools.find((t) => t.name === 'orc_get_config')!;
      const cfgRes = await getCfg.execute(
        { section: 'roles' },
        { runId: 'r_f6', sessionId: 'ses_mcp_f6', signal: new AbortController().signal },
      );
      expect(cfgRes.isError).toBe(false);
      const parsed = JSON.parse(cfgRes.content) as {
        roles: { council: { master?: { providerId?: string } } };
      };
      expect(parsed.roles.council.master?.providerId).toBe('anthropic');

      // 2. Domain-overridden primary deduplicates inherited global fallback matching the new primary
      app.roles.setRoleBinding(
        'fixer',
        { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
        {
          global: true,
          fallbacks: [
            { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
            { harnessKind: 'native', providerId: 'openai', model: 'gpt-5-mini' },
          ],
        },
      );
      app.roles.setRoleBinding(
        'fixer',
        { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        { domain: 'work' },
      );
      const workFixerView = app.roles.getRoleView('fixer', app.domains.resolve('work'));
      expect(workFixerView.configuredBinding?.providerId).toBe('anthropic');
      expect(
        workFixerView.configuredFallbacks.some(
          (fb) => fb.providerId === 'anthropic' && fb.model === 'claude-sonnet-4',
        ),
      ).toBe(false);
      expect(
        workFixerView.configuredFallbacks.some(
          (fb) => fb.providerId === 'openai' && fb.model === 'gpt-5-mini',
        ),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';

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

describe('S-248 T3 · CLI domain-default scoping & registry guards', () => {
  it('domain-overridable CLI commands default to active domain, support --global, and reject --global + --domain', async () => {
    const app = createTestApp();
    try {
      // 1. role set (default -> active domain 'work', global untouched)
      const r1 = await runCli(app, ['role', 'set', 'fixer', 'native:anthropic@claude-sonnet-4']);
      expect(r1.stdout).toContain('[scope: domain:work]');
      expect(app.roles.getConfig().roles.fixer).toBeUndefined();
      expect(app.roles.getRoleBinding('fixer', app.domains.get('work'))?.providerId).toBe(
        'anthropic',
      );
      expect(app.roles.getRoleBinding('fixer', app.domains.get('personal'))).toBeUndefined();

      // role set --global
      const r1g = await runCli(app, [
        'role',
        'set',
        'fixer',
        'native:openai@gpt-5',
        '--global',
      ]);
      expect(r1g.stdout).toContain('[scope: global]');
      expect(app.roles.getConfig().roles.fixer?.binding?.providerId).toBe('openai');

      // conflict: --global + --domain
      await expect(
        runCli(app, [
          'role',
          'set',
          'fixer',
          'native:openai@gpt-5',
          '--global',
          '--domain',
          'work',
        ]),
      ).rejects.toThrow(/Cannot combine --global with --domain/);

      // 2. main think / style / agent
      const m1 = await runCli(app, ['main', 'think', 'high']);
      expect(m1.stdout).toContain('[scope: domain:work]');
      expect(app.getUiPreferences().mainReasoningEffort).not.toBe('high');
      expect(app.domains.get('work')?.policy?.session?.mainReasoningEffort).toBe('high');

      const m2 = await runCli(app, ['main', 'style', 'orchestrator']);
      expect(m2.stdout).toContain('[scope: domain:work]');
      expect(app.domains.get('work')?.policy?.session?.defaultSessionStyle).toBe('orchestrator');

      const m3 = await runCli(app, ['main', 'agent', 'native:anthropic@claude-sonnet-4']);
      expect(m3.stdout).toContain('[scope: domain:work]');
      expect(app.getUiPreferences().mainBinding).toBeUndefined();
      expect(app.domains.get('work')?.policy?.session?.mainBinding?.providerId).toBe('anthropic');

      // 3. decision on / timeout / scenario
      const d1 = await runCli(app, ['decision', 'timeout', '9000']);
      expect(d1.stdout).toContain('[scope: domain:work]');
      expect(app.decisions.getConfig().timeoutMs).not.toBe(9000);
      expect(app.decisions.getEffectiveConfig('work').timeoutMs).toBe(9000);

      // 4. lang
      const l1 = await runCli(app, ['lang', 'zh']);
      expect(l1.stdout).toContain('[scope: domain:work]');
      expect(app.getUiPreferences().language).toBe('auto');
      expect(app.domains.get('work')?.policy?.session?.language).toBe('zh-CN');

      // 5. worktree mode
      const w1 = await runCli(app, ['worktree', 'mode', 'off']);
      expect(w1.stdout).toContain('[scope: domain:work]');
      expect(app.worktrees.getPreferenceEnabled()).toBe(true);
      expect(app.worktrees.isAutoWorktreeEnabled('work')).toBe(false);

      // 6. review prefs set / reset
      const rv1 = await runCli(app, ['review', 'prefs', 'set', '--save', 'on']);
      expect(rv1.stdout).toContain('[scope: domain:work]');
      expect(app.review.getPreferences().saveByDefault).toBe(false);
      expect(app.review.getEffectivePreferences('work').saveByDefault).toBe(true);

      const rv2 = await runCli(app, ['review', 'prefs', 'reset']);
      expect(rv2.stdout).toContain('[scope: domain:work]');
      expect(app.review.getEffectivePreferences('work').saveByDefault).toBe(false);

      // 7. prompt set / unset
      const p1 = await runCli(app, ['prompt', 'set', 'role:fixer', '--content', 'Work rule']);
      expect(p1.stdout).toContain('[scope: domain:work]');
      expect(app.prompts.getGlobalOverrides().roles?.fixer).toBeUndefined();
      expect(app.prompts.getDomainOverrides('work').roles?.fixer?.content).toBe('Work rule');

      const p2 = await runCli(app, ['prompt', 'unset', 'role:fixer']);
      expect(p2.stdout).toContain('[scope: domain:work]');
      expect(app.prompts.getDomainOverrides('work').roles?.fixer).toBeUndefined();

      // 8. preset use
      app.agents.saveAgentPreset({
        id: 'claude-fast',
        binding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        reasoningEffort: 'low',
      });
      const pr1 = await runCli(app, ['preset', 'use', 'claude-fast']);
      expect(pr1.stdout).toContain('[scope: domain:work]');
      expect(app.agents.getActiveAgentPresetId()).toBeUndefined();
      expect(app.domains.get('work')?.policy?.session?.mainReasoningEffort).toBe('low');

      const pr2 = await runCli(app, ['preset', 'use', 'claude-fast', '--global']);
      expect(pr2.stdout).toContain('[scope: global]');
      expect(app.agents.getActiveAgentPresetId()).toBe('claude-fast');
    } finally {
      await app.close();
    }
  });

  it('enforces explicit --global / --domain guards on provider use, agent use, and registry commands', async () => {
    const app = createTestApp();
    try {
      // provider use requires --global
      await expect(runCli(app, ['provider', 'use', 'anthropic'])).rejects.toThrow(/--global/);
      const pu = await runCli(app, ['provider', 'use', 'anthropic', '--global']);
      expect(pu.stdout).toContain('[scope: global]');

      // agent use requires --global
      await expect(runCli(app, ['agent', 'use', 'native'])).rejects.toThrow(/--global/);
      const au = await runCli(app, ['agent', 'use', 'native', '--global']);
      expect(au.stdout).toContain('[scope: global]');

      // kb add requires --domain/--domains or --global
      await expect(
        runCli(app, ['kb', 'add', 'my-wiki', '--kind', 'local-markdown', '--dir', '/tmp/wiki']),
      ).rejects.toThrow(/Refusing to register globally without --global/);
      const kb1 = await runCli(app, [
        'kb',
        'add',
        'my-wiki',
        '--kind',
        'local-markdown',
        '--dir',
        '/tmp/wiki',
        '--domain',
        'work',
      ]);
      expect(kb1.stdout).toContain('[scope: domain:work]');

      // mcp add requires --domain or --global
      await expect(
        runCli(app, ['mcp', 'add', 'srv1', '--transport', 'stdio', '--command', 'echo']),
      ).rejects.toThrow(/Refusing to register globally without --global/);
      const mcp1 = await runCli(app, [
        'mcp',
        'add',
        'srv1',
        '--transport',
        'stdio',
        '--command',
        'echo',
        '--domain',
        'work',
      ]);
      expect(mcp1.stdout).toContain('[scope: domain:work]');

      // mcp profile set requires --domain or --global
      await expect(
        runCli(app, ['mcp', 'profile', 'set', 'prof1', '--server-tool', 'srv1:ping']),
      ).rejects.toThrow(/Refusing to register globally without --global/);
      const mp1 = await runCli(app, [
        'mcp',
        'profile',
        'set',
        'prof1',
        '--server-tool',
        'srv1:ping',
        '--global',
      ]);
      expect(mp1.stdout).toContain('[scope: global]');

      // hook add requires --domain or --global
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
      ).rejects.toThrow(/Refusing to register globally without --global/);
      const hk1 = await runCli(app, [
        'hook',
        'add',
        'hk1',
        '--transport',
        'exec',
        '--event',
        'handoff.created',
        '--command',
        'echo',
        '--domain',
        'work',
      ]);
      expect(hk1.stdout).toContain('[scope: domain:work]');

      // skill policy set requires --domain or --global
      await expect(
        runCli(app, ['skill', 'policy', 'set', 'my-skill', '--load-mode', 'eager']),
      ).rejects.toThrow(/Refusing to register globally without --global/);
      const sp1 = await runCli(app, [
        'skill',
        'policy',
        'set',
        'my-skill',
        '--load-mode',
        'eager',
        '--global',
      ]);
      expect(sp1.stdout).toContain('[scope: global]');
    } finally {
      await app.close();
    }
  });
});

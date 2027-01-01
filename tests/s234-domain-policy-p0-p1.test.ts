import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDomainDetailLines } from '../src/app/domain-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildSageContextParts } from '../src/app/sage-context.js';
import { buildCli } from '../src/cli/bin.js';
import { executeDomainConfigSlashCommand } from '../src/cli/domain-config-command.js';
import {
  filterAgentPresetsForDomain,
  isAgentPresetAllowedInDomain,
  normalizeAgentPresetDomains,
  normalizeAgentPresetsConfig,
} from '../src/domain/agent-presets.js';
import {
  formatDomainPolicySummary,
  mergeDomainPolicy,
  normalizeStoredDomainPolicy,
  resolveEffectiveDomainPolicy,
  validateDomainPolicy,
  type DomainPolicy,
} from '../src/domain/domain-policy.js';
import {
  sanitizeDomainForSync,
  sanitizeSettingForSync,
  SyncPayloadSecurityError,
} from '../src/domain/sync.js';
import { buildOrcConfigSnapshot } from '../src/plugins/orc-control-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function runCliJson(orcHome: string, argv: string[]): Promise<Record<string, unknown>> {
  const prevHome = process.env['ORC_HOME'];
  process.env['ORC_HOME'] = orcHome;
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cli = buildCli();
    cli.exitOverride();
    await cli.parseAsync(['node', 'orc', '-y', ...argv]);
    return JSON.parse(chunks.join('')) as Record<string, unknown>;
  } finally {
    process.stdout.write = origWrite;
    if (prevHome === undefined) {
      delete process.env['ORC_HOME'];
    } else {
      process.env['ORC_HOME'] = prevHome;
    }
  }
}

describe('S-234 · DomainPolicy P0+P1 pure schema, validation, merge & resolution', () => {
  it('validates, merges, null-clears, normalizes leniently, and resolves effective P0+P1 sections', () => {
    const validated = validateDomainPolicy({
      safety: {
        permissionMode: 'ask',
        dangerGuard: 'strict',
        useWorktree: true,
        safeReadonlyScripts: ['scripts/check.sh', 'scripts/check.sh', 'inspect.py'],
      },
      session: {
        mainBinding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
        mainReasoningEffort: 'high',
        reasoningEffort: 'xhigh',
        defaultSessionStyle: 'orchestrator',
        outputMode: 'minimal',
        language: 'zh-CN',
        injectWorkspaceContext: false,
        mainOffloadMaxReadonlySteps: 8,
        mainOffloadMaxElapsedMs: 45_000,
      },
      roles: {
        fixer: {
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
          fallbacks: [
            { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
            { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet' },
          ],
          systemPromptOverride: 'Follow strict corporate conventions.',
        },
        reviewer: {
          binding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet' },
        },
      },
      decision: {
        enabled: true,
        mode: 'dedicated',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
        reasoningEffort: 'low',
        timeoutMs: 6_000,
        minConfidence: 'high',
        auditEnabled: false,
        scenarios: { main_route: true, danger_guard: false },
        safeHttpGetHosts: ['Api.Internal.Lan', '*.docs.lan'],
        scenarioTimeouts: { handoff_distill: 12_000 },
      },
      knowledgeRetrieval: {
        enabled: true,
        timeoutMs: 5_000,
        maxWrapupHits: 8,
        maxKbHits: 3,
        maxContextChars: 2_000,
        maxWorkerBriefChars: 800,
        useDecisionQuery: true,
        includeQuickExternalKb: true,
      },
    });

    expect(validated?.safety?.safeReadonlyScripts).toEqual(['scripts/check.sh', 'inspect.py']);
    expect(validated?.roles?.fixer?.fallbacks).toHaveLength(1);
    expect(validated?.decision?.safeHttpGetHosts).toEqual(['api.internal.lan', '*.docs.lan']);

    // Effective resolution overlays domain overrides on top of global defaults
    const effective = resolveEffectiveDomainPolicy(
      {
        safeReadonlyScripts: ['global.sh'],
        session: {
          outputMode: 'standard',
          language: 'en-US',
          defaultSessionStyle: 'sage',
          reasoningEffort: 'medium',
          mainReasoningEffort: 'low',
          injectWorkspaceContext: true,
          mainOffloadMaxReadonlySteps: 5,
          mainOffloadMaxElapsedMs: 25_000,
        },
        roles: {
          oracle: { binding: { harnessKind: 'native', providerId: 'openai', model: 'o3' } },
          fixer: { binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1' } },
        },
        decision: {
          enabled: true,
          mode: 'auto',
          timeoutMs: 8_000,
          minConfidence: 'medium',
          scenarios: {
            main_route: true,
            main_offload: true,
            handoff_distill: true,
            task_health: true,
            danger_guard: true,
            session_title: true,
            knowledge_query: true,
          },
          scenarioTimeouts: { main_route: 4_000 },
        },
        knowledgeRetrieval: {
          enabled: true,
          timeoutMs: 3_500,
          maxWrapupHits: 5,
          maxKbHits: 5,
        },
      },
      validated,
    );

    expect(effective.safety.safeReadonlyScripts).toEqual(['scripts/check.sh', 'inspect.py']);
    expect(effective.session.outputMode).toBe('minimal');
    expect(effective.session.language).toBe('zh-CN');
    expect(effective.session.defaultSessionStyle).toBe('orchestrator');
    expect(effective.session.injectWorkspaceContext).toBe(false);
    expect(effective.session.mainOffloadMaxReadonlySteps).toBe(8);
    expect(effective.session.mainOffloadMaxElapsedMs).toBe(45_000);
    expect(effective.roles.fixer?.binding?.model).toBe('gpt-5');
    expect(effective.roles.oracle?.binding?.model).toBe('o3');
    expect(effective.decision.mode).toBe('dedicated');
    expect(effective.decision.minConfidence).toBe('high');
    expect(effective.decision.scenarios.danger_guard).toBe(false);
    expect(effective.decision.scenarios.main_offload).toBe(true);
    expect(effective.decision.scenarioTimeouts).toEqual({
      main_route: 4_000,
      handoff_distill: 12_000,
    });
    expect(effective.knowledgeRetrieval.maxWrapupHits).toBe(8);
    expect(effective.knowledgeRetrieval.maxKbHits).toBe(3);

    // Sparse merge & null clearing (per-roleId, per-role-field, nested decision maps, scripts)
    const patched = mergeDomainPolicy(validated, {
      safety: { safeReadonlyScripts: null },
      session: { outputMode: null, mainOffloadMaxReadonlySteps: null },
      roles: {
        reviewer: null,
        fixer: { systemPromptOverride: null },
      },
      decision: {
        scenarios: { danger_guard: null },
        scenarioTimeouts: { handoff_distill: null },
      },
      knowledgeRetrieval: { maxKbHits: null },
    });

    expect(patched?.safety?.safeReadonlyScripts).toBeUndefined();
    expect(patched?.session?.outputMode).toBeUndefined();
    expect(patched?.session?.language).toBe('zh-CN');
    expect(patched?.roles?.reviewer).toBeUndefined();
    expect(patched?.roles?.fixer?.binding?.model).toBe('gpt-5');
    expect(patched?.roles?.fixer?.systemPromptOverride).toBeUndefined();
    expect(patched?.decision?.scenarios?.danger_guard).toBeUndefined();
    expect(patched?.decision?.scenarios?.main_route).toBe(true);
    expect(patched?.decision?.scenarioTimeouts).toBeUndefined();
    expect(patched?.knowledgeRetrieval?.maxKbHits).toBeUndefined();
    expect(patched?.knowledgeRetrieval?.maxWrapupHits).toBe(8);

    // Strict rejections
    expect(() => validateDomainPolicy({ roles: { council: {} } })).toThrow(/Unknown domain policy field/u);
    expect(() =>
      validateDomainPolicy({ session: { mainOffloadMaxReadonlySteps: 999 } }),
    ).toThrow(/out of range/u);
    expect(() =>
      validateDomainPolicy({ decision: { safeHttpGetHosts: ['https://bad.example/path'] } }),
    ).toThrow(/malformed hostname/u);
    expect(() =>
      validateDomainPolicy({ knowledgeRetrieval: { timeoutMs: 100 } }),
    ).toThrow(/out of range/u);

    // Lenient normalization tolerates legacy/corrupt fields without throwing
    const lenient = normalizeStoredDomainPolicy({
      safety: { safeReadonlyScripts: ['ok.sh', '', 123] },
      session: { outputMode: 'minimal', mainOffloadMaxReadonlySteps: 999, bogus: true },
      roles: { fixer: { binding: { harnessKind: 'native', providerId: 'openai' } }, council: {} },
      decision: { timeoutMs: 999_999, mode: 'invalid', scenarios: { main_route: false, bad: true } },
      knowledgeRetrieval: { maxKbHits: 99 },
    });
    expect(lenient?.safety?.safeReadonlyScripts).toEqual(['ok.sh']);
    expect(lenient?.session?.mainOffloadMaxReadonlySteps).toBe(50);
    expect(lenient?.roles?.fixer?.binding?.providerId).toBe('openai');
    expect(lenient?.decision?.timeoutMs).toBe(60_000);
    expect(lenient?.decision?.scenarios).toEqual({ main_route: false });
    expect(lenient?.knowledgeRetrieval?.maxKbHits).toBe(12);

    // Summary string includes new sections
    const summary = formatDomainPolicySummary(validated);
    expect(summary).toContain('safeScripts=2');
    expect(summary).toContain('output=minimal');
    expect(summary).toContain('roles=2');
    expect(summary).toContain('decision=dedicated');
    expect(summary).toContain('kbRetrieval=custom');
  });
});

describe('S-234 · Runtime wiring across Role, Decision, KR, Chat, WorkSession & AgentPreset', () => {
  it('applies per-domain RoleService overrides while preserving isReadOnlyRole and allowedProviders', async () => {
    const orcHome = await makeTempDir('orc-s234-roles-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-4.1-mini'],
      });
      app.agents.addProvider({
        id: 'anthropic',
        name: 'Anthropic',
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-sonnet',
        models: ['claude-sonnet'],
      });
      app.agents.useProvider('openai');

      const work = app.domains.create({
        slug: 'work',
        name: 'Work',
        allowedProviders: ['openai'],
        policy: {
          session: {
            mainBinding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
            mainReasoningEffort: 'high',
          },
          roles: {
            fixer: {
              binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
              fallbacks: [{ harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' }],
              systemPromptOverride: 'Work domain fixer guardrail.',
            },
            reviewer: {
              binding: {
                harnessKind: 'native',
                providerId: 'openai',
                model: 'gpt-5',
                permissionMode: 'auto',
              },
              systemPromptOverride: 'Work domain reviewer checklist.',
            },
          },
        },
      });

      // Global fixer uses anthropic, but work domain overrides fixer -> openai@gpt-5
      app.roles.setRoleBinding(
        'fixer',
        { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet' },
        { skipValidation: true },
      );

      const workFixer = app.roles.resolveRoleExecution('fixer', {
        domain: work,
        callerPermissionMode: 'ask',
      });
      expect(workFixer.binding.providerId).toBe('openai');
      expect(workFixer.binding.model).toBe('gpt-5');
      expect(workFixer.roleSystemPrompt).toContain('Work domain fixer guardrail.');

      const workCandidates = app.roles.getRoleCandidateBindings('fixer', work);
      expect(workCandidates.map((b) => b.model)).toEqual(['gpt-5', 'gpt-4.1-mini']);

      // Default domain still uses global fixer (anthropic)
      const def = app.domains.getActive();
      const defFixer = app.roles.resolveRoleExecution('fixer', {
        domain: def,
        callerPermissionMode: 'ask',
      });
      expect(defFixer.binding.providerId).toBe('anthropic');

      // session.mainBinding applies to main_chat when roles.main is unset
      const mainScenario = app.roles.resolveScenarioExecution('main_chat', { domain: work });
      expect(mainScenario.binding.model).toBe('gpt-4.1-mini');
      expect(mainScenario.effectiveReasoningEffort).toBe('high');

      // isReadOnlyRole invariant is never weakened even when domain role binding specifies permissionMode='auto'
      const workReviewer = app.roles.resolveRoleExecution('reviewer', {
        domain: work,
        callerPermissionMode: 'auto',
      });
      expect(workReviewer.effectivePermissionMode).toBe('readonly');
      expect(workReviewer.binding.permissionMode).toBe('readonly');

      // domain.allowedProviders enforcement rejects disallowed provider override
      const restricted = app.domains.update('work', {
        policy: {
          ...work.policy,
          roles: {
            ...work.policy?.roles,
            oracle: {
              binding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet' },
            },
          },
        },
      });
      expect(() =>
        app.roles.resolveRoleExecution('oracle', {
          domain: restricted,
          callerPermissionMode: 'readonly',
        }),
      ).toThrow(/not permitted/iu);
    } finally {
      app.close();
    }
  });

  it('applies per-domain DecisionService and KnowledgeRetrievalService overrides with global fallback', async () => {
    const orcHome = await makeTempDir('orc-s234-dec-kr-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-4.1-mini'],
      });
      app.agents.useProvider('openai');

      app.decisions.updateConfig(
        {
          enabled: true,
          timeoutMs: 8_000,
          minConfidence: 'medium',
          safeHttpGetHosts: ['global.example.com'],
          scenarioTimeouts: { main_route: 4_000 },
        },
        { global: true },
      );
      app.knowledgeRetrieval.updateConfig({
        enabled: true,
        timeoutMs: 3_500,
        maxWrapupHits: 5,
        maxKbHits: 5,
      });

      const work = app.domains.create({
        slug: 'work',
        name: 'Work',
        policy: {
          decision: {
            mode: 'dedicated',
            binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
            minConfidence: 'high',
            scenarios: { main_route: false },
            safeHttpGetHosts: ['docs.corp.lan'],
            scenarioTimeouts: { handoff_distill: 15_000 },
          },
          knowledgeRetrieval: {
            timeoutMs: 6_000,
            maxWrapupHits: 9,
            maxKbHits: 2,
          },
        },
      });

      // Global role_profiles.decider is NOT mutated by domain policy
      expect(app.roles.getRoleBinding('decider')).toBeUndefined();

      const workDecCfg = app.decisions.getEffectiveConfig(work);
      expect(workDecCfg.mode).toBe('dedicated');
      expect(workDecCfg.binding?.model).toBe('gpt-4.1-mini');
      expect(workDecCfg.minConfidence).toBe('high');
      expect(workDecCfg.scenarios.main_route).toBe(false);
      expect(workDecCfg.scenarios.danger_guard).toBe(true);
      expect(workDecCfg.safeHttpGetHosts).toEqual(['docs.corp.lan']);
      expect(workDecCfg.scenarioTimeouts).toEqual({
        main_route: 4_000,
        handoff_distill: 15_000,
      });

      // Deterministic danger_guard rules are NEVER downgraded by domain decision overrides
      const dangerousOutcome = await app.decisions.decideDangerGuard(
        {
          request: {
            toolName: 'bash',
            toolKind: 'execute',
            title: 'rm -rf /',
            input: { command: 'rm -rf /' },
          },
          commandText: 'rm -rf /',
        },
        { domainId: work.id, domainSlug: work.slug },
      );
      expect(dangerousOutcome.source).toBe('fast_path');
      expect(dangerousOutcome.result.dangerous).toBe(true);

      // Domain safeHttpGetHosts fast-path works for corp host
      const safeCorpGet = await app.decisions.decideDangerGuard(
        {
          request: {
            toolName: 'bash',
            toolKind: 'execute',
            title: 'curl https://docs.corp.lan/api',
            input: { command: 'curl -s https://docs.corp.lan/api' },
          },
          commandText: 'curl -s https://docs.corp.lan/api',
        },
        { domainId: work.id, domainSlug: work.slug },
      );
      expect(safeCorpGet.source).toBe('fast_path');
      expect(safeCorpGet.result.dangerous).toBe(false);

      // KnowledgeRetrievalService merges per-domain overrides and falls back to global on default domain
      const workKr = app.knowledgeRetrieval.getConfig('work');
      expect(workKr.timeoutMs).toBe(6_000);
      expect(workKr.maxWrapupHits).toBe(9);
      expect(workKr.maxKbHits).toBe(2);
      expect(workKr.enabled).toBe(true);

      const defaultKr = app.knowledgeRetrieval.getConfig('default');
      expect(defaultKr.timeoutMs).toBe(3_500);
      expect(defaultKr.maxWrapupHits).toBe(5);
      expect(defaultKr.maxKbHits).toBe(5);

      // formatDomainDetailLines displays active P0+P1 sections
      const detail = formatDomainDetailLines(
        work,
        app.domains.resolveEffectivePolicy(work),
        app.domains.getLinkedCounts(work.slug),
      ).join('\n');
      expect(detail).toContain('decision:');
      expect(detail).toContain('knowledgeRetrieval:');
    } finally {
      app.close();
    }
  });

  it('applies per-domain session preferences in WorkSessionService and ChatService', async () => {
    const orcHome = await makeTempDir('orc-s234-session-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ orcHome, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5'],
      });
      app.agents.useProvider('openai');
      app.updateUiPreferences({
        defaultSessionStyle: 'sage',
        outputMode: 'standard',
        injectWorkspaceContext: true,
      });

      const work = app.domains.create({
        slug: 'work',
        name: 'Work',
        policy: {
          safety: { safeReadonlyScripts: ['scripts/readonly-check.sh'] },
          session: {
            defaultSessionStyle: 'orchestrator',
            outputMode: 'minimal',
            injectWorkspaceContext: false,
          },
        },
      });

      // WorkSessionService uses domain defaultSessionStyle
      const wsWork = app.workSessions.createWorkSession({
        domainSlug: 'work',
        title: 'Work Orchestrated Task',
        goal: 'Test per-domain style',
        cwd: orcHome,
      });
      expect(wsWork.policy.style).toBe('orchestrator');

      const wsDefault = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Default Sage Task',
        goal: 'Test global fallback style',
        cwd: orcHome,
      });
      expect(wsDefault.policy.style).toBe('sage');

      // ChatService applies domain outputMode='minimal' & injectWorkspaceContext=false
      const mainWork = app.chat.getOrCreateMainSession(work, orcHome);
      await app.chat.sendMessage({
        sessionId: mainWork.id,
        input: 'hello work',
      });
      const lastCall = bridge.calls[bridge.calls.length - 1];
      expect(lastCall?.systemPrompt ?? '').toContain('Output Mode: Minimal');
    } finally {
      app.close();
    }
  });

  it('scopes AgentPresets by domains across pure helpers, AgentService, and MCP snapshot', async () => {
    expect(normalizeAgentPresetDomains([' Work ', 'WORK', 'team'])).toEqual(['work', 'team']);
    expect(normalizeAgentPresetDomains([])).toBeUndefined();

    const normalized = normalizeAgentPresetsConfig({
      presets: [
        {
          id: 'corp-fast',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
          reasoningEffort: 'low',
          domains: ['Work', 'work'],
        },
        {
          id: 'global-pro',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
          reasoningEffort: 'high',
        },
      ],
    });
    expect(normalized.presets[0]?.domains).toEqual(['work']);
    expect(normalized.presets[1]?.domains).toBeUndefined();
    expect(isAgentPresetAllowedInDomain(normalized.presets[0]!, 'work')).toBe(true);
    expect(isAgentPresetAllowedInDomain(normalized.presets[0]!, 'default')).toBe(false);
    expect(filterAgentPresetsForDomain(normalized.presets, 'default').map((p) => p.id)).toEqual([
      'global-pro',
    ]);

    const orcHome = await makeTempDir('orc-s234-presets-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-4.1-mini'],
      });
      app.agents.useProvider('openai');
      const work = app.domains.create({ slug: 'work', name: 'Work' });
      const def = app.domains.getActive();

      app.agents.saveAgentPreset({
        id: 'work-only',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
        reasoningEffort: 'low',
        domains: ['work'],
        domain: work,
      });
      app.agents.saveAgentPreset({
        id: 'shared',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
        reasoningEffort: 'medium',
        domain: def,
      });

      expect(app.agents.listAgentPresets({ domainSlug: 'default' }).map((p) => p.id)).toEqual([
        'shared',
      ]);
      expect(app.agents.listAgentPresets({ domainSlug: 'work' }).map((p) => p.id)).toEqual([
        'work-only',
        'shared',
      ]);

      // Activating work-only preset in default domain is rejected
      expect(() => app.agents.activateAgentPreset('work-only', { domain: def })).toThrow(
        /not allowed in domain 'default'/iu,
      );
      expect(app.agents.activateAgentPreset('work-only', { domain: work }).preset.id).toBe(
        'work-only',
      );

      // MCP orc_get_config snapshot includes domains
      const snap = (await buildOrcConfigSnapshot(app, orcHome, 'presets')) as {
        presets: { items: Array<{ id: string; domains: string[] | null }> };
      };
      expect(snap.presets.items.find((i) => i.id === 'work-only')?.domains).toEqual(['work']);
      expect(snap.presets.items.find((i) => i.id === 'shared')?.domains).toBeNull();
    } finally {
      app.close();
    }
  });

  it('preserves P0+P1 DomainPolicy and AgentPreset.domains in sync sanitization and rejects secrets', () => {
    const policy: DomainPolicy = {
      safety: { safeReadonlyScripts: ['scripts/lint.sh'] },
      session: { outputMode: 'minimal', language: 'zh-CN', mainOffloadMaxReadonlySteps: 7 },
      roles: {
        fixer: {
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
          systemPromptOverride: 'Keep diffs minimal.',
        },
      },
      decision: { mode: 'auto', minConfidence: 'high', scenarios: { main_route: true } },
      knowledgeRetrieval: { maxWrapupHits: 6, maxKbHits: 4 },
    };

    const syncedDomain = sanitizeDomainForSync({
      slug: 'Work',
      name: 'Work',
      description: 'Corp domain',
      policy,
      ...({ defaultCwd: '/Users/dev/work', isActive: true } as Record<string, unknown>),
    });
    expect(syncedDomain.slug).toBe('work');
    expect('defaultCwd' in syncedDomain).toBe(false);
    expect('isActive' in syncedDomain).toBe(false);
    expect(syncedDomain.policy).toEqual(policy);

    // Plaintext secret inside roles.*.systemPromptOverride is rejected
    expect(() =>
      sanitizeDomainForSync({
        slug: 'work',
        name: 'Work',
        description: '',
        policy: {
          roles: {
            fixer: {
              systemPromptOverride: 'Use token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
            },
          },
        },
      }),
    ).toThrow(SyncPayloadSecurityError);

    // agent_presets sync preserves normalized domains
    const syncedPresets = sanitizeSettingForSync('agent_presets', {
      presets: [
        {
          id: 'corp-fast',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
          reasoningEffort: 'low',
          domains: ['Work', 'WORK', 'team'],
        },
      ],
    });
    expect(syncedPresets?.value).toEqual({
      presets: [
        {
          id: 'corp-fast',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
          reasoningEffort: 'low',
          domains: ['work', 'team'],
        },
      ],
    });
  });

  it('supports CLI domain config P0+P1 flags, preset --domains/--domain, and REPL $domain config', async () => {
    const orcHome = await makeTempDir('orc-s234-cli-');

    // Seed provider and domain via OrcApp
    const seedApp = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      seedApp.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-4.1-mini'],
      });
      seedApp.agents.useProvider('openai');
      seedApp.domains.create({ slug: 'work', name: 'Work' });
    } finally {
      seedApp.close();
    }

    // CLI domain config with P0+P1 flags
    const configured = await runCliJson(orcHome, [
      'domain',
      'config',
      'work',
      '--safe-readonly-scripts',
      'scripts/check.sh,scripts/info.py',
      '--main-binding',
      'native:openai@gpt-4.1-mini',
      '--main-effort',
      'high',
      '--effort',
      'xhigh',
      '--session-style',
      'orchestrator',
      '--output-mode',
      'minimal',
      '--language',
      'zh-CN',
      '--inject-workspace-context',
      'off',
      '--main-offload-steps',
      '9',
      '--main-offload-ms',
      '40000',
      '--role-override',
      'fixer=native:openai@gpt-5',
      '--role-override',
      'reviewer=native:openai@gpt-4.1-mini',
      '--decision-enabled',
      'on',
      '--decision-mode',
      'dedicated',
      '--decision-binding',
      'native:openai@gpt-4.1-mini',
      '--decision-min-confidence',
      'high',
      '--kr-enabled',
      'on',
      '--kr-timeout-ms',
      '5500',
      '--kr-max-wrapup-hits',
      '7',
      '--kr-max-kb-hits',
      '3',
      '--json',
    ]);

    const policy = configured['policy'] as DomainPolicy;
    expect(policy.safety?.safeReadonlyScripts).toEqual(['scripts/check.sh', 'scripts/info.py']);
    expect(policy.session?.mainBinding?.model).toBe('gpt-4.1-mini');
    expect(policy.session?.mainReasoningEffort).toBe('high');
    expect(policy.session?.reasoningEffort).toBe('xhigh');
    expect(policy.session?.defaultSessionStyle).toBe('orchestrator');
    expect(policy.session?.outputMode).toBe('minimal');
    expect(policy.session?.language).toBe('zh-CN');
    expect(policy.session?.injectWorkspaceContext).toBe(false);
    expect(policy.session?.mainOffloadMaxReadonlySteps).toBe(9);
    expect(policy.session?.mainOffloadMaxElapsedMs).toBe(40_000);
    expect(policy.roles?.fixer?.binding?.model).toBe('gpt-5');
    expect(policy.roles?.reviewer?.binding?.model).toBe('gpt-4.1-mini');
    expect(policy.decision?.mode).toBe('dedicated');
    expect(policy.decision?.minConfidence).toBe('high');
    expect(policy.knowledgeRetrieval?.timeoutMs).toBe(5_500);
    expect(policy.knowledgeRetrieval?.maxWrapupHits).toBe(7);
    expect(policy.knowledgeRetrieval?.maxKbHits).toBe(3);

    // Clear one role override via CLI
    const afterClearRole = await runCliJson(orcHome, [
      'domain',
      'config',
      'work',
      '--clear-role-override',
      'reviewer',
      '--json',
    ]);
    const policyAfterClear = afterClearRole['policy'] as DomainPolicy;
    expect(policyAfterClear.roles?.reviewer).toBeUndefined();
    expect(policyAfterClear.roles?.fixer?.binding?.model).toBe('gpt-5');

    // CLI preset add --domains + preset list --domain
    const addedPreset = await runCliJson(orcHome, [
      'preset',
      'add',
      'work-fast',
      'native:openai@gpt-4.1-mini',
      '--effort',
      'low',
      '--domains',
      'work',
      '--domain',
      'work',
      '--json',
    ]);
    expect(addedPreset['domains']).toEqual(['work']);

    const listDefault = await runCliJson(orcHome, ['preset', 'list', '--domain', 'default', '--json']);
    expect(listDefault['presets']).toEqual([]);
    const listWork = await runCliJson(orcHome, ['preset', 'list', '--domain', 'work', '--json']);
    expect((listWork['presets'] as Array<{ id: string }>).map((p) => p.id)).toEqual(['work-fast']);

    // REPL/TUI shared $domain config command (key=value, --policy-json, --clear)
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      const kvRes = executeDomainConfigSlashCommand(
        app,
        'work session.outputMode=standard roles.fixer=clear kr.maxKbHits=4'.replace(
          'kr.maxKbHits',
          'knowledgeRetrieval.maxKbHits',
        ),
        'default',
      );
      expect(kvRes.kind).toBe('updated');
      expect(kvRes.domain?.policy?.session?.outputMode).toBe('standard');
      expect(kvRes.domain?.policy?.roles?.fixer).toBeUndefined();
      expect(kvRes.domain?.policy?.knowledgeRetrieval?.maxKbHits).toBe(4);

      const clearRes = executeDomainConfigSlashCommand(app, 'work --clear', 'default');
      expect(clearRes.kind).toBe('updated');
      expect(clearRes.domain?.policy).toBeUndefined();
    } finally {
      app.close();
    }
  });
});

describe('S-234 · Reviewer remediation regressions (F-1..F-6)', () => {
  it('F-1: Layer 1/2 role lookup uses domain.policy.roles and roles.main takes precedence over session.mainBinding', async () => {
    const orcHome = await makeTempDir('orc-s234-f1-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ orcHome, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4.1',
        models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-5'],
      });
      app.agents.addProvider({
        id: 'anthropic',
        name: 'Anthropic',
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-sonnet',
        models: ['claude-sonnet'],
      });
      app.agents.useProvider('openai');

      app.roles.setRoleBinding(
        'orchestrator',
        { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet' },
        { skipValidation: true },
      );

      const work = app.domains.create({
        slug: 'work',
        name: 'Work',
        policy: {
          session: {
            mainBinding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
          },
          roles: {
            main: {
              binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
            },
            orchestrator: {
              binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
            },
          },
        },
      });

      // roles.main takes precedence over session.mainBinding for main_chat
      const mainScenario = app.roles.resolveScenarioExecution('main_chat', { domain: work });
      expect(mainScenario.binding.model).toBe('gpt-5');

      // Layer 2 orchestrator role uses domain.policy.roles.orchestrator while default domain keeps global anthropic
      const workOrch = app.roles.resolveRoleExecution('orchestrator', {
        domain: work,
        callerPermissionMode: 'ask',
      });
      expect(workOrch.binding.providerId).toBe('openai');
      expect(workOrch.binding.model).toBe('gpt-5');

      const defaultOrch = app.roles.resolveRoleExecution('orchestrator', {
        domain: app.domains.getActive(),
        callerPermissionMode: 'ask',
      });
      expect(defaultOrch.binding.providerId).toBe('anthropic');
      expect(defaultOrch.binding.model).toBe('claude-sonnet');

      // ChatService Layer 1 main turn also picks up roles.main over session.mainBinding
      const mainWork = app.chat.getOrCreateMainSession(work, orcHome);
      await app.chat.sendMessage({ sessionId: mainWork.id, input: 'ping work main' });
      expect(bridge.calls[bridge.calls.length - 1]?.binding.model).toBe('gpt-5');
    } finally {
      app.close();
    }
  });

  it('F-2: saves --domains <other> from any active domain and prevents domain-restricted preset leakage', async () => {
    const orcHome = await makeTempDir('orc-s234-f2-');
    const seedApp = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      seedApp.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-4.1-mini'],
      });
      seedApp.agents.useProvider('openai');
      seedApp.domains.create({ slug: 'work', name: 'Work' });
      // Active domain remains 'default'
      expect(seedApp.domains.getActive().slug).toBe('default');
    } finally {
      seedApp.close();
    }

    // Saving a preset with --domains work while active domain is default (no --domain flag) must succeed
    const added = await runCliJson(orcHome, [
      'preset',
      'add',
      'work-only-preset',
      'native:openai@gpt-4.1-mini',
      '--effort',
      'high',
      '--domains',
      'work',
      '--json',
    ]);
    expect(added['id']).toBe('work-only-preset');
    expect(added['domains']).toEqual(['work']);

    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      const def = app.domains.resolve('default');
      const work = app.domains.resolve('work');

      // Activate work-only-preset in work domain (writes to work domain policy, does not mutate global activePresetId)
      const activated = app.agents.activateAgentPreset('work-only-preset', { domain: work });
      expect(activated.preset.id).toBe('work-only-preset');
      expect(activated.scope.kind).toBe('domain');
      expect(app.agents.getActiveAgentPresetId()).toBeUndefined();
      expect(app.domains.get('work')?.policy?.session?.mainReasoningEffort).toBe('high');

      // resolveBinding in disallowed 'default' domain must NOT inherit work-only-preset's reasoningEffort
      const resolvedDefault = app.agents.resolveBinding({ domain: def });
      expect(resolvedDefault.binding.reasoningEffort).toBeUndefined();

      // resolveBinding in allowed 'work' domain uses the updated work domain binding
      const resolvedWork = app.agents.resolveBinding({ domain: app.domains.resolve('work') });
      expect(resolvedWork.binding.reasoningEffort).toBe('high');

      // resolveBindingOrPresetSpec rejects disallowed domain for both bare and preset: refs
      expect(() =>
        app.agents.resolveBindingOrPresetSpec('work-only-preset', { domain: def }),
      ).toThrow(/not allowed in domain 'default'/iu);
      expect(() =>
        app.agents.resolveBindingOrPresetSpec('preset:work-only-preset', { domainSlug: 'default' }),
      ).toThrow(/not allowed in domain 'default'/iu);
      expect(
        app.agents.resolveBindingOrPresetSpec('work-only-preset', { domain: work }).preset?.id,
      ).toBe('work-only-preset');
    } finally {
      app.close();
    }
  });

  it('F-3: domain effective session prefs, safety.permissionMode, and session.language apply without global shadowing', async () => {
    const orcHome = await makeTempDir('orc-s234-f3-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.updateUiPreferences({
        permissionMode: 'ask',
        reasoningEffort: 'low',
        mainReasoningEffort: 'low',
        defaultSessionStyle: 'sage',
        outputMode: 'standard',
        language: 'en-US',
        injectWorkspaceContext: true,
      });

      const work = app.domains.create({
        slug: 'work',
        name: 'Work',
        policy: {
          safety: { permissionMode: 'readonly' },
          session: {
            reasoningEffort: 'high',
            mainReasoningEffort: 'xhigh',
            defaultSessionStyle: 'orchestrator',
            outputMode: 'minimal',
            language: 'zh-CN',
            injectWorkspaceContext: false,
          },
        },
      });

      const effectiveWork = app.domains.resolveEffectivePolicy(work);
      expect(effectiveWork.safety.permissionMode).toBe('readonly');
      expect(effectiveWork.session.reasoningEffort).toBe('high');
      expect(effectiveWork.session.mainReasoningEffort).toBe('xhigh');
      expect(effectiveWork.session.defaultSessionStyle).toBe('orchestrator');
      expect(effectiveWork.session.outputMode).toBe('minimal');
      expect(effectiveWork.session.language).toBe('zh-CN');
      expect(effectiveWork.session.injectWorkspaceContext).toBe(false);

      // OrcApp.getLocaleInfo resolves per-domain session.language over global ui_preferences.language
      const prevOrcLang = process.env['ORC_LANG'];
      delete process.env['ORC_LANG'];
      try {
        expect(app.getLocaleInfo(undefined, 'default').locale).toBe('en-US');
        expect(app.getLocaleInfo(undefined, work).locale).toBe('zh-CN');
        app.domains.use('work');
        expect(app.getLocaleInfo().locale).toBe('zh-CN');
        expect(app.syncActiveLocale().locale).toBe('zh-CN');
      } finally {
        if (prevOrcLang !== undefined) process.env['ORC_LANG'] = prevOrcLang;
      }
    } finally {
      app.close();
    }
  });

  it('F-4: $domain config --decision-mode inherit --main-effort inherit writes "inherit" rather than null', async () => {
    const orcHome = await makeTempDir('orc-s234-f4-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.domains.create({ slug: 'work', name: 'Work' });

      const inheritRes = executeDomainConfigSlashCommand(
        app,
        'work --decision-mode inherit --main-effort inherit',
        'default',
      );
      expect(inheritRes.kind).toBe('updated');
      expect(inheritRes.domain?.policy?.decision?.mode).toBe('inherit');
      expect(inheritRes.domain?.policy?.session?.mainReasoningEffort).toBe('inherit');

      const clearRes = executeDomainConfigSlashCommand(
        app,
        'work --decision-mode clear --main-effort clear',
        'default',
      );
      expect(clearRes.kind).toBe('updated');
      expect(clearRes.domain?.policy?.decision?.mode).toBeUndefined();
      expect(clearRes.domain?.policy?.session?.mainReasoningEffort).toBeUndefined();
    } finally {
      app.close();
    }
  });

  it('F-5: dangerGuardCache isolates entries across domains with different effective decision policies', async () => {
    const orcHome = await makeTempDir('orc-s234-f5-');
    const bridge = new FakeBridge(async () => ({
      text: JSON.stringify({
        dangerous: true,
        category: 'remote_publish',
        reason: 'Suspicious POST payload',
        confidence: 'medium',
        signals: ['http_post'],
      }),
    }));
    const app = createOrcApp({ orcHome, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5'],
      });
      app.agents.useProvider('openai');
      app.decisions.updateConfig({ enabled: true, mode: 'inherit' }, { global: true });

      const relaxed = app.domains.create({
        slug: 'relaxed',
        name: 'Relaxed',
        policy: { decision: { enabled: true, minConfidence: 'low' } },
      });
      const strict = app.domains.create({
        slug: 'strict',
        name: 'Strict',
        policy: { decision: { enabled: true, minConfidence: 'high' } },
      });

      const greyInput = {
        request: {
          toolName: 'bash',
          toolKind: 'execute',
          title: 'curl -X POST https://api.example.com/deploy',
          input: { command: 'curl -X POST https://api.example.com/deploy' },
        },
        commandText: 'curl -X POST https://api.example.com/deploy',
      };

      // Relaxed domain accepts medium-confidence LLM verdict and caches it
      const firstRelaxed = await app.decisions.decideDangerGuard(greyInput, {
        domainId: relaxed.id,
        domainSlug: relaxed.slug,
      });
      expect(firstRelaxed.source).toBe('inherited_agent');
      expect(firstRelaxed.result.dangerous).toBe(true);
      expect(bridge.calls).toHaveLength(1);

      // Strict domain (minConfidence: high) must NOT reuse relaxed domain's cache entry
      const strictOutcome = await app.decisions.decideDangerGuard(greyInput, {
        domainId: strict.id,
        domainSlug: strict.slug,
      });
      expect(bridge.calls).toHaveLength(2);
      expect(strictOutcome.result.dangerous).toBe(false);
      expect(strictOutcome.result.signals).toContain('below_min_confidence');

      // Second call in relaxed domain hits its own cache without another LLM call
      const secondRelaxed = await app.decisions.decideDangerGuard(greyInput, {
        domainId: relaxed.id,
        domainSlug: relaxed.slug,
      });
      expect(secondRelaxed.result.dangerous).toBe(true);
      expect(bridge.calls).toHaveLength(2);
    } finally {
      app.close();
    }
  });

  it('F-6: sage-context KR config uses session domainSlug rather than active domain', async () => {
    const orcHome = await makeTempDir('orc-s234-f6-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.knowledgeRetrieval.updateConfig({
        enabled: true,
        maxContextChars: 4_000,
      });
      const work = app.domains.create({
        slug: 'work',
        name: 'Work',
        policy: {
          knowledgeRetrieval: {
            enabled: true,
            maxContextChars: 450,
          },
        },
      });
      // Active domain remains 'default' (maxContextChars = 4000)
      expect(app.domains.getActive().slug).toBe('default');

      const ws = app.workSessions.createWorkSession({
        domainSlug: 'work',
        title: 'Background Work Session',
        goal: 'Verify KR context char budget uses session domain',
        cwd: orcHome,
      });

      app.store.updateWorkSession(ws.id, {
        knowledgeRetrieval: {
          version: 1,
          domainSlug: 'work',
          retrievedAt: new Date().toISOString(),
          queries: ['test query'],
          querySource: 'heuristic',
          durationMs: 12,
          warnings: [],
          sourcesQueried: ['wrapups'],
          wrapupHits: Array.from({ length: 8 }, (_, idx) => ({
            kind: 'wrapup' as const,
            sourceId: 'wrapups',
            refId: `wrap_${idx + 1}`,
            sessionCode: `S-${idx + 1}`,
            title: `Prior Wrapup ${idx + 1}`,
            category: 'lesson' as const,
            snippet: `Detailed lesson ${idx + 1}: ${'A'.repeat(90)}`,
            score: 0.9 - idx * 0.05,
            updatedAt: new Date().toISOString(),
          })),
          kbHits: [],
        },
      });

      const parts = buildSageContextParts(
        app,
        {
          mode: 'work_session',
          domainId: work.id,
          domainSlug: work.slug,
          cwd: orcHome,
          sessionId: ws.transcriptSessionId,
          workSessionId: ws.id,
        },
        { contextBudget: false },
      );

      const dynamicBlock = parts.dynamicLines.join('\n');
      expect(dynamicBlock.length).toBeGreaterThan(0);
      // Bounded by work domain's maxContextChars (450) rather than active default domain's 4000
      expect(dynamicBlock.length).toBeLessThanOrEqual(520);
    } finally {
      app.close();
    }
  });

  it('Final F-1/F-3: getScenarioView hides disallowed presets, saveAgentPreset(activate) guards domain, and syncActiveLocale honors explicit non-active domain', async () => {
    const orcHome = await makeTempDir('orc-s234-final-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        models: ['gpt-5', 'gpt-4.1-mini'],
      });
      app.agents.useProvider('openai');
      app.updateUiPreferences({ language: 'en-US' });

      const work = app.domains.create({
        slug: 'work',
        name: 'Work',
        policy: {
          session: { language: 'zh-CN' },
        },
      });
      const def = app.domains.getActive();
      expect(def.slug).toBe('default');

      // 1. saveAgentPreset({ domains: ['work'], activate: true }) from disallowed active domain ('default') must throw
      expect(() =>
        app.agents.saveAgentPreset({
          id: 'work-only-act',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
          reasoningEffort: 'low',
          domains: ['work'],
          activate: true,
        }),
      ).toThrow(/not allowed in domain 'default'/iu);
      expect(app.agents.getActiveAgentPresetId()).toBeUndefined();

      // Saving without activate succeeds from 'default'
      const saved = app.agents.saveAgentPreset({
        id: 'work-only-act',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4.1-mini' },
        reasoningEffort: 'low',
        domains: ['work'],
      });
      expect(saved.domains).toEqual(['work']);

      // 2. RoleService.getScenarioView() falls back to effectiveRole when preset is disallowed in target domain
      app.roles.setScenarioTarget('main_chat', { kind: 'preset', presetId: 'work-only-act' }, work);
      const workView = app.roles.getScenarioView('main_chat', work);
      expect(workView.targetKind).toBe('preset');
      expect(workView.overridden).toBe(true);
      expect(workView.presetId).toBe('work-only-act');

      const defaultView = app.roles.getScenarioView('main_chat', def);
      expect(defaultView.targetKind).toBe('default');
      expect(defaultView.overridden).toBe(false);
      expect(defaultView.presetId).toBeUndefined();

      // 3. syncActiveLocale(undefined, nonActiveDomain) resolves non-active domain's language without switching active domain
      const prevOrcLang = process.env['ORC_LANG'];
      delete process.env['ORC_LANG'];
      try {
        expect(app.syncActiveLocale(undefined, work).locale).toBe('zh-CN');
        expect(app.domains.getActive().slug).toBe('default');
        expect(app.syncActiveLocale(undefined, def).locale).toBe('en-US');
      } finally {
        if (prevOrcLang !== undefined) process.env['ORC_LANG'] = prevOrcLang;
      }
    } finally {
      app.close();
    }
  });
});

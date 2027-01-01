import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { OrcApp } from '../src/app/orc-app.js';
import {
  formatDomainPolicySummary,
  isEmptyDomainPolicy,
  mergeDomainPolicy,
  normalizeStoredDomainPolicy,
  resolveEffectiveDomainPolicy,
  validateDomainPolicy,
} from '../src/domain/domain-policy.js';
import {
  ALL_PROMPT_TARGET_KEYS,
  PROMPT_OVERRIDES_SETTING_KEY,
  composePromptWithOverrides,
  countPromptOverrides,
  formatPromptTarget,
  getPromptOverrideFromMap,
  isEmptyPromptOverrideMap,
  isPromptTargetKey,
  mergePromptOverrideMaps,
  normalizePromptOverride,
  normalizePromptOverrideMap,
  parsePromptTarget,
  parsePromptTargetStrict,
  setPromptOverrideInMap,
  unsetPromptOverrideInMap,
  validatePromptOverride,
  validatePromptOverrideMap,
} from '../src/domain/prompt-overrides.js';
import { ROLE_IDS } from '../src/domain/roles.js';
import { LLM_SCENARIO_IDS } from '../src/domain/scenarios.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'orc-prompt-overrides-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PromptOverride domain model', () => {
  it('parses and formats all 14 scenarios, 10 roles, council:seat/master, and plan targets', () => {
    expect(ALL_PROMPT_TARGET_KEYS).toHaveLength(LLM_SCENARIO_IDS.length + ROLE_IDS.length + 3);

    for (const scenarioId of LLM_SCENARIO_IDS) {
      const key = `scenario:${scenarioId}` as const;
      const parsed = parsePromptTargetStrict(key);
      expect(parsed).toEqual({ kind: 'scenario', scenarioId, key });
      expect(isPromptTargetKey(key)).toBe(true);
      expect(formatPromptTarget(parsed)).toBe(key);
    }

    for (const roleId of ROLE_IDS) {
      const key = `role:${roleId}` as const;
      const parsed = parsePromptTargetStrict(key);
      expect(parsed).toEqual({ kind: 'role', roleId, key });
      expect(isPromptTargetKey(key)).toBe(true);
      expect(formatPromptTarget(parsed)).toBe(key);
    }

    expect(parsePromptTargetStrict('council:seat')).toEqual({
      kind: 'council',
      councilTarget: 'seat',
      key: 'council:seat',
    });
    expect(parsePromptTargetStrict('council:master')).toEqual({
      kind: 'council',
      councilTarget: 'master',
      key: 'council:master',
    });
    expect(parsePromptTargetStrict('plan')).toEqual({ kind: 'plan', key: 'plan' });

    // Forgiving normalization on parse
    expect(parsePromptTarget(' SCENARIO:Main-Chat ')).toEqual({
      kind: 'scenario',
      scenarioId: 'main_chat',
      key: 'scenario:main_chat',
    });
    expect(parsePromptTarget('role:@Fixer')).toEqual({
      kind: 'role',
      roleId: 'fixer',
      key: 'role:fixer',
    });

    // Reject invalid targets
    expect(parsePromptTarget('')).toBeUndefined();
    expect(parsePromptTarget('scenario:nonexistent')).toBeUndefined();
    expect(parsePromptTarget('role:unknown')).toBeUndefined();
    expect(parsePromptTarget('council:judge')).toBeUndefined();
    expect(parsePromptTarget('other:thing')).toBeUndefined();
    expect(isPromptTargetKey('scenario:main-chat')).toBe(false);
    expect(() => parsePromptTargetStrict('scenario:nope')).toThrow(/Invalid prompt target/i);
  });

  it('normalizes, validates, trims, and drops empty override entries', () => {
    expect(normalizePromptOverride({ content: '   ' })).toBeUndefined();
    expect(normalizePromptOverride({ content: '  Be concise.  ' })).toEqual({
      mode: 'append',
      content: 'Be concise.',
    });
    expect(normalizePromptOverride({ mode: 'invalid', content: 'Keep safe' })).toEqual({
      mode: 'append',
      content: 'Keep safe',
    });
    expect(normalizePromptOverride({ mode: 'prepend', content: 'First!' })).toEqual({
      mode: 'prepend',
      content: 'First!',
    });

    expect(validatePromptOverride({ content: '   \n\t ' })).toBeUndefined();
    expect(validatePromptOverride({ mode: 'replace', content: '  Custom prompt  ' })).toEqual({
      mode: 'replace',
      content: 'Custom prompt',
    });
    expect(() => validatePromptOverride({ mode: 'bogus', content: 'hi' })).toThrow(
      /Invalid prompt override mode/i,
    );
    expect(() => validatePromptOverride({ content: 'hi', extra: 1 })).toThrow(
      /Unknown prompt override field/i,
    );

    const normalizedMap = normalizePromptOverrideMap({
      scenarios: {
        review: { content: '  Check SQL injection. ' },
        main_chat: { content: '   ' },
        unknown_scenario: { content: 'ignored' },
      },
      roles: {
        fixer: { mode: 'prepend', content: 'Run tests first.' },
      },
      council: {
        seat: { content: '' },
        master: { mode: 'replace', content: 'Synthesize briefly.' },
      },
      plan: { content: '   ' },
    });
    expect(normalizedMap).toEqual({
      scenarios: {
        review: { mode: 'append', content: 'Check SQL injection.' },
      },
      roles: {
        fixer: { mode: 'prepend', content: 'Run tests first.' },
      },
      council: {
        master: { mode: 'replace', content: 'Synthesize briefly.' },
      },
    });
    expect(countPromptOverrides(normalizedMap)).toBe(3);
    expect(isEmptyPromptOverrideMap(normalizedMap)).toBe(false);
    expect(normalizePromptOverrideMap({ scenarios: { review: { content: '  ' } } })).toBeUndefined();

    expect(() =>
      validatePromptOverrideMap({
        scenarios: { nonexistent: { content: 'x' } },
      }),
    ).toThrow(/Unknown scenario prompt target/i);
    expect(() =>
      validatePromptOverrideMap({
        roles: { nonexistent: { content: 'x' } },
      }),
    ).toThrow(/Unknown role prompt target/i);
  });

  it('deep-merges sparse PromptOverrideMaps and prunes removed entries cleanly', () => {
    const base = setPromptOverrideInMap(undefined, 'scenario:review', {
      mode: 'append',
      content: 'Check types.',
    });
    const withRole = setPromptOverrideInMap(base, 'role:fixer', {
      mode: 'prepend',
      content: 'Minimal diff.',
    });
    const merged = mergePromptOverrideMaps(withRole, {
      scenarios: {
        main_chat: { mode: 'append', content: 'Reply in Chinese.' },
      },
      council: {
        seat: { mode: 'append', content: 'Cite file paths.' },
      },
      plan: { mode: 'append', content: 'Include rollback steps.' },
    });

    expect(getPromptOverrideFromMap(merged, 'scenario:review')?.content).toBe('Check types.');
    expect(getPromptOverrideFromMap(merged, 'scenario:main_chat')?.content).toBe(
      'Reply in Chinese.',
    );
    expect(getPromptOverrideFromMap(merged, 'role:fixer')?.content).toBe('Minimal diff.');
    expect(getPromptOverrideFromMap(merged, 'council:seat')?.content).toBe('Cite file paths.');
    expect(getPromptOverrideFromMap(merged, 'plan')?.content).toBe('Include rollback steps.');

    // Unsetting single keys leaves siblings untouched
    const withoutReview = unsetPromptOverrideInMap(merged, 'scenario:review');
    expect(getPromptOverrideFromMap(withoutReview, 'scenario:review')).toBeUndefined();
    expect(getPromptOverrideFromMap(withoutReview, 'scenario:main_chat')?.content).toBe(
      'Reply in Chinese.',
    );

    // Clearing all keys yields undefined
    const cleared = mergePromptOverrideMaps(merged, null);
    expect(cleared).toBeUndefined();
  });
});

describe('composePromptWithOverrides', () => {
  it('supports append, prepend, and replace across global and domain layers', () => {
    // No overrides
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
      }),
    ).toBe('BASE');

    // Global append + domain append
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        globalOverride: { mode: 'append', content: 'GLOBAL' },
        domainOverride: { mode: 'append', content: 'DOMAIN' },
      }),
    ).toBe('BASE\n\nGLOBAL\n\nDOMAIN');

    // Global prepend + domain prepend (domain goes first)
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        globalOverride: { mode: 'prepend', content: 'GLOBAL' },
        domainOverride: { mode: 'prepend', content: 'DOMAIN' },
      }),
    ).toBe('DOMAIN\n\nGLOBAL\n\nBASE');

    // Global replace + domain append (domain layers onto global's replaced text)
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        globalOverride: { mode: 'replace', content: 'GLOBAL_REPLACED' },
        domainOverride: { mode: 'append', content: 'DOMAIN_EXTRA' },
      }),
    ).toBe('GLOBAL_REPLACED\n\nDOMAIN_EXTRA');

    // Global replace + domain prepend (domain prepends onto global's replaced text)
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        globalOverride: { mode: 'replace', content: 'GLOBAL_REPLACED' },
        domainOverride: { mode: 'prepend', content: 'DOMAIN_PREFIX' },
      }),
    ).toBe('DOMAIN_PREFIX\n\nGLOBAL_REPLACED');

    // Global append + domain replace (domain replaces base + global)
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        globalOverride: { mode: 'append', content: 'GLOBAL' },
        domainOverride: { mode: 'replace', content: 'DOMAIN_ONLY' },
      }),
    ).toBe('DOMAIN_ONLY');

    // Global replace + domain replace
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        globalOverride: { mode: 'replace', content: 'GLOBAL_ONLY' },
        domainOverride: { mode: 'replace', content: 'DOMAIN_ONLY' },
      }),
    ).toBe('DOMAIN_ONLY');
  });

  it('applies optional heading to append/prepend blocks without wrapping replace', () => {
    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        globalOverride: { mode: 'append', content: 'G1' },
        heading: '## Custom Guidance',
      }),
    ).toBe('BASE\n\n## Custom Guidance\nG1');

    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        domainOverride: { mode: 'replace', content: 'FULL_CUSTOM' },
        heading: '## Custom Guidance',
      }),
    ).toBe('FULL_CUSTOM');
  });

  it('ALWAYS preserves safetyTail at the end even when global or domain uses replace', () => {
    const safetyTail = 'Return strictly valid JSON: {"verdict":"PASS|FAIL"}.';

    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        safetyTail,
        globalOverride: { mode: 'replace', content: 'GLOBAL_REPLACE' },
      }),
    ).toBe(`GLOBAL_REPLACE\n\n${safetyTail}`);

    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        safetyTail,
        globalOverride: { mode: 'append', content: 'GLOBAL_APPEND' },
        domainOverride: { mode: 'replace', content: 'DOMAIN_REPLACE' },
      }),
    ).toBe(`DOMAIN_REPLACE\n\n${safetyTail}`);

    expect(
      composePromptWithOverrides({
        basePrompt: 'BASE',
        safetyTail,
        globalOverride: { mode: 'replace', content: 'GLOBAL_REPLACE' },
        domainOverride: { mode: 'append', content: 'DOMAIN_APPEND' },
      }),
    ).toBe(`GLOBAL_REPLACE\n\nDOMAIN_APPEND\n\n${safetyTail}`);
  });
});

describe('DomainPolicy.prompts integration and SQLite round-trip', () => {
  it('validates, merges, normalizes, summarizes, and omits empty prompts in DomainPolicy', () => {
    const validated = validateDomainPolicy({
      guidelines: 'Keep PRs small.',
      prompts: {
        scenarios: {
          review: { mode: 'append', content: 'Verify migrations.' },
        },
        plan: { mode: 'prepend', content: 'List affected services first.' },
      },
    });
    expect(validated).toEqual({
      guidelines: 'Keep PRs small.',
      prompts: {
        scenarios: {
          review: { mode: 'append', content: 'Verify migrations.' },
        },
        plan: { mode: 'prepend', content: 'List affected services first.' },
      },
    });
    expect(isEmptyDomainPolicy(validated)).toBe(false);
    expect(formatDomainPolicySummary(validated)).toContain('guidelines');
    expect(formatDomainPolicySummary(validated)).toContain('prompts=2');

    // Deep-merge patch updates one target while preserving others and guidelines
    const merged = mergeDomainPolicy(validated, {
      prompts: {
        roles: {
          fixer: { mode: 'append', content: 'Add unit tests.' },
        },
        plan: null,
      },
    });
    expect(merged?.guidelines).toBe('Keep PRs small.');
    expect(merged?.prompts).toEqual({
      scenarios: {
        review: { mode: 'append', content: 'Verify migrations.' },
      },
      roles: {
        fixer: { mode: 'append', content: 'Add unit tests.' },
      },
    });

    // Clearing prompts & guidelines makes the policy empty (omitted -> undefined)
    const emptied = mergeDomainPolicy(merged, {
      guidelines: null,
      prompts: null,
    });
    expect(emptied).toBeUndefined();

    // Effective policy surfaces prompts and marks hasOverrides=true
    const effective = resolveEffectiveDomainPolicy(undefined, {
      prompts: {
        council: { master: { mode: 'append', content: 'Highlight security tradeoffs.' } },
      },
    });
    expect(effective.hasOverrides).toBe(true);
    expect(effective.prompts?.council?.master?.content).toBe('Highlight security tradeoffs.');

    // Lenient normalization drops malformed/empty prompts without throwing
    expect(
      normalizeStoredDomainPolicy({
        prompts: { scenarios: { review: { content: '   ' } } },
      }),
    ).toBeUndefined();
  });

  it('persists DomainPolicy.prompts in SQLite policy_json alongside systemPrompt and guidelines, omitting empty maps', () => {
    const dir = makeTempDir();
    const store = new SqliteStore({ dbPath: path.join(dir, 'orc.db') });
    try {
      const created = store.createDomain({
        slug: 'payments',
        name: 'Payments',
        systemPrompt: 'Domain system prompt stays intact.',
        policy: {
          guidelines: 'Always double-check idempotency keys.',
          prompts: {
            scenarios: {
              review: { mode: 'append', content: 'Check decimal precision.' },
            },
          },
        },
      });

      const reloaded = store.getDomainBySlug('payments');
      expect(reloaded?.systemPrompt).toBe('Domain system prompt stays intact.');
      expect(reloaded?.policy?.guidelines).toBe('Always double-check idempotency keys.');
      expect(reloaded?.policy?.prompts?.scenarios?.review).toEqual({
        mode: 'append',
        content: 'Check decimal precision.',
      });

      // Clearing prompts and guidelines stores NULL in policy_json
      store.updateDomain('payments', {
        policy: {
          prompts: {
            scenarios: {
              review: { content: '   ' },
            },
          },
        },
      });
      const cleared = store.getDomainById(created.id);
      expect(cleared?.policy).toBeUndefined();
      expect(cleared?.systemPrompt).toBe('Domain system prompt stays intact.');
    } finally {
      store.close();
    }
  });
});

describe('PromptService & OrcApp.prompts persistence, listing, and resolution', () => {
  it('persists global overrides in SQLite settings and domain overrides in DomainPolicy', () => {
    const dir = makeTempDir();
    const app = new OrcApp({ orcHome: dir });
    try {
      const domain = app.domains.create({
        slug: 'backend',
        name: 'Backend',
        systemPrompt: 'Backend base system prompt.',
      });

      // Set & get global overrides
      const savedGlobal = app.prompts.setGlobalOverride('scenario:review', {
        mode: 'append',
        content: 'Always check error handling.',
      });
      expect(savedGlobal.mode).toBe('append');
      expect(savedGlobal.content).toBe('Always check error handling.');
      expect(savedGlobal.updatedAt).toBeTruthy();

      expect(app.store.getSetting(PROMPT_OVERRIDES_SETTING_KEY)).toBeTruthy();
      expect(app.prompts.getGlobalOverrides().scenarios?.review?.content).toBe(
        'Always check error handling.',
      );

      // Set & get domain overrides (by slug or ID)
      app.prompts.setDomainOverride(domain.slug, 'scenario:review', {
        mode: 'append',
        content: 'Check DB transaction boundaries.',
      });
      app.prompts.setDomainOverride(domain.id, 'plan', {
        mode: 'prepend',
        content: 'Start with schema impact.',
      });

      const domainOverrides = app.prompts.getDomainOverrides('backend');
      expect(domainOverrides.scenarios?.review?.content).toBe(
        'Check DB transaction boundaries.',
      );
      expect(domainOverrides.plan?.mode).toBe('prepend');
      expect(domainOverrides.plan?.content).toBe('Start with schema impact.');

      // Resolve layered prompt with safetyTail
      const resolved = app.prompts.resolvePrompt({
        target: 'scenario:review',
        domainId: domain.id,
        basePrompt: 'BASE_REVIEW_PROMPT',
        safetyTail: 'SCHEMA_TAIL',
      });
      expect(resolved.applied).toBe(true);
      expect(resolved.globalSource).toBe('global_settings');
      expect(resolved.prompt).toBe(
        'BASE_REVIEW_PROMPT\n\nAlways check error handling.\n\nCheck DB transaction boundaries.\n\nSCHEMA_TAIL',
      );

      // Unset domain override removes only that key
      expect(app.prompts.unsetDomainOverride('backend', 'scenario:review')).toBe(true);
      expect(app.prompts.unsetDomainOverride('backend', 'scenario:review')).toBe(false);
      expect(app.prompts.getDomainOverrides('backend').scenarios).toBeUndefined();
      expect(app.prompts.getDomainOverrides('backend').plan?.content).toBe(
        'Start with schema impact.',
      );

      // Unsetting last domain override clears DomainPolicy completely
      expect(app.prompts.unsetDomainOverride('backend', 'plan')).toBe(true);
      expect(app.domains.get('backend')?.policy).toBeUndefined();

      // Unsetting last global override deletes SQLite setting key cleanly
      expect(app.prompts.unsetGlobalOverride('scenario:review')).toBe(true);
      expect(app.prompts.unsetGlobalOverride('scenario:review')).toBe(false);
      expect(app.store.getSetting(PROMPT_OVERRIDES_SETTING_KEY)).toBeUndefined();
    } finally {
      app.close();
    }
  });

  it('supports legacy roles.<id>.systemPromptOverride fallback with proper precedence and listing', () => {
    const dir = makeTempDir();
    const app = new OrcApp({ orcHome: dir });
    try {
      const domain = app.domains.create({
        slug: 'web',
        name: 'Web',
      });

      // Configure legacy systemPromptOverride on role:fixer via RoleService
      app.roles.setRoleBinding('fixer', null, {
        global: true,
        systemPromptOverride: 'Legacy fixer rule: always run vitest.',
      });

      // 1. Global list surfaces legacy role override
      const globalList = app.prompts.listOverrides();
      expect(globalList).toEqual([
        expect.objectContaining({
          scope: 'global',
          target: 'role:fixer',
          mode: 'append',
          content: 'Legacy fixer rule: always run vitest.',
          source: 'legacy_role_profile',
        }),
      ]);

      // 2. Resolution falls back to legacy override as append
      const resolvedLegacy = app.prompts.resolvePrompt({
        target: 'role:fixer',
        domainId: domain.id,
        basePrompt: 'BASE_FIXER',
        safetyTail: 'ARTIFACTS: ...',
      });
      expect(resolvedLegacy.applied).toBe(true);
      expect(resolvedLegacy.globalSource).toBe('legacy_role_profile');
      expect(resolvedLegacy.prompt).toBe(
        'BASE_FIXER\n\nLegacy fixer rule: always run vitest.\n\nARTIFACTS: ...',
      );

      // 3. Domain override layers on top of legacy role override
      app.prompts.setDomainOverride(domain.id, 'role:fixer', {
        mode: 'append',
        content: 'Web domain rule: check CSS tokens.',
      });

      const effectiveWithLegacy = app.prompts.listOverrides({
        domainId: domain.id,
        effective: true,
      });
      expect(effectiveWithLegacy).toEqual([
        expect.objectContaining({
          scope: 'effective',
          target: 'role:fixer',
          mode: 'append',
          source: 'legacy_role+domain',
          domainId: domain.id,
          domainSlug: 'web',
        }),
      ]);

      const resolvedLayered = app.prompts.resolvePrompt({
        target: 'role:fixer',
        domainId: domain.id,
        basePrompt: 'BASE_FIXER',
      });
      expect(resolvedLayered.prompt).toBe(
        'BASE_FIXER\n\nLegacy fixer rule: always run vitest.\n\nWeb domain rule: check CSS tokens.',
      );

      // 4. Explicit global prompts.roles.fixer takes precedence over legacy systemPromptOverride
      app.prompts.setGlobalOverride('role:fixer', {
        mode: 'replace',
        content: 'New global fixer prompt.',
      });

      const resolvedGlobalPrecedence = app.prompts.resolvePrompt({
        target: 'role:fixer',
        domainId: domain.id,
        basePrompt: 'BASE_FIXER',
        safetyTail: 'SAFETY_GUARDRAIL',
      });
      expect(resolvedGlobalPrecedence.globalSource).toBe('global_settings');
      expect(resolvedGlobalPrecedence.prompt).toBe(
        'New global fixer prompt.\n\nWeb domain rule: check CSS tokens.\n\nSAFETY_GUARDRAIL',
      );

      const effectiveWithGlobal = app.prompts.listOverrides({
        domainId: domain.id,
        effective: true,
      });
      expect(effectiveWithGlobal).toEqual([
        expect.objectContaining({
          scope: 'effective',
          target: 'role:fixer',
          mode: 'replace',
          source: 'global+domain',
        }),
      ]);

      // 5. Domain-only list returns only domain overrides
      const domainOnlyList = app.prompts.listOverrides({ domainId: domain.id });
      expect(domainOnlyList).toEqual([
        expect.objectContaining({
          scope: 'domain',
          target: 'role:fixer',
          mode: 'append',
          content: 'Web domain rule: check CSS tokens.',
          source: 'domain_policy',
          domainId: domain.id,
          domainSlug: 'web',
        }),
      ]);

      // 6. Explicit legacyRoleOverride parameter fallback works for roles without stored overrides
      const resolvedParamLegacy = app.prompts.resolvePrompt({
        target: 'role:oracle',
        basePrompt: 'BASE_ORACLE',
        legacyRoleOverride: 'Param legacy oracle hint.',
      });
      expect(resolvedParamLegacy.globalSource).toBe('legacy_role_profile');
      expect(resolvedParamLegacy.prompt).toBe('BASE_ORACLE\n\nParam legacy oracle hint.');

      // 7. F-4: Effective preview for mixed global(append) + domain(prepend) and global(prepend) + domain(append)
      app.prompts.setGlobalOverride('plan', {
        mode: 'append',
        content: 'GLOBAL_APPEND_PLAN',
      });
      app.prompts.setDomainOverride(domain.slug, 'plan', {
        mode: 'prepend',
        content: 'DOMAIN_PREPEND_PLAN',
      });
      const mixedPlan = app.prompts.getOverrideEntry('plan', {
        domainId: domain.id,
        effective: true,
      });
      expect(mixedPlan).toEqual(
        expect.objectContaining({
          scope: 'effective',
          target: 'plan',
          mode: 'layered',
          content: 'DOMAIN_PREPEND_PLAN\n\n<built-in prompt>\n\nGLOBAL_APPEND_PLAN',
          source: 'global+domain',
        }),
      );

      app.prompts.setGlobalOverride('council:seat', {
        mode: 'prepend',
        content: 'GLOBAL_PREPEND_SEAT',
      });
      app.prompts.setDomainOverride(domain.slug, 'council:seat', {
        mode: 'append',
        content: 'DOMAIN_APPEND_SEAT',
      });
      const mixedSeat = app.prompts.getOverrideEntry('council:seat', {
        domainId: domain.id,
        effective: true,
      });
      expect(mixedSeat).toEqual(
        expect.objectContaining({
          scope: 'effective',
          target: 'council:seat',
          mode: 'layered',
          content: 'GLOBAL_PREPEND_SEAT\n\n<built-in prompt>\n\nDOMAIN_APPEND_SEAT',
          source: 'global+domain',
        }),
      );
    } finally {
      app.close();
    }
  });
});

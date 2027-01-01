import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  ALL_PROMPT_TARGET_KEYS,
  buildPromptOverrideTargetPatch,
  composePromptWithOverrides,
  DEFAULT_PROMPT_OVERRIDE_MODE,
  getPromptOverrideFromMap,
  listPromptOverrideMapEntries,
  parsePromptTargetStrict,
  setPromptOverrideInMap,
  unsetPromptOverrideInMap,
  validatePromptOverride,
  validatePromptOverrideMap,
  type ParsedPromptTarget,
  type PromptOverride,
  type PromptOverrideMap,
  type PromptOverrideMode,
  type PromptTargetKey,
} from '../domain/prompt-overrides.js';
import {
  isSingleBindingRoleId,
  normalizeRoleProfilesConfig,
  SINGLE_BINDING_ROLE_IDS,
  type RoleId,
} from '../domain/roles.js';
import type { Domain } from '../domain/types.js';
import type { DomainService } from './domain-service.js';
import {
  resolveMutationScope,
  type MutationScope,
  type MutationScopeOptions,
} from './mutation-scope.js';

const ROLE_PROFILES_KEY = 'role_profiles';

export type PromptOverrideScope = 'global' | 'domain' | 'effective';

export type EffectivePromptOverrideMode = PromptOverrideMode | 'layered';

export type PromptOverrideSource =
  | 'global_settings'
  | 'legacy_role_profile'
  | 'domain_policy'
  | 'global+domain'
  | 'legacy_role+domain';

export interface PromptOverrideListEntry {
  readonly scope: PromptOverrideScope;
  readonly target: PromptTargetKey;
  readonly mode: EffectivePromptOverrideMode;
  readonly content: string;
  readonly updatedAt?: string;
  readonly source: PromptOverrideSource;
  readonly domainId?: string;
  readonly domainSlug?: string;
  readonly globalOverride?: PromptOverride;
  readonly domainOverride?: PromptOverride;
}

export interface ListPromptOverridesOptions {
  readonly domainId?: string;
  readonly domain?: Domain;
  readonly effective?: boolean;
}

export interface ResolvePromptInput {
  readonly target: PromptTargetKey | ParsedPromptTarget | string;
  readonly domainId?: string;
  readonly domain?: Domain;
  readonly basePrompt: string;
  readonly safetyTail?: string;
  readonly heading?: string;
  readonly globalHeading?: string;
  readonly domainHeading?: string;
  readonly legacyRoleOverride?: string;
}

export interface ResolvedPromptResult {
  readonly target: PromptTargetKey;
  readonly prompt: string;
  readonly applied: boolean;
  readonly globalOverride?: PromptOverride;
  readonly globalSource?: 'global_settings' | 'legacy_role_profile';
  readonly domainOverride?: PromptOverride;
  readonly domainId?: string;
  readonly domainSlug?: string;
}

const TARGET_ORDER = new Map<PromptTargetKey, number>(
  ALL_PROMPT_TARGET_KEYS.map((key, idx) => [key, idx]),
);

function sortEntries(entries: PromptOverrideListEntry[]): PromptOverrideListEntry[] {
  return entries.sort((a, b) => {
    const aIdx = TARGET_ORDER.get(a.target) ?? Number.MAX_SAFE_INTEGER;
    const bIdx = TARGET_ORDER.get(b.target) ?? Number.MAX_SAFE_INTEGER;
    if (aIdx !== bIdx) return aIdx - bIdx;
    return a.target.localeCompare(b.target);
  });
}

/**
 * Manages global and per-domain custom prompt overrides and resolves effective prompts.
 *
 * Precedence for a target:
 *   built-in `basePrompt`
 *   -> global override (`settings.prompt_overrides`; for `role:<id>`, falls back to legacy
 *      `settings.role_profiles.roles[id].systemPromptOverride` as `{ mode: 'append' }` when
 *      no explicit global `prompts.roles[id]` override is set)
 *   -> domain override (`domains.policy_json.prompts`)
 *   -> `safetyTail` (ALWAYS preserved at the end, even when `mode === 'replace'`)
 */
export class PromptService {
  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
  ) {}

  setOverride(
    target: PromptTargetKey | ParsedPromptTarget | string,
    override: PromptOverride | string,
    scopeOpts?: MutationScopeOptions,
  ): { readonly scope: MutationScope; readonly override: PromptOverride } {
    const scope = resolveMutationScope(this.domains, scopeOpts);
    if (scope.kind === 'global') {
      return {
        scope,
        override: this.setGlobalOverride(target, override),
      };
    }
    return {
      scope,
      override: this.setDomainOverride(scope.domain, target, override),
    };
  }

  unsetOverride(
    target: PromptTargetKey | ParsedPromptTarget | string,
    scopeOpts?: MutationScopeOptions,
  ): { readonly scope: MutationScope; readonly removed: boolean } {
    const scope = resolveMutationScope(this.domains, scopeOpts);
    if (scope.kind === 'global') {
      return {
        scope,
        removed: this.unsetGlobalOverride(target),
      };
    }
    return {
      scope,
      removed: this.unsetDomainOverride(scope.domain, target),
    };
  }

  getGlobalOverrides(): PromptOverrideMap {
    return this.store.getPromptOverrides();
  }

  setGlobalOverrides(map: PromptOverrideMap | null): PromptOverrideMap {
    return this.store.setPromptOverrides(map);
  }

  setGlobalOverride(
    target: PromptTargetKey | ParsedPromptTarget | string,
    override: PromptOverride | string,
  ): PromptOverride {
    const parsed = typeof target === 'string' ? parsePromptTargetStrict(target) : target;
    const prepared = this.prepareOverrideWrite(override, `prompts.${parsed.key}`);
    const current = this.store.getPromptOverrides();
    const next = setPromptOverrideInMap(current, parsed, prepared);
    this.store.setPromptOverrides(next ?? null);
    return prepared;
  }

  unsetGlobalOverride(target: PromptTargetKey | ParsedPromptTarget | string): boolean {
    const parsed = typeof target === 'string' ? parsePromptTargetStrict(target) : target;
    const current = this.store.getPromptOverrides();
    if (!getPromptOverrideFromMap(current, parsed)) {
      return false;
    }
    const next = unsetPromptOverrideInMap(current, parsed);
    this.store.setPromptOverrides(next ?? null);
    return true;
  }

  getDomainOverrides(domainRef?: string | Domain): PromptOverrideMap {
    const domain = this.resolveDomainStrict(domainRef);
    return domain.policy?.prompts ?? {};
  }

  setDomainOverrides(domainRef: string | Domain, map: PromptOverrideMap | null): PromptOverrideMap {
    const domain = this.resolveDomainStrict(domainRef);
    const validated = map === null ? null : (validatePromptOverrideMap(map, 'prompts') ?? null);
    const updated = this.domains.updatePolicy(domain.slug, { prompts: validated });
    return updated.policy?.prompts ?? {};
  }

  setDomainOverride(
    domainRef: string | Domain,
    target: PromptTargetKey | ParsedPromptTarget | string,
    override: PromptOverride | string,
  ): PromptOverride {
    const domain = this.resolveDomainStrict(domainRef);
    const parsed = typeof target === 'string' ? parsePromptTargetStrict(target) : target;
    const prepared = this.prepareOverrideWrite(override, `prompts.${parsed.key}`);
    this.domains.updatePolicy(domain.slug, {
      prompts: buildPromptOverrideTargetPatch(parsed, prepared),
    });
    return prepared;
  }

  unsetDomainOverride(
    domainRef: string | Domain,
    target: PromptTargetKey | ParsedPromptTarget | string,
  ): boolean {
    const domain = this.resolveDomainStrict(domainRef);
    const parsed = typeof target === 'string' ? parsePromptTargetStrict(target) : target;
    if (!getPromptOverrideFromMap(domain.policy?.prompts, parsed)) {
      return false;
    }
    this.domains.updatePolicy(domain.slug, {
      prompts: buildPromptOverrideTargetPatch(parsed, null),
    });
    return true;
  }

  getOverrideEntry(
    target: PromptTargetKey | ParsedPromptTarget | string,
    options: ListPromptOverridesOptions = {},
  ): PromptOverrideListEntry | undefined {
    const parsed = typeof target === 'string' ? parsePromptTargetStrict(target) : target;
    return this.listOverrides(options).find((entry) => entry.target === parsed.key);
  }

  resolveDomainRef(domainRef: string): Domain {
    return this.resolveDomainStrict(domainRef);
  }

  listOverrides(options: ListPromptOverridesOptions = {}): readonly PromptOverrideListEntry[] {
    const effective = options.effective === true;
    const domain =
      options.domain ??
      (options.domainId !== undefined ? this.resolveDomainStrict(options.domainId) : undefined);

    if (!effective) {
      if (domain) {
        return sortEntries(
          listPromptOverrideMapEntries(domain.policy?.prompts).map((entry) => ({
            scope: 'domain',
            target: entry.target,
            mode: entry.override.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE,
            content: entry.override.content,
            ...(entry.override.updatedAt ? { updatedAt: entry.override.updatedAt } : {}),
            source: 'domain_policy',
            domainId: domain.id,
            domainSlug: domain.slug,
            domainOverride: entry.override,
          })),
        );
      }

      const globalMap = this.store.getPromptOverrides();
      const entries: PromptOverrideListEntry[] = listPromptOverrideMapEntries(globalMap).map(
        (entry) => ({
          scope: 'global',
          target: entry.target,
          mode: entry.override.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE,
          content: entry.override.content,
          ...(entry.override.updatedAt ? { updatedAt: entry.override.updatedAt } : {}),
          source: 'global_settings',
          globalOverride: entry.override,
        }),
      );

      for (const [roleId, legacyContent] of this.readLegacyRolePromptOverrides()) {
        if (globalMap.roles?.[roleId]) continue;
        const legacyOverride: PromptOverride = {
          mode: DEFAULT_PROMPT_OVERRIDE_MODE,
          content: legacyContent,
        };
        entries.push({
          scope: 'global',
          target: `role:${roleId}`,
          mode: DEFAULT_PROMPT_OVERRIDE_MODE,
          content: legacyContent,
          source: 'legacy_role_profile',
          globalOverride: legacyOverride,
        });
      }

      return sortEntries(entries);
    }

    // Effective view: merge global (+ legacy role fallback) and optional domain layer.
    const globalMap = this.store.getPromptOverrides();
    const legacyRoleMap = this.readLegacyRolePromptOverrides();
    const domainMap = domain?.policy?.prompts;

    const targetSet = new Set<PromptTargetKey>();
    for (const entry of listPromptOverrideMapEntries(globalMap)) {
      targetSet.add(entry.target);
    }
    for (const roleId of legacyRoleMap.keys()) {
      targetSet.add(`role:${roleId}`);
    }
    for (const entry of listPromptOverrideMapEntries(domainMap)) {
      targetSet.add(entry.target);
    }

    const entries: PromptOverrideListEntry[] = [];
    for (const target of targetSet) {
      const parsed = parsePromptTargetStrict(target);
      const explicitGlobal = getPromptOverrideFromMap(globalMap, parsed);
      const legacyText =
        !explicitGlobal && parsed.kind === 'role' ? legacyRoleMap.get(parsed.roleId) : undefined;
      const globalOverride: PromptOverride | undefined =
        explicitGlobal ??
        (legacyText ? { mode: DEFAULT_PROMPT_OVERRIDE_MODE, content: legacyText } : undefined);
      const isLegacyGlobal = !explicitGlobal && Boolean(legacyText);
      const domainOverride = getPromptOverrideFromMap(domainMap, parsed);

      if (!globalOverride && !domainOverride) continue;

      if (globalOverride && domainOverride) {
        const domainMode = domainOverride.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE;
        const globalMode = globalOverride.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE;
        const isMixedLayered =
          domainMode !== 'replace' && globalMode !== 'replace' && domainMode !== globalMode;
        const effectiveMode: EffectivePromptOverrideMode =
          domainMode === 'replace' || globalMode === 'replace'
            ? 'replace'
            : isMixedLayered
              ? 'layered'
              : domainMode;
        const effectiveContent = composePromptWithOverrides({
          basePrompt: isMixedLayered ? '<built-in prompt>' : '',
          globalOverride,
          domainOverride,
        });
        const updatedAt = domainOverride.updatedAt ?? globalOverride.updatedAt;
        entries.push({
          scope: 'effective',
          target,
          mode: effectiveMode,
          content: effectiveContent,
          ...(updatedAt ? { updatedAt } : {}),
          source: isLegacyGlobal ? 'legacy_role+domain' : 'global+domain',
          ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
          globalOverride,
          domainOverride,
        });
      } else if (domainOverride) {
        entries.push({
          scope: 'effective',
          target,
          mode: domainOverride.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE,
          content: domainOverride.content,
          ...(domainOverride.updatedAt ? { updatedAt: domainOverride.updatedAt } : {}),
          source: 'domain_policy',
          ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
          domainOverride,
        });
      } else if (globalOverride) {
        entries.push({
          scope: 'effective',
          target,
          mode: globalOverride.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE,
          content: globalOverride.content,
          ...(globalOverride.updatedAt ? { updatedAt: globalOverride.updatedAt } : {}),
          source: isLegacyGlobal ? 'legacy_role_profile' : 'global_settings',
          ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
          globalOverride,
        });
      }
    }

    return sortEntries(entries);
  }

  resolvePrompt(input: ResolvePromptInput): ResolvedPromptResult {
    const parsed =
      typeof input.target === 'string' ? parsePromptTargetStrict(input.target) : input.target;
    const globalMap = this.store.getPromptOverrides();

    let globalOverride = getPromptOverrideFromMap(globalMap, parsed);
    let globalSource: 'global_settings' | 'legacy_role_profile' | undefined = globalOverride
      ? 'global_settings'
      : undefined;

    if (!globalOverride && parsed.kind === 'role') {
      const legacyText =
        input.legacyRoleOverride?.trim() || this.getLegacyRolePromptOverride(parsed.roleId);
      if (legacyText) {
        globalOverride = {
          mode: DEFAULT_PROMPT_OVERRIDE_MODE,
          content: legacyText,
        };
        globalSource = 'legacy_role_profile';
      }
    }

    const domain =
      (input.domain ? (this.domains.getById(input.domain.id) ?? input.domain) : undefined) ??
      (input.domainId ? this.resolveDomainLenient(input.domainId) : undefined);
    const domainOverride = domain
      ? getPromptOverrideFromMap(domain.policy?.prompts, parsed)
      : undefined;

    const prompt = composePromptWithOverrides({
      basePrompt: input.basePrompt,
      ...(input.safetyTail !== undefined ? { safetyTail: input.safetyTail } : {}),
      ...(globalOverride ? { globalOverride } : {}),
      ...(domainOverride ? { domainOverride } : {}),
      ...(input.heading !== undefined ? { heading: input.heading } : {}),
      ...(input.globalHeading !== undefined ? { globalHeading: input.globalHeading } : {}),
      ...(input.domainHeading !== undefined ? { domainHeading: input.domainHeading } : {}),
    });

    return {
      target: parsed.key,
      prompt,
      applied: Boolean(globalOverride || domainOverride),
      ...(globalOverride ? { globalOverride } : {}),
      ...(globalSource ? { globalSource } : {}),
      ...(domainOverride ? { domainOverride } : {}),
      ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
    };
  }

  private prepareOverrideWrite(
    override: PromptOverride | string,
    fieldPath: string,
  ): PromptOverride {
    const raw: PromptOverride =
      typeof override === 'string'
        ? { mode: DEFAULT_PROMPT_OVERRIDE_MODE, content: override }
        : override;
    const validated = validatePromptOverride(raw, fieldPath);
    if (!validated) {
      throw new Error(
        `Prompt override content for '${fieldPath}' cannot be empty. Use unset to remove an override.`,
      );
    }
    return {
      ...validated,
      updatedAt: validated.updatedAt ?? new Date().toISOString(),
    };
  }

  private resolveDomainLenient(domainRef: string): Domain | undefined {
    const trimmed = domainRef.trim();
    if (!trimmed) return undefined;
    const byIdOrSlug = this.domains.getById(trimmed) ?? this.domains.get(trimmed);
    if (byIdOrSlug) return byIdOrSlug;
    const lower = trimmed.toLowerCase();
    return this.domains.list().find((d) => d.name.trim().toLowerCase() === lower);
  }

  private resolveDomainStrict(domainRef?: string | Domain): Domain {
    if (typeof domainRef === 'object' && domainRef !== null) {
      return this.domains.getById(domainRef.id) ?? domainRef;
    }
    if (!domainRef || !domainRef.trim()) {
      return this.domains.getActive();
    }
    const found = this.resolveDomainLenient(domainRef);
    if (!found) {
      throw new Error(
        `Domain '${domainRef}' not found. Run 'orc domain list' to inspect available domains.`,
      );
    }
    return found;
  }

  private readLegacyRolePromptOverrides(): Map<RoleId, string> {
    const config = normalizeRoleProfilesConfig(this.store.getSetting<unknown>(ROLE_PROFILES_KEY));
    const map = new Map<RoleId, string>();
    for (const roleId of SINGLE_BINDING_ROLE_IDS) {
      const legacy = config.roles[roleId]?.systemPromptOverride?.trim();
      if (legacy) {
        map.set(roleId, legacy);
      }
    }
    return map;
  }

  private getLegacyRolePromptOverride(roleId: RoleId): string | undefined {
    if (!isSingleBindingRoleId(roleId)) return undefined;
    const config = normalizeRoleProfilesConfig(this.store.getSetting<unknown>(ROLE_PROFILES_KEY));
    return config.roles[roleId]?.systemPromptOverride?.trim() || undefined;
  }
}

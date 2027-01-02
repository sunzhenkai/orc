import type { HarnixSettings } from 'harnix';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  BUILT_IN_ROLE_SPECS,
  buildCouncilMasterSystemPrompt,
  COUNCIL_MASTER_SYSTEM_PROMPT,
  DEFAULT_COUNCIL_PRESET,
  DEFAULT_ROLE_PROFILES_CONFIG,
  getRoleBindingIdentity,
  getRoleProfileCandidates,
  isReadOnlyRole,
  isSingleBindingRoleId,
  normalizeRoleId,
  normalizeRoleProfilesConfig,
  READONLY_SHELL_GUIDELINE,
  resolveEffectiveRolePermission,
  ROLE_IDS,
  sanitizeRoleBinding,
  type CouncilConfig,
  type CouncilSeat,
  type RoleBindingProfile,
  type RoleId,
  type RolePermissionPolicy,
  type RoleProfilesConfig,
  type RoleSpec,
  type SingleBindingRoleId,
} from '../domain/roles.js';
import {
  isAgentPresetAllowedInDomain,
  parsePresetReference,
  toAgentPresetBinding,
  type AgentPreset,
} from '../domain/agent-presets.js';
import {
  BUILT_IN_SCENARIO_SPECS,
  LLM_SCENARIO_IDS,
  parseLlmScenarioIdStrict,
  validateScenarioRoleOverride,
  validateScenarioTargetOverride,
  type LlmScenarioId,
  type ScenarioSpec,
  type ScenarioTargetKind,
  type ScenarioTargetOverride,
} from '../domain/scenarios.js';
import {
  formatBinding,
  isReasoningEffort,
  parseBindingSpec,
  type AgentBinding,
  type Domain,
  type DomainPolicyPatch,
  type DomainRoleOverridePatch,
  type PermissionMode,
  type ProviderConfig,
  type ReasoningEffort,
} from '../domain/types.js';
import type { AgentService, ResolvedExecutionConfig } from './agent-service.js';
import { DomainService } from './domain-service.js';
import {
  formatMutationScope,
  resolveMutationScope,
  type MutationScope,
  type MutationScopeOptions,
} from './mutation-scope.js';
import type { PromptService } from './prompt-service.js';

const ROLE_PROFILES_KEY = 'role_profiles';
const UI_PREFERENCES_KEY = 'ui_preferences';
const DECISION_CONFIG_KEY = 'decision_config';

export interface ScenarioStatusView {
  readonly id: LlmScenarioId;
  readonly spec: ScenarioSpec;
  readonly defaultRole: RoleId;
  readonly effectiveRole: RoleId;
  readonly targetKind: ScenarioTargetKind;
  readonly targetOverride?: ScenarioTargetOverride;
  readonly overrideRole?: SingleBindingRoleId;
  readonly presetId?: string;
  readonly presetLabel?: string;
  readonly presetMissing?: boolean;
  readonly directBinding?: AgentBinding;
  readonly bindingLabel: string;
  readonly overridden: boolean;
  readonly readonlyRequired: boolean;
  readonly allowOverride: boolean;
  readonly warning?: string;
  readonly scope?: string;
}

export interface ResolveScenarioExecutionOptions {
  readonly domain: Domain;
  readonly callerPermissionMode?: PermissionMode;
  readonly callerReasoningEffort?: ReasoningEffort;
  readonly overrideBinding?: AgentBinding;
  readonly preferredBinding?: AgentBinding;
  readonly sessionBinding?: AgentBinding;
  readonly onWarning?: (message: string) => void;
}

export interface ResolvedScenarioExecution extends ResolvedRoleExecution {
  readonly scenarioId: LlmScenarioId;
  readonly defaultRole: RoleId;
  readonly targetKind: ScenarioTargetKind;
  readonly targetOverride?: ScenarioTargetOverride;
  readonly presetId?: string;
  readonly presetMissing?: boolean;
  readonly overridden: boolean;
  readonly candidateBindings: readonly AgentBinding[];
  readonly warning?: string;
}

export interface RoleStatusView {
  readonly id: RoleId;
  readonly spec: RoleSpec;
  readonly permissionPolicy: RolePermissionPolicy;
  readonly configuredBinding?: AgentBinding;
  readonly configuredFallbacks: readonly AgentBinding[];
  readonly candidateBindings: readonly AgentBinding[];
  readonly systemPromptOverride?: string;
  readonly effectiveLabel: string;
  readonly inherited: boolean;
  readonly scope?: string;
  readonly council?: {
    readonly activePreset: string;
    readonly presetNames: readonly string[];
    readonly masterBinding?: AgentBinding;
    readonly effectiveMasterLabel: string;
    readonly masterInherited: boolean;
    readonly seats: readonly CouncilSeat[];
    readonly enabledSeatCount: number;
  };
}

export interface ResolvedRoleExecution extends ResolvedExecutionConfig {
  readonly roleId: RoleId;
  readonly spec: RoleSpec;
  readonly effectivePermissionMode: PermissionMode;
  readonly effectiveReasoningEffort: ReasoningEffort;
  readonly roleSystemPrompt: string;
  readonly inherited: boolean;
}

export interface FailedCouncilSeatResolution {
  readonly seat: CouncilSeat;
  readonly bindingLabel: string;
  readonly error: string;
}

export interface ResolvedCouncilPlan {
  readonly preset: string;
  readonly seats: readonly {
    readonly seat: CouncilSeat;
    readonly resolved: ResolvedExecutionConfig;
    readonly bindingLabel: string;
    readonly effectiveReasoningEffort: ReasoningEffort;
  }[];
  readonly failedSeats?: readonly FailedCouncilSeatResolution[];
  readonly master: {
    readonly resolved: ResolvedExecutionConfig;
    readonly bindingLabel: string;
    readonly effectiveReasoningEffort: ReasoningEffort;
    readonly inheritedFrom?: 'council' | 'oracle' | 'orchestrator' | 'domain';
  };
  readonly masterSystemPrompt: string;
}

function formatBindingWithoutPerm(binding: AgentBinding): string {
  const { permissionMode: _ignored, ...rest } = binding;
  return formatBinding(rest);
}

function stripBindingPerm(binding: AgentBinding): AgentBinding {
  const { permissionMode: _ignored, ...rest } = binding;
  return rest;
}

export interface RoleMutationScopeOptions {
  readonly domain?: Domain | string;
  readonly global?: boolean;
}

function isDomainObject(value: unknown): value is Domain {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { slug?: unknown }).slug === 'string'
  );
}

export class RoleService {
  private readonly prompts: PromptService | undefined;
  private readonly domains: DomainService;

  constructor(
    private readonly store: SqliteStore,
    private readonly agents: AgentService,
    options?: { readonly prompts?: PromptService; readonly domains?: DomainService },
  ) {
    this.prompts = options?.prompts;
    this.domains = options?.domains ?? new DomainService(store);
  }

  resolveScope(options?: MutationScopeOptions): MutationScope {
    return resolveMutationScope(this.domains, options);
  }

  private normalizeScopeArg(
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): MutationScopeOptions | undefined {
    if (!domainOrOptions) return undefined;
    if (isDomainObject(domainOrOptions)) {
      return { domain: domainOrOptions };
    }
    return domainOrOptions;
  }

  private resolveFreshDomain(domain?: Domain | string): Domain | undefined {
    if (!domain) return undefined;
    if (typeof domain === 'string') {
      return this.domains.resolve(domain);
    }
    return this.domains.getById(domain.id) ?? domain;
  }

  getConfig(): RoleProfilesConfig {
    const raw = this.store.getSetting<unknown>(ROLE_PROFILES_KEY);
    const normalized = raw ? normalizeRoleProfilesConfig(raw) : DEFAULT_ROLE_PROFILES_CONFIG;
    return this.applyLegacyRoleMigrations(normalized);
  }

  private applyLegacyRoleMigrations(config: RoleProfilesConfig): RoleProfilesConfig {
    let nextRoles: Partial<Record<SingleBindingRoleId, RoleBindingProfile>> | undefined;

    if (!config.roles.main?.binding) {
      const uiPrefs = this.store.getSetting<unknown>(UI_PREFERENCES_KEY);
      if (uiPrefs && typeof uiPrefs === 'object' && !Array.isArray(uiPrefs)) {
        const rec = uiPrefs as Record<string, unknown>;
        const rawMainBinding = sanitizeRoleBinding(rec['mainBinding']);
        if (rawMainBinding) {
          const rawEffort = rec['mainReasoningEffort'];
          const migratedEffort =
            rawMainBinding.reasoningEffort ??
            (typeof rawEffort === 'string' &&
            rawEffort !== 'inherit' &&
            isReasoningEffort(rawEffort)
              ? rawEffort
              : undefined);
          const migratedBinding: AgentBinding = {
            ...rawMainBinding,
            ...(migratedEffort ? { reasoningEffort: migratedEffort } : {}),
          };
          nextRoles = {
            ...(nextRoles ?? config.roles),
            main: {
              ...config.roles.main,
              binding: migratedBinding,
            },
          };
        }
      }
    }

    if (!config.roles.decider?.binding) {
      const decisionCfg = this.store.getSetting<unknown>(DECISION_CONFIG_KEY);
      if (decisionCfg && typeof decisionCfg === 'object' && !Array.isArray(decisionCfg)) {
        const rec = decisionCfg as Record<string, unknown>;
        const rawDeciderBinding = sanitizeRoleBinding(rec['binding']);
        if (rawDeciderBinding) {
          const rawEffort = rec['reasoningEffort'];
          const migratedEffort =
            rawDeciderBinding.reasoningEffort ??
            (typeof rawEffort === 'string' && isReasoningEffort(rawEffort)
              ? rawEffort
              : undefined);
          const migratedBinding: AgentBinding = {
            ...rawDeciderBinding,
            ...(migratedEffort ? { reasoningEffort: migratedEffort } : {}),
          };
          nextRoles = {
            ...(nextRoles ?? config.roles),
            decider: {
              ...config.roles.decider,
              binding: migratedBinding,
            },
          };
        }
      }
    }

    if (!nextRoles) return config;
    return {
      ...config,
      roles: nextRoles,
    };
  }

  private saveConfig(config: RoleProfilesConfig): RoleProfilesConfig {
    const normalized = normalizeRoleProfilesConfig(config);
    this.store.setSetting(ROLE_PROFILES_KEY, normalized);
    return normalized;
  }

  getSpec(roleId: RoleId): RoleSpec {
    return BUILT_IN_ROLE_SPECS[roleId];
  }

  requireRoleId(raw: string): RoleId {
    const normalized = normalizeRoleId(raw);
    if (!normalized) {
      throw new Error(
        `Unknown role '${raw}'. Valid roles: ${ROLE_IDS.join(', ')}.`,
      );
    }
    return normalized;
  }

  private resolveEffectiveRoleProfile(
    roleId: SingleBindingRoleId,
    domain?: Domain,
    config?: RoleProfilesConfig,
  ): RoleBindingProfile | undefined {
    const freshDomain = this.resolveFreshDomain(domain);
    const baseProfile = (config ?? this.getConfig()).roles[roleId];
    const domainOverride = freshDomain?.policy?.roles?.[roleId];

    let domainSessionMainBinding: AgentBinding | undefined;
    if (roleId === 'main' && !domainOverride?.binding && freshDomain?.policy?.session?.mainBinding) {
      const rawMainBinding = freshDomain.policy.session.mainBinding;
      const rawMainEffort = freshDomain.policy.session.mainReasoningEffort;
      const sessionEffort =
        rawMainBinding.reasoningEffort ??
        (rawMainEffort && rawMainEffort !== 'inherit' && isReasoningEffort(rawMainEffort)
          ? rawMainEffort
          : undefined);
      domainSessionMainBinding = {
        ...rawMainBinding,
        ...(sessionEffort ? { reasoningEffort: sessionEffort } : {}),
      };
    }

    let domainDecisionBinding: AgentBinding | undefined;
    if (roleId === 'decider' && !domainOverride?.binding && freshDomain?.policy?.decision?.binding) {
      const rawDeciderBinding = freshDomain.policy.decision.binding;
      const rawDeciderEffort = freshDomain.policy.decision.reasoningEffort;
      const deciderEffort =
        rawDeciderBinding.reasoningEffort ??
        (rawDeciderEffort && isReasoningEffort(rawDeciderEffort) ? rawDeciderEffort : undefined);
      domainDecisionBinding = {
        ...rawDeciderBinding,
        ...(deciderEffort ? { reasoningEffort: deciderEffort } : {}),
      };
    }

    const domainSuppressesGlobalDecider =
      roleId === 'decider' &&
      !domainOverride?.binding &&
      !freshDomain?.policy?.decision?.binding &&
      (freshDomain?.policy?.decision?.mode === 'auto' ||
        freshDomain?.policy?.decision?.mode === 'inherit');

    if (
      !domainOverride &&
      !domainSessionMainBinding &&
      !domainDecisionBinding &&
      !domainSuppressesGlobalDecider
    ) {
      return baseProfile;
    }

    const domainPrimaryBinding =
      domainOverride?.binding ?? domainSessionMainBinding ?? domainDecisionBinding;
    const binding =
      domainPrimaryBinding ??
      (domainSuppressesGlobalDecider ? undefined : baseProfile?.binding);
    const rawFallbacks =
      domainOverride?.fallbacks !== undefined
        ? domainOverride.fallbacks
        : domainSuppressesGlobalDecider
          ? undefined
          : baseProfile?.fallbacks;
    const fallbacks =
      rawFallbacks && rawFallbacks.length > 0 && binding
        ? this.deduplicateFallbacks(binding, rawFallbacks, freshDomain)
        : rawFallbacks;
    const systemPromptOverride =
      domainOverride?.systemPromptOverride ?? baseProfile?.systemPromptOverride;

    if (!binding && (!fallbacks || fallbacks.length === 0) && !systemPromptOverride) {
      return undefined;
    }
    return {
      ...(binding ? { binding } : {}),
      ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}),
      ...(systemPromptOverride ? { systemPromptOverride } : {}),
    };
  }

  getRoleBinding(roleId: SingleBindingRoleId, domain?: Domain): AgentBinding | undefined {
    return this.resolveEffectiveRoleProfile(roleId, domain)?.binding;
  }

  getRoleProfile(roleId: SingleBindingRoleId, domain?: Domain): RoleBindingProfile | undefined {
    return this.resolveEffectiveRoleProfile(roleId, domain);
  }

  getCanonicalRoleBindingIdentity(binding: AgentBinding, domain?: Domain): string {
    if (binding.model?.trim()) {
      return getRoleBindingIdentity(binding);
    }
    const targetDomain =
      domain ?? this.store.getActiveDomain() ?? this.store.listDomains()[0];
    if (targetDomain) {
      try {
        const resolved = this.agents.resolveBinding({
          domain: targetDomain,
          overrideBinding: binding,
        });
        return getRoleBindingIdentity(resolved.binding);
      } catch {
        // Fall through to metadata lookup when provider/ACP agent is disabled or unresolvable.
      }
    }
    if (
      (binding.harnessKind === 'native' || binding.harnessKind === 'pi') &&
      binding.providerId?.trim()
    ) {
      const provider = this.store.getProvider(binding.providerId.trim());
      if (provider) {
        try {
          const settings = this.agents.getHarnixSettings();
          const kindSettings =
            binding.harnessKind === 'native' ? settings.native : settings.pi;
          const resolvedModel =
            (provider.id === kindSettings.providerInstanceId
              ? kindSettings.model
              : undefined) ?? provider.defaultModel;
          if (resolvedModel?.trim()) {
            return `${binding.harnessKind}:${provider.id}:${resolvedModel.trim()}`;
          }
        } catch {
          if (provider.defaultModel?.trim()) {
            return `${binding.harnessKind}:${provider.id}:${provider.defaultModel.trim()}`;
          }
        }
      }
    }
    return getRoleBindingIdentity(binding);
  }

  private deduplicateCandidateList(
    candidates: readonly AgentBinding[],
    domain?: Domain,
  ): readonly AgentBinding[] {
    const deduped: AgentBinding[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const key = this.getCanonicalRoleBindingIdentity(candidate, domain);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(candidate);
    }
    return deduped;
  }

  getRoleCandidateBindings(roleId: RoleId, domain?: Domain): readonly AgentBinding[] {
    const config = this.getConfig();
    if (roleId === 'council') {
      const masterChoice = this.resolveMasterBindingWithSource(config, undefined, domain);
      if (masterChoice.binding) {
        return [masterChoice.binding];
      }
      if (!domain) return [];
      try {
        const resolved = this.agents.resolveBinding({ domain });
        const { permissionMode: _ignored, ...rest } = resolved.binding;
        return [rest];
      } catch {
        return [];
      }
    }

    const profile = this.resolveEffectiveRoleProfile(roleId, domain, config);
    if (profile?.binding) {
      return this.deduplicateCandidateList(getRoleProfileCandidates(profile), domain);
    }

    const configuredFallbacks = profile?.fallbacks ?? [];
    if (!domain) {
      return this.deduplicateCandidateList(getRoleProfileCandidates(profile), domain);
    }

    let inheritedBinding: AgentBinding | undefined;
    try {
      const resolved = this.agents.resolveBinding({ domain });
      const { permissionMode: _ignored, ...rest } = resolved.binding;
      inheritedBinding = rest;
    } catch {
      inheritedBinding = undefined;
    }
    if (!inheritedBinding) {
      return this.deduplicateCandidateList(configuredFallbacks, domain);
    }
    return this.deduplicateCandidateList(
      getRoleProfileCandidates({
        binding: inheritedBinding,
        ...(configuredFallbacks.length > 0 ? { fallbacks: configuredFallbacks } : {}),
      }),
      domain,
    );
  }

  getCouncilConfig(domain?: Domain): CouncilConfig {
    const globalCouncil = this.getConfig().council;
    const freshDomain = this.resolveFreshDomain(domain);
    const domainCouncil = freshDomain?.policy?.council;
    if (!domainCouncil) return globalCouncil;
    const mergedPresets: Record<string, readonly CouncilSeat[]> = {
      ...globalCouncil.presets,
      ...(domainCouncil.presets ?? {}),
    };
    const activePreset = domainCouncil.activePreset ?? globalCouncil.activePreset;
    if (!mergedPresets[activePreset]) {
      mergedPresets[activePreset] = [];
    }
    const master = domainCouncil.master ?? globalCouncil.master;
    return {
      ...(master ? { master } : {}),
      activePreset,
      presets: mergedPresets,
    };
  }

  private formatResolvedFallback(domain?: Domain): string {
    if (!domain) return '(inherited)';
    try {
      const r = this.agents.resolveBinding({ domain });
      return `${formatBindingWithoutPerm(r.binding)} (inherited)`;
    } catch {
      return '(unconfigured)';
    }
  }

  private resolveMasterBindingWithSource(
    config: RoleProfilesConfig,
    override?: AgentBinding,
    domain?: Domain,
  ): {
    readonly binding?: AgentBinding;
    readonly source: 'override' | 'council' | 'oracle' | 'orchestrator' | 'domain';
  } {
    if (override) return { binding: override, source: 'override' };
    const effectiveCouncil = domain ? this.getCouncilConfig(domain) : config.council;
    if (effectiveCouncil.master) return { binding: effectiveCouncil.master, source: 'council' };
    const oracleBinding = this.resolveEffectiveRoleProfile('oracle', domain, config)?.binding;
    if (oracleBinding) {
      return { binding: oracleBinding, source: 'oracle' };
    }
    const orchestratorBinding = this.resolveEffectiveRoleProfile(
      'orchestrator',
      domain,
      config,
    )?.binding;
    if (orchestratorBinding) {
      return { binding: orchestratorBinding, source: 'orchestrator' };
    }
    return { source: 'domain' };
  }

  getRoleView(roleId: RoleId, domain?: Domain): RoleStatusView {
    const freshDomain = this.resolveFreshDomain(domain);
    const config = this.getConfig();
    const spec = BUILT_IN_ROLE_SPECS[roleId];

    if (roleId === 'council') {
      const council = this.getCouncilConfig(freshDomain);
      const activePreset = council.activePreset;
      const seats = council.presets[activePreset] ?? [];
      const enabledSeatCount = seats.filter((s) => s.enabled !== false).length;
      const masterChoice = this.resolveMasterBindingWithSource(config, undefined, freshDomain);
      let effectiveMasterLabel: string;
      if (masterChoice.binding) {
        effectiveMasterLabel =
          masterChoice.source === 'council'
            ? formatBinding(masterChoice.binding)
            : `${formatBinding(masterChoice.binding)} (from ${masterChoice.source})`;
      } else {
        effectiveMasterLabel = this.formatResolvedFallback(freshDomain);
      }

      const effectiveLabel =
        enabledSeatCount > 0
          ? `${enabledSeatCount} seat${enabledSeatCount > 1 ? 's' : ''} · master ${effectiveMasterLabel}`
          : `0 seats configured · master ${effectiveMasterLabel}`;

      return {
        id: 'council',
        spec,
        permissionPolicy: spec.permissionPolicy,
        configuredFallbacks: [],
        candidateBindings: this.getRoleCandidateBindings('council', freshDomain),
        effectiveLabel,
        inherited: !council.master && enabledSeatCount === 0,
        council: {
          activePreset,
          presetNames: Object.keys(council.presets).sort(),
          ...(council.master ? { masterBinding: council.master } : {}),
          effectiveMasterLabel,
          masterInherited: masterChoice.source !== 'council',
          seats,
          enabledSeatCount,
        },
      };
    }

    const profile = this.resolveEffectiveRoleProfile(roleId, freshDomain, config);
    const configuredBinding = profile?.binding;
    const configuredFallbacks = profile?.fallbacks ?? [];
    const candidateBindings = this.getRoleCandidateBindings(roleId, freshDomain);
    const effectiveLabel = configuredBinding
      ? formatBinding(configuredBinding)
      : this.formatResolvedFallback(freshDomain);

    return {
      id: roleId,
      spec,
      permissionPolicy: spec.permissionPolicy,
      ...(configuredBinding ? { configuredBinding } : {}),
      configuredFallbacks,
      candidateBindings,
      ...(profile?.systemPromptOverride ? { systemPromptOverride: profile.systemPromptOverride } : {}),
      effectiveLabel,
      inherited: !configuredBinding,
    };
  }

  listRoles(domain?: Domain): RoleStatusView[] {
    return ROLE_IDS.map((id) => this.getRoleView(id, domain));
  }

  private validateBindingIfPresent(binding: AgentBinding | null | undefined, domain?: Domain): void {
    if (!binding) return;
    if (domain) {
      this.agents.resolveBinding({ domain, overrideBinding: binding });
      return;
    }
    const activeDomain = this.store.getActiveDomain() ?? this.store.listDomains()[0];
    if (activeDomain) {
      this.agents.resolveBinding({ domain: activeDomain, overrideBinding: binding });
    }
  }

  private requireSingleBindingRoleId(roleIdRaw: string): SingleBindingRoleId {
    const roleId = this.requireRoleId(roleIdRaw);
    if (!isSingleBindingRoleId(roleId)) {
      throw new Error(
        "Role 'council' uses multiple seats and a master binding. Use council seat/master commands instead.",
      );
    }
    return roleId;
  }

  private deduplicateFallbacks(
    primary: AgentBinding | undefined,
    fallbacks: readonly AgentBinding[],
    domain?: Domain,
  ): AgentBinding[] {
    const seen = new Set<string>();
    if (primary) {
      seen.add(this.getCanonicalRoleBindingIdentity(primary, domain));
    }
    const deduped: AgentBinding[] = [];
    for (const fb of fallbacks) {
      const key = this.getCanonicalRoleBindingIdentity(fb, domain);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(fb);
    }
    return deduped;
  }

  private syncLegacySettingForRole(
    roleId: SingleBindingRoleId,
    binding: AgentBinding | undefined,
  ): void {
    if (roleId === 'main') {
      const raw = this.store.getSetting<unknown>(UI_PREFERENCES_KEY);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        if (!binding) return;
      }
      const next: Record<string, unknown> =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? { ...(raw as Record<string, unknown>) }
          : {};
      if (binding) {
        const { permissionMode: _ignoredPerm, ...rest } = binding;
        next['mainBinding'] = rest;
        if (binding.reasoningEffort) {
          next['mainReasoningEffort'] = binding.reasoningEffort;
        }
      } else {
        delete next['mainBinding'];
      }
      this.store.setSetting(UI_PREFERENCES_KEY, next);
      return;
    }

    if (roleId === 'decider') {
      const raw = this.store.getSetting<unknown>(DECISION_CONFIG_KEY);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        if (!binding) return;
      }
      const next: Record<string, unknown> =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? { ...(raw as Record<string, unknown>) }
          : {};
      if (binding) {
        const { permissionMode: _ignoredPerm, ...rest } = binding;
        next['binding'] = rest;
        if (binding.reasoningEffort) {
          next['reasoningEffort'] = binding.reasoningEffort;
        }
      } else {
        delete next['binding'];
        if (next['mode'] === 'dedicated') {
          next['mode'] = 'auto';
        }
      }
      this.store.setSetting(DECISION_CONFIG_KEY, next);
    }
  }

  private saveGlobalSingleRoleProfile(
    roleId: SingleBindingRoleId,
    nextProfile: {
      readonly binding?: AgentBinding;
      readonly fallbacks?: readonly AgentBinding[];
      readonly systemPromptOverride?: string;
    },
  ): RoleStatusView {
    const config = this.getConfig();
    const dedupedFallbacks = this.deduplicateFallbacks(
      nextProfile.binding,
      nextProfile.fallbacks ?? [],
    );
    const nextRoles: Partial<Record<SingleBindingRoleId, RoleBindingProfile>> = {
      ...config.roles,
    };
    if (nextProfile.binding || dedupedFallbacks.length > 0 || nextProfile.systemPromptOverride) {
      nextRoles[roleId] = {
        ...(nextProfile.binding ? { binding: nextProfile.binding } : {}),
        ...(dedupedFallbacks.length > 0 ? { fallbacks: dedupedFallbacks } : {}),
        ...(nextProfile.systemPromptOverride
          ? { systemPromptOverride: nextProfile.systemPromptOverride }
          : {}),
      };
    } else {
      delete nextRoles[roleId];
    }

    this.saveConfig({ ...config, roles: nextRoles });
    if (roleId === 'main' || roleId === 'decider') {
      this.syncLegacySettingForRole(roleId, nextProfile.binding);
    }
    return {
      ...this.getRoleView(roleId),
      scope: 'global',
    };
  }

  private saveDomainSingleRoleProfile(
    roleId: SingleBindingRoleId,
    domain: Domain,
    patch: {
      readonly binding?: AgentBinding | null;
      readonly fallbacks?: readonly AgentBinding[] | null;
      readonly systemPromptOverride?: string | null;
    },
  ): RoleStatusView {
    const freshDomain = this.resolveFreshDomain(domain) ?? domain;
    const existingOverride = freshDomain.policy?.roles?.[roleId];
    const effectivePrimary =
      patch.binding === null
        ? undefined
        : patch.binding !== undefined
          ? patch.binding
          : (existingOverride?.binding ?? this.resolveEffectiveRoleProfile(roleId, freshDomain)?.binding);

    const rolePatch: DomainRoleOverridePatch = {
      ...(patch.binding !== undefined ? { binding: patch.binding } : {}),
      ...(patch.fallbacks !== undefined
        ? {
            fallbacks:
              patch.fallbacks === null
                ? null
                : this.deduplicateFallbacks(effectivePrimary, patch.fallbacks, freshDomain),
          }
        : {}),
      ...(patch.systemPromptOverride !== undefined
        ? { systemPromptOverride: patch.systemPromptOverride }
        : {}),
    };

    const policyPatch: Record<string, unknown> = {
      roles: {
        [roleId]: rolePatch,
      },
    };

    if (roleId === 'main' && patch.binding !== undefined) {
      if (patch.binding === null) {
        policyPatch['session'] = { mainBinding: null };
      } else {
        const cleanBinding = stripBindingPerm(patch.binding);
        policyPatch['session'] = {
          mainBinding: cleanBinding,
          ...(patch.binding.reasoningEffort
            ? { mainReasoningEffort: patch.binding.reasoningEffort }
            : {}),
        };
      }
    } else if (roleId === 'decider' && patch.binding !== undefined) {
      if (patch.binding === null) {
        policyPatch['decision'] = {
          binding: null,
          ...(freshDomain.policy?.decision?.mode === 'dedicated' ? { mode: null } : {}),
        };
      } else {
        const cleanBinding = stripBindingPerm(patch.binding);
        policyPatch['decision'] = {
          mode: 'dedicated',
          binding: cleanBinding,
          ...(patch.binding.reasoningEffort
            ? { reasoningEffort: patch.binding.reasoningEffort }
            : {}),
        };
      }
    }

    const updatedDomain = this.domains.updatePolicy(
      freshDomain.slug,
      policyPatch as DomainPolicyPatch,
    );
    return {
      ...this.getRoleView(roleId, updatedDomain),
      scope: formatMutationScope({ kind: 'domain', domain: updatedDomain }),
    };
  }

  setRoleBinding(
    roleIdRaw: string,
    binding: AgentBinding | null,
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
      readonly fallbacks?: readonly AgentBinding[] | null;
      readonly systemPromptOverride?: string | null;
      readonly skipValidation?: boolean;
    },
  ): RoleStatusView {
    const roleId = this.requireSingleBindingRoleId(roleIdRaw);
    const scope = this.resolveScope(options);
    const validationDomain = scope.kind === 'domain' ? scope.domain : undefined;

    if (binding && !options?.skipValidation) {
      this.validateBindingIfPresent(binding, validationDomain);
    }
    if (options?.fallbacks && !options?.skipValidation) {
      for (const fb of options.fallbacks) {
        this.validateBindingIfPresent(fb, validationDomain);
      }
    }

    if (scope.kind === 'domain') {
      const nextPrompt =
        options?.systemPromptOverride === null
          ? null
          : options?.systemPromptOverride !== undefined
            ? options.systemPromptOverride.trim() || null
            : undefined;
      const nextFallbacks =
        options?.fallbacks !== undefined
          ? options.fallbacks
          : binding === null
            ? null
            : undefined;
      return this.saveDomainSingleRoleProfile(roleId, scope.domain, {
        binding,
        ...(nextFallbacks !== undefined ? { fallbacks: nextFallbacks } : {}),
        ...(nextPrompt !== undefined ? { systemPromptOverride: nextPrompt } : {}),
      });
    }

    const config = this.getConfig();
    const existing = config.roles[roleId] ?? {};
    const nextBinding = binding === null ? undefined : binding;
    const nextFallbacks: readonly AgentBinding[] =
      options?.fallbacks !== undefined
        ? (options.fallbacks ?? [])
        : binding === null
          ? []
          : (existing.fallbacks ?? []);
    const nextPrompt =
      options?.systemPromptOverride === null
        ? undefined
        : options?.systemPromptOverride !== undefined
          ? options.systemPromptOverride.trim() || undefined
          : existing.systemPromptOverride;

    return this.saveGlobalSingleRoleProfile(roleId, {
      ...(nextBinding ? { binding: nextBinding } : {}),
      fallbacks: nextFallbacks,
      ...(nextPrompt ? { systemPromptOverride: nextPrompt } : {}),
    });
  }

  setRoleCandidates(
    roleIdRaw: string,
    candidates: readonly AgentBinding[],
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
      readonly systemPromptOverride?: string | null;
      readonly skipValidation?: boolean;
    },
  ): RoleStatusView {
    const roleId = this.requireSingleBindingRoleId(roleIdRaw);
    const scope = this.resolveScope(options);
    const validationDomain = scope.kind === 'domain' ? scope.domain : undefined;

    if (!options?.skipValidation) {
      for (const candidate of candidates) {
        this.validateBindingIfPresent(candidate, validationDomain);
      }
    }

    const deduped: AgentBinding[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const key = this.getCanonicalRoleBindingIdentity(candidate, validationDomain);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(candidate);
    }

    const [primary, ...fallbacks] = deduped;
    return this.setRoleBinding(roleId, primary ?? null, {
      ...(scope.kind === 'domain' ? { domain: scope.domain } : { global: true }),
      fallbacks,
      ...(options?.systemPromptOverride !== undefined
        ? { systemPromptOverride: options.systemPromptOverride }
        : {}),
      skipValidation: true,
    });
  }

  setRoleFallbacks(
    roleIdRaw: string,
    fallbacks: readonly AgentBinding[],
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
      readonly skipValidation?: boolean;
    },
  ): RoleStatusView {
    const roleId = this.requireSingleBindingRoleId(roleIdRaw);
    const scope = this.resolveScope(options);
    const validationDomain = scope.kind === 'domain' ? scope.domain : undefined;

    if (!options?.skipValidation) {
      for (const fb of fallbacks) {
        this.validateBindingIfPresent(fb, validationDomain);
      }
    }

    if (scope.kind === 'domain') {
      return this.saveDomainSingleRoleProfile(roleId, scope.domain, { fallbacks });
    }

    const existing = this.getConfig().roles[roleId] ?? {};
    return this.saveGlobalSingleRoleProfile(roleId, {
      ...(existing.binding ? { binding: existing.binding } : {}),
      fallbacks,
      ...(existing.systemPromptOverride
        ? { systemPromptOverride: existing.systemPromptOverride }
        : {}),
    });
  }

  addRoleFallback(
    roleIdRaw: string,
    binding: AgentBinding,
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
      readonly skipValidation?: boolean;
    },
  ): RoleStatusView {
    const roleId = this.requireSingleBindingRoleId(roleIdRaw);
    const scope = this.resolveScope(options);
    const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;

    if (!options?.skipValidation) {
      this.validateBindingIfPresent(binding, targetDomain);
    }

    const existing =
      scope.kind === 'domain'
        ? (this.resolveEffectiveRoleProfile(roleId, scope.domain) ?? {})
        : (this.getConfig().roles[roleId] ?? {});
    const targetIdentity = this.getCanonicalRoleBindingIdentity(binding, targetDomain);
    if (
      existing.binding &&
      this.getCanonicalRoleBindingIdentity(existing.binding, targetDomain) === targetIdentity
    ) {
      return {
        ...this.getRoleView(roleId, targetDomain),
        scope: formatMutationScope(scope),
      };
    }

    const nextFallbacks = [...(existing.fallbacks ?? [])];
    const existingIdx = nextFallbacks.findIndex(
      (fb) => this.getCanonicalRoleBindingIdentity(fb, targetDomain) === targetIdentity,
    );
    if (existingIdx >= 0) {
      nextFallbacks[existingIdx] = binding;
    } else {
      nextFallbacks.push(binding);
    }

    if (scope.kind === 'domain') {
      return this.saveDomainSingleRoleProfile(roleId, scope.domain, { fallbacks: nextFallbacks });
    }

    return this.saveGlobalSingleRoleProfile(roleId, {
      ...(existing.binding ? { binding: existing.binding } : {}),
      fallbacks: nextFallbacks,
      ...(existing.systemPromptOverride
        ? { systemPromptOverride: existing.systemPromptOverride }
        : {}),
    });
  }

  /**
   * Removes a configured fallback by 0-based index (`number` or numeric string like `'0'`,
   * or `'#1'` for 1-based), by binding spec string (e.g. `'native:openai@gpt-5'`), or by `AgentBinding`.
   */
  removeRoleFallback(
    roleIdRaw: string,
    indexOrSpec: number | string | AgentBinding,
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
    },
  ): { readonly removed: boolean; readonly view: RoleStatusView } {
    const roleId = this.requireSingleBindingRoleId(roleIdRaw);
    const scope = this.resolveScope(options);
    const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;

    const existing =
      scope.kind === 'domain'
        ? (this.resolveEffectiveRoleProfile(roleId, scope.domain) ?? {})
        : (this.getConfig().roles[roleId] ?? {});
    const existingFallbacks = existing.fallbacks ?? [];
    if (existingFallbacks.length === 0) {
      return {
        removed: false,
        view: {
          ...this.getRoleView(roleId, targetDomain),
          scope: formatMutationScope(scope),
        },
      };
    }

    let removeIdx = -1;
    if (typeof indexOrSpec === 'number') {
      if (Number.isInteger(indexOrSpec) && indexOrSpec >= 0 && indexOrSpec < existingFallbacks.length) {
        removeIdx = indexOrSpec;
      }
    } else if (typeof indexOrSpec === 'string') {
      const trimmed = indexOrSpec.trim();
      const hashIdxMatch = /^#(\d+)$/u.exec(trimmed);
      if (hashIdxMatch?.[1]) {
        const oneBased = Number.parseInt(hashIdxMatch[1], 10);
        const zeroBased = oneBased - 1;
        if (zeroBased >= 0 && zeroBased < existingFallbacks.length) {
          removeIdx = zeroBased;
        }
      } else if (/^\d+$/u.test(trimmed)) {
        const zeroBased = Number.parseInt(trimmed, 10);
        if (zeroBased >= 0 && zeroBased < existingFallbacks.length) {
          removeIdx = zeroBased;
        }
      } else if (trimmed) {
        try {
          const parsed = parseBindingSpec(trimmed);
          const identity = this.getCanonicalRoleBindingIdentity(parsed, targetDomain);
          removeIdx = existingFallbacks.findIndex(
            (fb) => this.getCanonicalRoleBindingIdentity(fb, targetDomain) === identity,
          );
        } catch {
          const lower = trimmed.toLowerCase();
          removeIdx = existingFallbacks.findIndex(
            (fb) =>
              formatBindingWithoutPerm(fb).toLowerCase() === lower ||
              formatBinding(fb).toLowerCase() === lower,
          );
        }
      }
    } else {
      const identity = this.getCanonicalRoleBindingIdentity(indexOrSpec, targetDomain);
      removeIdx = existingFallbacks.findIndex(
        (fb) => this.getCanonicalRoleBindingIdentity(fb, targetDomain) === identity,
      );
    }

    if (removeIdx < 0) {
      return {
        removed: false,
        view: {
          ...this.getRoleView(roleId, targetDomain),
          scope: formatMutationScope(scope),
        },
      };
    }

    const nextFallbacks = existingFallbacks.filter((_, idx) => idx !== removeIdx);
    const view =
      scope.kind === 'domain'
        ? this.saveDomainSingleRoleProfile(roleId, scope.domain, { fallbacks: nextFallbacks })
        : this.saveGlobalSingleRoleProfile(roleId, {
            ...(existing.binding ? { binding: existing.binding } : {}),
            fallbacks: nextFallbacks,
            ...(existing.systemPromptOverride
              ? { systemPromptOverride: existing.systemPromptOverride }
              : {}),
          });
    return { removed: true, view };
  }

  clearRoleFallbacks(
    roleIdRaw: string,
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
    },
  ): RoleStatusView {
    return this.setRoleFallbacks(roleIdRaw, [], {
      ...(options?.domain !== undefined ? { domain: options.domain } : {}),
      ...(options?.global !== undefined ? { global: options.global } : {}),
      skipValidation: true,
    });
  }

  resetRole(
    roleIdRaw: string,
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): RoleStatusView {
    const roleId = this.requireRoleId(roleIdRaw);
    const scope = this.resolveScope(this.normalizeScopeArg(domainOrOptions));

    if (scope.kind === 'domain') {
      const domain = scope.domain;
      if (roleId === 'council') {
        const updated = this.domains.updatePolicy(domain.slug, { council: null });
        return {
          ...this.getRoleView('council', updated),
          scope: formatMutationScope({ kind: 'domain', domain: updated }),
        };
      }
      const patch: DomainPolicyPatch = {
        roles: { [roleId]: null },
        ...(roleId === 'main' && domain.policy?.session?.mainBinding
          ? { session: { mainBinding: null } }
          : {}),
        ...(roleId === 'decider' &&
        (domain.policy?.decision?.binding || domain.policy?.decision?.mode === 'dedicated')
          ? {
              decision: {
                binding: null,
                ...(domain.policy.decision.mode === 'dedicated' ? { mode: null } : {}),
              },
            }
          : {}),
      };
      const updated = this.domains.updatePolicy(domain.slug, patch);
      return {
        ...this.getRoleView(roleId, updated),
        scope: formatMutationScope({ kind: 'domain', domain: updated }),
      };
    }

    const config = this.getConfig();
    if (roleId === 'council') {
      this.saveConfig({
        ...config,
        council: {
          activePreset: DEFAULT_COUNCIL_PRESET,
          presets: { [DEFAULT_COUNCIL_PRESET]: [] },
        },
      });
      return { ...this.getRoleView('council'), scope: 'global' };
    }
    const nextRoles: Partial<Record<SingleBindingRoleId, RoleBindingProfile>> = {
      ...config.roles,
    };
    delete nextRoles[roleId];
    this.saveConfig({ ...config, roles: nextRoles });
    if (roleId === 'main' || roleId === 'decider') {
      this.syncLegacySettingForRole(roleId, undefined);
    }
    return { ...this.getRoleView(roleId), scope: 'global' };
  }

  resetAllRoles(domainOrOptions?: Domain | RoleMutationScopeOptions): RoleStatusView[] {
    const scope = this.resolveScope(this.normalizeScopeArg(domainOrOptions));
    if (scope.kind === 'domain') {
      const domain = scope.domain;
      const updated = this.domains.updatePolicy(domain.slug, {
        roles: null,
        council: null,
        scenarioTargets: null,
        scenarioRoles: null,
        ...(domain.policy?.session?.mainBinding ? { session: { mainBinding: null } } : {}),
        ...(domain.policy?.decision?.binding || domain.policy?.decision?.mode === 'dedicated'
          ? {
              decision: {
                binding: null,
                ...(domain.policy.decision.mode === 'dedicated' ? { mode: null } : {}),
              },
            }
          : {}),
      });
      const scopeLabel = formatMutationScope({ kind: 'domain', domain: updated });
      return this.listRoles(updated).map((view) => ({ ...view, scope: scopeLabel }));
    }

    this.saveConfig(DEFAULT_ROLE_PROFILES_CONFIG);
    this.syncLegacySettingForRole('main', undefined);
    this.syncLegacySettingForRole('decider', undefined);
    return this.listRoles().map((view) => ({ ...view, scope: 'global' }));
  }

  setCouncilMaster(
    binding: AgentBinding | null,
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
      readonly skipValidation?: boolean;
    },
  ): RoleStatusView {
    const scope = this.resolveScope(options);
    const validationDomain = scope.kind === 'domain' ? scope.domain : undefined;
    if (binding && !options?.skipValidation) {
      this.validateBindingIfPresent(binding, validationDomain);
    }
    if (scope.kind === 'domain') {
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        council: { master: binding },
      });
      return {
        ...this.getRoleView('council', updated),
        scope: formatMutationScope({ kind: 'domain', domain: updated }),
      };
    }

    const config = this.getConfig();
    const nextCouncil: CouncilConfig = {
      ...(binding ? { master: binding } : {}),
      activePreset: config.council.activePreset,
      presets: config.council.presets,
    };
    this.saveConfig({ ...config, council: nextCouncil });
    return { ...this.getRoleView('council'), scope: 'global' };
  }

  setCouncilSeat(
    seatNameRaw: string,
    binding: AgentBinding,
    options?: {
      readonly preset?: string;
      readonly focus?: string;
      readonly enabled?: boolean;
      readonly domain?: Domain | string;
      readonly global?: boolean;
      readonly skipValidation?: boolean;
    },
  ): RoleStatusView {
    const name = seatNameRaw.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/u.test(name)) {
      throw new Error(
        `Invalid seat name '${seatNameRaw}'. Use 1-32 alphanumeric, '-' or '_' characters (e.g. alpha, claude, codex).`,
      );
    }
    const scope = this.resolveScope(options);
    const validationDomain = scope.kind === 'domain' ? scope.domain : undefined;
    if (!options?.skipValidation) {
      this.validateBindingIfPresent(binding, validationDomain);
    }

    const nextSeat: CouncilSeat = {
      name,
      binding,
      ...(options?.focus?.trim() ? { focus: options.focus.trim() } : {}),
      enabled: options?.enabled ?? true,
    };

    if (scope.kind === 'domain') {
      const effectiveCouncil = this.getCouncilConfig(scope.domain);
      const preset =
        options?.preset?.trim().toLowerCase() ||
        effectiveCouncil.activePreset ||
        DEFAULT_COUNCIL_PRESET;
      const existingSeats = [...(effectiveCouncil.presets[preset] ?? [])];
      const idx = existingSeats.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
      if (idx >= 0) {
        existingSeats[idx] = nextSeat;
      } else {
        existingSeats.push(nextSeat);
      }
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        council: {
          presets: {
            [preset]: existingSeats,
          },
        },
      });
      return {
        ...this.getRoleView('council', updated),
        scope: formatMutationScope({ kind: 'domain', domain: updated }),
      };
    }

    const config = this.getConfig();
    const preset = (options?.preset?.trim().toLowerCase() || config.council.activePreset) || DEFAULT_COUNCIL_PRESET;
    const existingSeats = [...(config.council.presets[preset] ?? [])];
    const idx = existingSeats.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
    if (idx >= 0) {
      existingSeats[idx] = nextSeat;
    } else {
      existingSeats.push(nextSeat);
    }

    this.saveConfig({
      ...config,
      council: {
        ...config.council,
        presets: {
          ...config.council.presets,
          [preset]: existingSeats,
        },
      },
    });
    return { ...this.getRoleView('council'), scope: 'global' };
  }

  removeCouncilSeat(
    seatNameRaw: string,
    options?: {
      readonly preset?: string;
      readonly domain?: Domain | string;
      readonly global?: boolean;
    },
  ): { readonly removed: boolean; readonly view: RoleStatusView } {
    const name = seatNameRaw.trim().toLowerCase();
    const scope = this.resolveScope(options);

    if (scope.kind === 'domain') {
      const effectiveCouncil = this.getCouncilConfig(scope.domain);
      const preset = options?.preset?.trim().toLowerCase() || effectiveCouncil.activePreset;
      const existingSeats = effectiveCouncil.presets[preset] ?? [];
      const filtered = existingSeats.filter((s) => s.name.toLowerCase() !== name);
      const removed = filtered.length !== existingSeats.length;
      let targetDomain = scope.domain;
      if (removed) {
        targetDomain = this.domains.updatePolicy(scope.domain.slug, {
          council: {
            presets: {
              [preset]: filtered,
            },
          },
        });
      }
      return {
        removed,
        view: {
          ...this.getRoleView('council', targetDomain),
          scope: formatMutationScope({ kind: 'domain', domain: targetDomain }),
        },
      };
    }

    const config = this.getConfig();
    const preset = options?.preset?.trim().toLowerCase() || config.council.activePreset;
    const existingSeats = config.council.presets[preset] ?? [];
    const filtered = existingSeats.filter((s) => s.name.toLowerCase() !== name);
    const removed = filtered.length !== existingSeats.length;
    if (removed) {
      this.saveConfig({
        ...config,
        council: {
          ...config.council,
          presets: {
            ...config.council.presets,
            [preset]: filtered,
          },
        },
      });
    }
    return { removed, view: { ...this.getRoleView('council'), scope: 'global' } };
  }

  clearCouncilSeats(options?: {
    readonly preset?: string;
    readonly domain?: Domain | string;
    readonly global?: boolean;
  }): RoleStatusView {
    const scope = this.resolveScope(options);

    if (scope.kind === 'domain') {
      const effectiveCouncil = this.getCouncilConfig(scope.domain);
      const preset = options?.preset?.trim().toLowerCase() || effectiveCouncil.activePreset;
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        council: {
          presets: {
            [preset]: [],
          },
        },
      });
      return {
        ...this.getRoleView('council', updated),
        scope: formatMutationScope({ kind: 'domain', domain: updated }),
      };
    }

    const config = this.getConfig();
    const preset = options?.preset?.trim().toLowerCase() || config.council.activePreset;
    this.saveConfig({
      ...config,
      council: {
        ...config.council,
        presets: {
          ...config.council.presets,
          [preset]: [],
        },
      },
    });
    return { ...this.getRoleView('council'), scope: 'global' };
  }

  useCouncilPreset(
    presetNameRaw: string,
    domainOrOptions?: Domain | (RoleMutationScopeOptions & { readonly create?: boolean }),
    options?: { readonly create?: boolean; readonly domain?: Domain | string; readonly global?: boolean },
  ): RoleStatusView {
    const preset = presetNameRaw.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(preset)) {
      throw new Error(`Invalid council preset name '${presetNameRaw}'.`);
    }
    const baseScopeOpts = this.normalizeScopeArg(domainOrOptions);
    const mergedScopeOpts: MutationScopeOptions = {
      ...(baseScopeOpts?.domain !== undefined ? { domain: baseScopeOpts.domain } : {}),
      ...(baseScopeOpts?.global !== undefined ? { global: baseScopeOpts.global } : {}),
      ...(options?.domain !== undefined ? { domain: options.domain } : {}),
      ...(options?.global !== undefined ? { global: options.global } : {}),
    };
    const create =
      options?.create ??
      (!isDomainObject(domainOrOptions) ? domainOrOptions?.create : undefined) ??
      false;
    const scope = this.resolveScope(mergedScopeOpts);

    if (scope.kind === 'domain') {
      const effectiveCouncil = this.getCouncilConfig(scope.domain);
      if (!effectiveCouncil.presets[preset] && !create) {
        const known = Object.keys(effectiveCouncil.presets).join(', ');
        throw new Error(
          `Council preset '${preset}' not found. Available presets: ${known || 'default'}. Pass --create to create a new preset.`,
        );
      }
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        council: {
          activePreset: preset,
          ...(effectiveCouncil.presets[preset] ? {} : { presets: { [preset]: [] } }),
        },
      });
      return {
        ...this.getRoleView('council', updated),
        scope: formatMutationScope({ kind: 'domain', domain: updated }),
      };
    }

    const config = this.getConfig();
    if (!config.council.presets[preset] && !create) {
      const known = Object.keys(config.council.presets).join(', ');
      throw new Error(
        `Council preset '${preset}' not found. Available presets: ${known || 'default'}. Pass --create to create a new preset.`,
      );
    }
    const presets: Record<string, readonly CouncilSeat[]> = {
      ...config.council.presets,
      ...(config.council.presets[preset] ? {} : { [preset]: [] }),
    };
    this.saveConfig({
      ...config,
      council: {
        ...config.council,
        activePreset: preset,
        presets,
      },
    });
    return { ...this.getRoleView('council'), scope: 'global' };
  }

  listCouncilPresets(domain?: Domain): Array<{
    readonly name: string;
    readonly isActive: boolean;
    readonly seats: readonly CouncilSeat[];
  }> {
    const council = this.getCouncilConfig(domain);
    return Object.entries(council.presets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, seats]) => ({
        name,
        isActive: name === council.activePreset,
        seats,
      }));
  }

  buildRoleSystemPrompt(
    roleId: RoleId,
    options?: { readonly domainId?: string; readonly domain?: Domain },
  ): string {
    const spec = BUILT_IN_ROLE_SPECS[roleId];
    const prependReadOnlyGuideline = (prompt: string): string => {
      if (!isReadOnlyRole(roleId)) return prompt;
      if (prompt.includes(READONLY_SHELL_GUIDELINE)) return prompt;
      return `${READONLY_SHELL_GUIDELINE}\n\n${prompt}`;
    };
    const effectiveDomain =
      options?.domain ??
      (options?.domainId
        ? (this.store.getDomainById(options.domainId) ??
          this.store.getDomainBySlug(options.domainId))
        : undefined);
    const legacyOverride = isSingleBindingRoleId(roleId)
      ? this.resolveEffectiveRoleProfile(roleId, effectiveDomain)?.systemPromptOverride
      : undefined;

    if (!this.prompts) {
      const prompt = legacyOverride
        ? `${spec.systemPrompt}\n\n## Custom Role Guidance\n${legacyOverride}`
        : spec.systemPrompt;
      return prependReadOnlyGuideline(prompt);
    }

    const baseResolved = this.prompts.resolvePrompt({
      target: `role:${roleId}`,
      ...(options?.domain ? { domain: options.domain } : {}),
      ...(options?.domainId ? { domainId: options.domainId } : {}),
      basePrompt: spec.systemPrompt,
      heading: '## Custom Role Guidance',
      ...(legacyOverride ? { legacyRoleOverride: legacyOverride } : {}),
    });

    const usedReplace =
      baseResolved.globalOverride?.mode === 'replace' ||
      baseResolved.domainOverride?.mode === 'replace';
    if (!usedReplace) {
      return prependReadOnlyGuideline(baseResolved.prompt);
    }

    const safetyTail = this.getRoleSafetyTail(roleId);
    if (!safetyTail) {
      return prependReadOnlyGuideline(baseResolved.prompt);
    }

    return prependReadOnlyGuideline(
      this.prompts.resolvePrompt({
        target: `role:${roleId}`,
        ...(options?.domain ? { domain: options.domain } : {}),
        ...(options?.domainId ? { domainId: options.domainId } : {}),
        basePrompt: spec.systemPrompt,
        safetyTail,
        heading: '## Custom Role Guidance',
        ...(legacyOverride ? { legacyRoleOverride: legacyOverride } : {}),
      }).prompt,
    );
  }

  private getRoleSafetyTail(roleId: RoleId): string | undefined {
    if (roleId === 'reviewer') {
      return [
        '## Mandatory Safety & Output Contract',
        '- **Strict Read-Only**: Never edit workspace files or run mutating commands.',
        '- **Structured Review Result Block (Required)**: End your response with a single fenced `orc-review-result` JSON block matching this exact schema: ```` ```orc-review-result\\n{"verdict":"PASS|FAIL|WARN","findings":[{"id":"F-1","severity":"P0|P1|P2","summary":"concise issue description","targetKeys":["TASK_KEY"]}],"verifiesFindingIds":["<findingId>"]}\\n``` ```` (`findings` may be `[]` when clean; `targetKeys` is optional; in a re-review prefer full global `findingId` entries in `verifiesFindingIds` — bare local IDs like `"F-1"` are only accepted when unambiguous inside the dependency lineage — or `[]` otherwise).',
      ].join('\n');
    }
    if (isReadOnlyRole(roleId)) {
      return [
        '## Mandatory Safety Guardrail',
        '- **Strict Read-Only**: Never edit workspace files or execute mutating commands.',
      ].join('\n');
    }
    return undefined;
  }

  resolveRoleExecution(
    roleId: RoleId,
    options: {
      readonly domain: Domain;
      readonly callerPermissionMode: PermissionMode;
      readonly callerReasoningEffort?: ReasoningEffort;
      readonly overrideBinding?: AgentBinding;
      readonly preferredBinding?: AgentBinding;
      readonly sessionBinding?: AgentBinding;
    },
  ): ResolvedRoleExecution {
    const spec = BUILT_IN_ROLE_SPECS[roleId];
    const config = this.getConfig();
    const roleBinding = isSingleBindingRoleId(roleId)
      ? this.resolveEffectiveRoleProfile(roleId, options.domain, config)?.binding
      : this.getCouncilConfig(options.domain).master;
    const chosenBinding =
      options.overrideBinding ??
      options.preferredBinding ??
      roleBinding ??
      options.sessionBinding;

    const effectivePermissionMode = resolveEffectiveRolePermission(
      roleId,
      options.callerPermissionMode,
      chosenBinding?.permissionMode,
    );

    const resolved = this.agents.resolveBinding({
      domain: options.domain,
      ...(chosenBinding ? { overrideBinding: chosenBinding } : {}),
      permissionModeOverride: effectivePermissionMode,
    });

    const explicitRoleEffort =
      options.overrideBinding?.reasoningEffort ??
      options.preferredBinding?.reasoningEffort ??
      roleBinding?.reasoningEffort;
    const effectiveReasoningEffort: ReasoningEffort =
      roleId === 'helper'
        ? (explicitRoleEffort ?? spec.defaultReasoningEffort)
        : (chosenBinding?.reasoningEffort ??
            options.callerReasoningEffort ??
            spec.defaultReasoningEffort);

    return {
      ...resolved,
      binding: {
        ...resolved.binding,
        permissionMode: effectivePermissionMode,
        reasoningEffort: effectiveReasoningEffort,
      },
      roleId,
      spec,
      effectivePermissionMode,
      effectiveReasoningEffort,
      roleSystemPrompt: this.buildRoleSystemPrompt(roleId, { domain: options.domain }),
      inherited: !options.overrideBinding && !options.preferredBinding && !roleBinding,
    };
  }

  resolveCouncilPlan(options: {
    readonly domain: Domain;
    readonly preset?: string;
    readonly seatOverrides?: readonly CouncilSeat[];
    readonly masterOverride?: AgentBinding;
    readonly callerReasoningEffort?: ReasoningEffort;
  }): ResolvedCouncilPlan {
    const config = this.getConfig();
    const council = this.getCouncilConfig(options.domain);
    const preset = options.preset?.trim().toLowerCase() || council.activePreset;

    let rawSeats: readonly CouncilSeat[];
    if (options.seatOverrides && options.seatOverrides.length > 0) {
      rawSeats = options.seatOverrides.filter((s) => s.enabled !== false);
    } else {
      const presetSeats = council.presets[preset];
      if (options.preset && !presetSeats) {
        const known = Object.keys(council.presets).join(', ');
        throw new Error(
          `Council preset '${preset}' not found. Available presets: ${known || 'default'}.`,
        );
      }
      rawSeats = (presetSeats ?? []).filter((s) => s.enabled !== false);
    }

    if (rawSeats.length === 0) {
      const suggestions = this.buildSeatConfigurationHints();
      throw new Error(
        [
          `Council preset '${preset}' has no enabled seats configured.`,
          'Configure at least 2 harness+model seats before convening @council:',
          ...suggestions,
        ].join('\n'),
      );
    }

    const seats: Array<{
      readonly seat: CouncilSeat;
      readonly resolved: ResolvedExecutionConfig;
      readonly bindingLabel: string;
      readonly effectiveReasoningEffort: ReasoningEffort;
    }> = [];
    const failedSeats: FailedCouncilSeatResolution[] = [];

    for (const seat of rawSeats) {
      try {
        const resolved = this.agents.resolveBinding({
          domain: options.domain,
          overrideBinding: seat.binding,
          permissionModeOverride: 'readonly',
        });
        const effectiveReasoningEffort: ReasoningEffort =
          seat.binding.reasoningEffort ??
          options.callerReasoningEffort ??
          BUILT_IN_ROLE_SPECS.council.defaultReasoningEffort;
        seats.push({
          seat,
          resolved: {
            ...resolved,
            binding: {
              ...resolved.binding,
              permissionMode: 'readonly' as const,
              reasoningEffort: effectiveReasoningEffort,
            },
          },
          bindingLabel: formatBindingWithoutPerm(resolved.binding),
          effectiveReasoningEffort,
        });
      } catch (err) {
        failedSeats.push({
          seat,
          bindingLabel: formatBindingWithoutPerm(seat.binding),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (seats.length === 0) {
      const reasons = failedSeats.map((f) => `[${f.seat.name}] ${f.error}`).join('; ');
      throw new Error(
        `All ${rawSeats.length} council seat(s) in preset '${preset}' failed to resolve: ${reasons}`,
      );
    }

    const masterChoice = this.resolveMasterBindingWithSource(
      config,
      options.masterOverride,
      options.domain,
    );
    let resolvedMaster: ResolvedExecutionConfig;
    let masterEffort: ReasoningEffort;
    let masterInheritedFrom = masterChoice.source !== 'override' ? masterChoice.source : undefined;
    try {
      resolvedMaster = this.agents.resolveBinding({
        domain: options.domain,
        ...(masterChoice.binding ? { overrideBinding: masterChoice.binding } : {}),
        permissionModeOverride: 'readonly',
      });
      masterEffort =
        masterChoice.binding?.reasoningEffort ??
        options.callerReasoningEffort ??
        BUILT_IN_ROLE_SPECS.council.defaultReasoningEffort;
    } catch {
      // Fallback to first resolved seat so domain allowlists or removed master providers never block council
      const fallbackSeat = seats[0]!;
      resolvedMaster = fallbackSeat.resolved;
      masterEffort = fallbackSeat.effectiveReasoningEffort;
      masterInheritedFrom = undefined;
    }

    return {
      preset,
      seats,
      ...(failedSeats.length > 0 ? { failedSeats } : {}),
      master: {
        resolved: {
          ...resolvedMaster,
          binding: {
            ...resolvedMaster.binding,
            permissionMode: 'readonly' as const,
            reasoningEffort: masterEffort,
          },
        },
        bindingLabel: formatBindingWithoutPerm(resolvedMaster.binding),
        effectiveReasoningEffort: masterEffort,
        ...(masterInheritedFrom ? { inheritedFrom: masterInheritedFrom } : {}),
      },
      masterSystemPrompt: buildCouncilMasterSystemPrompt(),
    };
  }

  private buildSeatConfigurationHints(): string[] {
    const hints: string[] = [];
    const settings: HarnixSettings = this.agents.getHarnixSettings();
    const providers: ProviderConfig[] = this.agents.listProviders().filter((p) => p.enabled);
    const acpAgents = Object.values(settings.acp.agents).filter((a) => a.enabled);

    let seatIdx = 1;
    const seatNames = ['alpha', 'beta', 'gamma'];
    for (const p of providers.slice(0, 2)) {
      const model = p.defaultModel;
      const name = seatNames[seatIdx - 1] ?? `seat${seatIdx}`;
      hints.push(`  $role council add ${name} native:${p.id}@${model}`);
      seatIdx += 1;
    }
    for (const a of acpAgents.slice(0, 2)) {
      const name = seatNames[seatIdx - 1] ?? `seat${seatIdx}`;
      hints.push(`  $role council add ${name} acp:${a.id}`);
      seatIdx += 1;
    }
    if (hints.length === 0) {
      hints.push(
        '  $role council add alpha native:<provider>@<model-a>',
        '  $role council add beta acp:<agent-id>[@<model-b>]',
      );
    }
    hints.push('Or run one-shot CLI: orc council "<question>" --seats native:p@m1,acp:opencode');
    return hints;
  }

  isReadOnly(roleId: RoleId): boolean {
    return isReadOnlyRole(roleId);
  }

  private evaluateScenarioTarget(scenarioId: LlmScenarioId, domain?: Domain): {
    readonly targetKind: ScenarioTargetKind;
    readonly targetOverride?: ScenarioTargetOverride;
    readonly effectiveRole: RoleId;
    readonly overrideRole?: SingleBindingRoleId;
    readonly presetId?: string;
    readonly presetLabel?: string;
    readonly presetMissing?: boolean;
    readonly preset?: AgentPreset;
    readonly directBinding?: AgentBinding;
    readonly overridden: boolean;
    readonly warning?: string;
  } {
    const spec = BUILT_IN_SCENARIO_SPECS[scenarioId];
    const freshDomain = this.resolveFreshDomain(domain);
    const domainScenarioTargets = freshDomain?.policy?.scenarioTargets;
    const domainScenarioRoles = freshDomain?.policy?.scenarioRoles;

    const evaluateRawTarget = (rawTarget: unknown) => {
      const validation = validateScenarioTargetOverride(scenarioId, rawTarget);
      if (!validation.ok) {
        return {
          targetKind: 'default' as const,
          effectiveRole: spec.defaultRole,
          overridden: false,
          warning: `Invalid scenario target override for '${scenarioId}': ${validation.error} Falling back to default role '${spec.defaultRole}'.`,
        };
      }
      const target = validation.target;
      if (target.kind === 'role') {
        const overridden = target.roleId !== spec.defaultRole;
        return {
          targetKind: overridden ? ('role' as const) : ('default' as const),
          ...(overridden ? { targetOverride: target, overrideRole: target.roleId } : {}),
          effectiveRole: target.roleId,
          overridden,
        };
      }
      if (target.kind === 'preset') {
        const preset = this.agents.getAgentPreset(target.presetId);
        if (!preset) {
          return {
            targetKind: 'preset' as const,
            targetOverride: target,
            presetId: target.presetId,
            presetMissing: true,
            effectiveRole: spec.defaultRole,
            overridden: true,
            warning: `Scenario '${scenarioId}' references missing agent preset '${target.presetId}'. Falling back to default role '${spec.defaultRole}'.`,
          };
        }
        return {
          targetKind: 'preset' as const,
          targetOverride: target,
          presetId: preset.id,
          presetLabel: preset.label ?? preset.id,
          presetMissing: false,
          preset,
          effectiveRole: spec.defaultRole,
          overridden: true,
        };
      }
      return {
        targetKind: 'binding' as const,
        targetOverride: target,
        directBinding: target.binding,
        effectiveRole: spec.defaultRole,
        overridden: true,
      };
    };

    if (
      domainScenarioTargets &&
      Object.prototype.hasOwnProperty.call(domainScenarioTargets, scenarioId) &&
      domainScenarioTargets[scenarioId] !== undefined
    ) {
      return evaluateRawTarget(domainScenarioTargets[scenarioId]);
    }

    if (
      domainScenarioRoles &&
      Object.prototype.hasOwnProperty.call(domainScenarioRoles, scenarioId) &&
      domainScenarioRoles[scenarioId] !== undefined
    ) {
      const domainRole = domainScenarioRoles[scenarioId]!;
      const validation = validateScenarioRoleOverride(scenarioId, domainRole);
      if (validation.ok) {
        const overridden = validation.roleId !== spec.defaultRole;
        return {
          targetKind: overridden ? 'role' : 'default',
          ...(overridden
            ? {
                targetOverride: { kind: 'role' as const, roleId: validation.roleId },
                overrideRole: validation.roleId,
              }
            : {}),
          effectiveRole: validation.roleId,
          overridden,
        };
      }
    }

    const raw = this.store.getSetting<unknown>(ROLE_PROFILES_KEY);
    const rawObj =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : undefined;
    const rawScenarioTargets =
      rawObj?.['scenarioTargets'] &&
      typeof rawObj['scenarioTargets'] === 'object' &&
      !Array.isArray(rawObj['scenarioTargets'])
        ? (rawObj['scenarioTargets'] as Record<string, unknown>)
        : undefined;
    const rawScenarioRoles =
      rawObj?.['scenarioRoles'] &&
      typeof rawObj['scenarioRoles'] === 'object' &&
      !Array.isArray(rawObj['scenarioRoles'])
        ? (rawObj['scenarioRoles'] as Record<string, unknown>)
        : undefined;

    if (
      rawScenarioTargets &&
      Object.prototype.hasOwnProperty.call(rawScenarioTargets, scenarioId) &&
      rawScenarioTargets[scenarioId] !== undefined &&
      rawScenarioTargets[scenarioId] !== null
    ) {
      return evaluateRawTarget(rawScenarioTargets[scenarioId]);
    }

    if (
      !rawScenarioRoles ||
      !Object.prototype.hasOwnProperty.call(rawScenarioRoles, scenarioId)
    ) {
      return {
        targetKind: 'default',
        effectiveRole: spec.defaultRole,
        overridden: false,
      };
    }

    const rawOverride = rawScenarioRoles[scenarioId];
    if (rawOverride === undefined || rawOverride === null) {
      return {
        targetKind: 'default',
        effectiveRole: spec.defaultRole,
        overridden: false,
      };
    }
    if (typeof rawOverride !== 'string') {
      return {
        targetKind: 'default',
        effectiveRole: spec.defaultRole,
        overridden: false,
        warning: `Invalid scenario role override for '${scenarioId}': expected string role id. Falling back to default role '${spec.defaultRole}'.`,
      };
    }

    const validation = validateScenarioRoleOverride(scenarioId, rawOverride);
    if (!validation.ok) {
      return {
        targetKind: 'default',
        effectiveRole: spec.defaultRole,
        overridden: false,
        warning: `Invalid scenario role override for '${scenarioId}': ${validation.error} Falling back to default role '${spec.defaultRole}'.`,
      };
    }

    const overridden = validation.roleId !== spec.defaultRole;
    return {
      targetKind: overridden ? 'role' : 'default',
      ...(overridden
        ? {
            targetOverride: { kind: 'role' as const, roleId: validation.roleId },
            overrideRole: validation.roleId,
          }
        : {}),
      effectiveRole: validation.roleId,
      overridden,
    };
  }

  /**
   * Parses a user-supplied scenario target spec into a `ScenarioTargetOverride`:
   * - `role:<id>` or `@<id>` (or bare known single-binding role id) -> `role`
   * - `preset:<id>` (or bare saved preset id) -> `preset`
   * - `<native|pi|acp>:<target>[@model]` -> `binding`
   */
  parseScenarioTargetSpec(
    specRaw: string,
    options?: {
      readonly scenarioId?: LlmScenarioId;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
    },
  ): ScenarioTargetOverride {
    const spec = specRaw.trim();
    if (!spec) {
      throw new Error(
        "Missing scenario target spec. Expected 'role:<id>', 'preset:<id>', or '<native|pi|acp>:<target>[@model]'.",
      );
    }

    let candidate: ScenarioTargetOverride;
    const lower = spec.toLowerCase();
    if (lower.startsWith('role:') || lower.startsWith('@')) {
      const roleRaw = lower.startsWith('role:') ? spec.slice(5).trim() : spec.slice(1).trim();
      const roleLower = roleRaw.toLowerCase();
      if (!isSingleBindingRoleId(roleLower)) {
        throw new Error(
          `Unknown or non-single-binding role '${roleRaw}'. Expected a single-binding role id.`,
        );
      }
      candidate = { kind: 'role', roleId: roleLower };
    } else {
      const explicitPresetId = parsePresetReference(spec);
      if (explicitPresetId !== undefined) {
        const preset = this.agents.getAgentPreset(explicitPresetId);
        if (!preset) {
          const known = this.agents.listAgentPresets().map((p) => p.id).join(', ');
          throw new Error(
            `Unknown agent preset '${explicitPresetId}'.${known ? ` Available presets: ${known}.` : ' Add one via $preset add or $preset save.'}`,
          );
        }
        candidate = { kind: 'preset', presetId: preset.id };
      } else if (!spec.includes(':')) {
        if (isSingleBindingRoleId(lower)) {
          candidate = { kind: 'role', roleId: lower };
        } else {
          const preset = this.agents.getAgentPreset(spec);
          if (!preset) {
            const knownPresets = this.agents.listAgentPresets().map((p) => p.id).join(', ');
            throw new Error(
              `Invalid scenario target '${spec}'. Expected 'role:<id>', 'preset:<id>', or '<native|pi|acp>:<target>[@model]'${knownPresets ? ` (presets: ${knownPresets})` : ''}.`,
            );
          }
          candidate = { kind: 'preset', presetId: preset.id };
        }
      } else {
        const parsed = parseBindingSpec(spec, {
          ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
        });
        candidate = {
          kind: 'binding',
          binding: {
            ...parsed,
            ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          },
        };
      }
    }

    if (options?.scenarioId) {
      const validation = validateScenarioTargetOverride(options.scenarioId, candidate);
      if (!validation.ok) {
        throw new Error(validation.error);
      }
      return validation.target;
    }
    return candidate;
  }

  getScenarioTargets(domain?: Domain): Partial<Record<LlmScenarioId, ScenarioTargetOverride>> {
    const freshDomain = this.resolveFreshDomain(domain);
    const globalTargets = this.getConfig().scenarioTargets ?? {};
    const domainTargets = freshDomain?.policy?.scenarioTargets ?? {};
    return {
      ...globalTargets,
      ...domainTargets,
    };
  }

  getScenarioView(scenario: string | LlmScenarioId, domain?: Domain): ScenarioStatusView {
    const freshDomain = this.resolveFreshDomain(domain);
    const scenarioId = parseLlmScenarioIdStrict(scenario);
    const spec = BUILT_IN_SCENARIO_SPECS[scenarioId];
    const evaluated = this.evaluateScenarioTarget(scenarioId, freshDomain);

    const presetDisallowedInDomain = Boolean(
      freshDomain &&
        evaluated.targetKind === 'preset' &&
        evaluated.preset &&
        !isAgentPresetAllowedInDomain(evaluated.preset, freshDomain.slug),
    );
    if (presetDisallowedInDomain) {
      const bindingLabel = this.getRoleView(evaluated.effectiveRole, freshDomain).effectiveLabel;
      return {
        id: scenarioId,
        spec,
        defaultRole: spec.defaultRole,
        effectiveRole: evaluated.effectiveRole,
        targetKind: 'default',
        bindingLabel,
        overridden: false,
        readonlyRequired: spec.readonlyRequired,
        allowOverride: spec.allowOverride,
      };
    }

    let bindingLabel: string;
    if (evaluated.targetKind === 'preset' && evaluated.preset) {
      bindingLabel = formatBinding(toAgentPresetBinding(evaluated.preset));
    } else if (evaluated.targetKind === 'binding' && evaluated.directBinding) {
      bindingLabel = formatBinding(evaluated.directBinding);
    } else {
      bindingLabel = this.getRoleView(evaluated.effectiveRole, freshDomain).effectiveLabel;
    }

    return {
      id: scenarioId,
      spec,
      defaultRole: spec.defaultRole,
      effectiveRole: evaluated.effectiveRole,
      targetKind: evaluated.targetKind,
      ...(evaluated.targetOverride ? { targetOverride: evaluated.targetOverride } : {}),
      ...(evaluated.overrideRole ? { overrideRole: evaluated.overrideRole } : {}),
      ...(evaluated.presetId ? { presetId: evaluated.presetId } : {}),
      ...(evaluated.presetLabel ? { presetLabel: evaluated.presetLabel } : {}),
      ...(evaluated.presetMissing !== undefined ? { presetMissing: evaluated.presetMissing } : {}),
      ...(evaluated.directBinding ? { directBinding: evaluated.directBinding } : {}),
      bindingLabel,
      overridden: evaluated.overridden,
      readonlyRequired: spec.readonlyRequired,
      allowOverride: spec.allowOverride,
      ...(evaluated.warning ? { warning: evaluated.warning } : {}),
    };
  }

  listScenarios(domain?: Domain): ScenarioStatusView[] {
    return LLM_SCENARIO_IDS.map((scenarioId) => this.getScenarioView(scenarioId, domain));
  }

  getScenarioRole(scenario: string | LlmScenarioId, domain?: Domain): RoleId {
    return this.getScenarioView(scenario, domain).effectiveRole;
  }

  setScenarioTarget(
    scenario: string | LlmScenarioId,
    target: ScenarioTargetOverride,
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): ScenarioStatusView {
    const scenarioId = parseLlmScenarioIdStrict(scenario);
    const spec = BUILT_IN_SCENARIO_SPECS[scenarioId];
    const validation = validateScenarioTargetOverride(scenarioId, target);
    if (!validation.ok) {
      throw new Error(validation.error);
    }

    const scope = this.resolveScope(this.normalizeScopeArg(domainOrOptions));
    const validationDomain = scope.kind === 'domain' ? scope.domain : undefined;

    if (validation.target.kind === 'preset') {
      const preset = this.agents.getAgentPreset(validation.target.presetId);
      if (!preset) {
        const known = this.agents.listAgentPresets().map((p) => p.id).join(', ');
        throw new Error(
          `Agent preset '${validation.target.presetId}' not found.${known ? ` Available presets: ${known}.` : ' Add one via $preset add or $preset save.'}`,
        );
      }
    } else if (validation.target.kind === 'binding') {
      this.validateBindingIfPresent(validation.target.binding, validationDomain);
    }

    if (scope.kind === 'domain') {
      const globalConfig = this.getConfig();
      const hasGlobalOverride =
        Boolean(globalConfig.scenarioTargets?.[scenarioId]) ||
        Boolean(globalConfig.scenarioRoles?.[scenarioId]);

      let targetPatch: ScenarioTargetOverride | null;
      let rolePatch: SingleBindingRoleId | null;
      if (validation.target.kind === 'role') {
        if (validation.target.roleId === spec.defaultRole && !hasGlobalOverride) {
          targetPatch = null;
          rolePatch = null;
        } else {
          targetPatch = validation.target;
          rolePatch = validation.target.roleId;
        }
      } else {
        targetPatch = validation.target;
        rolePatch = null;
      }

      const updated = this.domains.updatePolicy(scope.domain.slug, {
        scenarioTargets: { [scenarioId]: targetPatch },
        scenarioRoles: { [scenarioId]: rolePatch },
      });
      return {
        ...this.getScenarioView(scenarioId, updated),
        scope: formatMutationScope({ kind: 'domain', domain: updated }),
      };
    }

    const config = this.getConfig();
    const nextScenarioTargets: Partial<Record<LlmScenarioId, ScenarioTargetOverride>> = {
      ...(config.scenarioTargets ?? {}),
    };
    const nextScenarioRoles: Partial<Record<LlmScenarioId, SingleBindingRoleId>> = {
      ...(config.scenarioRoles ?? {}),
    };

    if (validation.target.kind === 'role') {
      if (validation.target.roleId === spec.defaultRole) {
        delete nextScenarioTargets[scenarioId];
        delete nextScenarioRoles[scenarioId];
      } else {
        nextScenarioTargets[scenarioId] = validation.target;
        nextScenarioRoles[scenarioId] = validation.target.roleId;
      }
    } else {
      nextScenarioTargets[scenarioId] = validation.target;
      delete nextScenarioRoles[scenarioId];
    }

    this.saveConfig({
      ...config,
      scenarioTargets: nextScenarioTargets,
      scenarioRoles: nextScenarioRoles,
    });
    return { ...this.getScenarioView(scenarioId), scope: 'global' };
  }

  resetScenarioTarget(
    scenario: string | LlmScenarioId,
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): ScenarioStatusView {
    const scenarioId = parseLlmScenarioIdStrict(scenario);
    const scope = this.resolveScope(this.normalizeScopeArg(domainOrOptions));

    if (scope.kind === 'domain') {
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        scenarioTargets: { [scenarioId]: null },
        scenarioRoles: { [scenarioId]: null },
      });
      return {
        ...this.getScenarioView(scenarioId, updated),
        scope: formatMutationScope({ kind: 'domain', domain: updated }),
      };
    }

    const config = this.getConfig();
    const nextScenarioTargets: Partial<Record<LlmScenarioId, ScenarioTargetOverride>> = {
      ...(config.scenarioTargets ?? {}),
    };
    const nextScenarioRoles: Partial<Record<LlmScenarioId, SingleBindingRoleId>> = {
      ...(config.scenarioRoles ?? {}),
    };
    delete nextScenarioTargets[scenarioId];
    delete nextScenarioRoles[scenarioId];
    this.saveConfig({
      ...config,
      scenarioTargets: nextScenarioTargets,
      scenarioRoles: nextScenarioRoles,
    });
    return { ...this.getScenarioView(scenarioId), scope: 'global' };
  }

  resetAllScenarioTargets(
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): ScenarioStatusView[] {
    const scope = this.resolveScope(this.normalizeScopeArg(domainOrOptions));
    if (scope.kind === 'domain') {
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        scenarioTargets: null,
        scenarioRoles: null,
      });
      const scopeLabel = formatMutationScope({ kind: 'domain', domain: updated });
      return this.listScenarios(updated).map((view) => ({ ...view, scope: scopeLabel }));
    }

    const config = this.getConfig();
    this.saveConfig({ ...config, scenarioTargets: {}, scenarioRoles: {} });
    return this.listScenarios().map((view) => ({ ...view, scope: 'global' }));
  }

  setScenarioRole(
    scenario: string | LlmScenarioId,
    roleId: string,
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): ScenarioStatusView {
    const scenarioId = parseLlmScenarioIdStrict(scenario);
    const validation = validateScenarioRoleOverride(scenarioId, roleId);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    return this.setScenarioTarget(
      scenarioId,
      { kind: 'role', roleId: validation.roleId },
      domainOrOptions,
    );
  }

  resetScenarioRole(
    scenario: string | LlmScenarioId,
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): ScenarioStatusView {
    return this.resetScenarioTarget(scenario, domainOrOptions);
  }

  resetAllScenarioRoles(
    domainOrOptions?: Domain | RoleMutationScopeOptions,
  ): ScenarioStatusView[] {
    return this.resetAllScenarioTargets(domainOrOptions);
  }

  resolveScenarioExecution(
    scenario: string | LlmScenarioId,
    options: ResolveScenarioExecutionOptions,
  ): ResolvedScenarioExecution {
    const scenarioId = parseLlmScenarioIdStrict(scenario);
    const spec = BUILT_IN_SCENARIO_SPECS[scenarioId];
    const evaluated = this.evaluateScenarioTarget(scenarioId, options.domain);
    if (evaluated.warning) {
      options.onWarning?.(evaluated.warning);
    }

    const callerPermissionMode: PermissionMode = spec.readonlyRequired
      ? 'readonly'
      : (options.callerPermissionMode ??
          (isReadOnlyRole(evaluated.effectiveRole) ? 'readonly' : 'ask'));

    let scenarioPreferredBinding: AgentBinding | undefined;
    let directCandidates: readonly AgentBinding[] | undefined;
    let activeOverridden = evaluated.overridden;
    let presetUnavailable = evaluated.presetMissing;

    if (evaluated.targetKind === 'preset') {
      if (evaluated.preset) {
        if (!isAgentPresetAllowedInDomain(evaluated.preset, options.domain.slug)) {
          options.onWarning?.(
            `Scenario '${scenarioId}' preset '${evaluated.preset.id}' is not allowed in domain '${options.domain.slug}'; falling back to role '${evaluated.effectiveRole}'.`,
          );
          activeOverridden = false;
          presetUnavailable = true;
        } else {
          const presetBinding = toAgentPresetBinding(evaluated.preset);
          scenarioPreferredBinding = presetBinding;
          directCandidates = [presetBinding];
        }
      } else {
        // Missing preset gracefully falls back to defaultRole execution.
        activeOverridden = false;
      }
    } else if (evaluated.targetKind === 'binding' && evaluated.directBinding) {
      const sanitizedDirect: AgentBinding = spec.readonlyRequired
        ? (({ permissionMode: _ignored, ...rest }) => rest)(evaluated.directBinding)
        : evaluated.directBinding;
      scenarioPreferredBinding = sanitizedDirect;
      directCandidates = [sanitizedDirect];
    }

    const effectivePreferredBinding = options.preferredBinding ?? scenarioPreferredBinding;

    const resolved = this.resolveRoleExecution(evaluated.effectiveRole, {
      domain: options.domain,
      callerPermissionMode,
      ...(options.callerReasoningEffort !== undefined
        ? { callerReasoningEffort: options.callerReasoningEffort }
        : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(effectivePreferredBinding ? { preferredBinding: effectivePreferredBinding } : {}),
      ...(options.sessionBinding ? { sessionBinding: options.sessionBinding } : {}),
    });

    const candidateBindings =
      directCandidates ??
      this.getRoleCandidateBindings(evaluated.effectiveRole, options.domain);

    return {
      ...resolved,
      scenarioId,
      defaultRole: spec.defaultRole,
      targetKind: evaluated.targetKind,
      ...(evaluated.targetOverride ? { targetOverride: evaluated.targetOverride } : {}),
      ...(evaluated.presetId ? { presetId: evaluated.presetId } : {}),
      ...(presetUnavailable !== undefined ? { presetMissing: presetUnavailable } : {}),
      overridden: activeOverridden,
      candidateBindings,
      ...(evaluated.warning ? { warning: evaluated.warning } : {}),
    };
  }
}

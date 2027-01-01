import {
  executeDecisionSlashCommand,
  type DecisionService,
  type DecisionSlashCommandResult,
} from '../app/decision-service.js';
import {
  formatMutationScopeTag,
  type MutationScope,
  type MutationScopeOptions,
} from '../app/mutation-scope.js';
import type { OrcApp } from '../app/orc-app.js';
import {
  getActiveLocale,
  parseLanguagePreference,
  setActiveLocale,
  toggleLocale,
  type LanguagePreference,
  type Locale,
  type ResolvedLocaleInfo,
} from '../domain/i18n.js';
import { parseOutputMode, toggleOutputMode, type OutputMode } from '../domain/output-mode.js';
import {
  formatBinding,
  isMainReasoningEffort,
  normalizeSessionStyle,
  parseDeliveryMode,
  parseReasoningEffortStrict,
  parseSessionStyleStrict,
  stripBindingPermission,
  type DeliveryMode,
  type Domain,
  type MainReasoningEffort,
  type ReasoningEffort,
  type SessionStyle,
  type UiPreferences,
} from '../domain/types.js';

export interface ExtractedScopeFlags {
  readonly tokens: readonly string[];
  readonly rest: string;
  readonly scopeOpts: MutationScopeOptions;
  readonly hasExplicitScope: boolean;
}

/**
 * Extracts optional `--global` and `--domain <slug>` / `-d <slug>` flags from
 * interactive command tokens while preserving all other tokens in order.
 * Rejects combining `--global` with `--domain` / `-d`.
 */
export function extractMutationScopeFromTokens(
  tokens: readonly string[],
): ExtractedScopeFlags {
  const remaining: string[] = [];
  let isGlobal = false;
  let domainSlug: string | undefined;
  let afterDoubleDash = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (afterDoubleDash) {
      remaining.push(tok);
      continue;
    }
    if (tok === '--') {
      afterDoubleDash = true;
      remaining.push(tok);
      continue;
    }
    if (tok === '--global') {
      isGlobal = true;
      continue;
    }
    if (tok === '--domain' || tok === '-d') {
      const next = tokens[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${tok} (expected <domainSlug>).`);
      }
      domainSlug = next.trim();
      i += 1;
      continue;
    }
    if (tok.startsWith('--domain=')) {
      const val = tok.slice('--domain='.length).trim();
      if (!val) {
        throw new Error('Missing value for --domain= (expected <domainSlug>).');
      }
      domainSlug = val;
      continue;
    }
    if (tok.startsWith('-d=')) {
      const val = tok.slice('-d='.length).trim();
      if (!val) {
        throw new Error('Missing value for -d= (expected <domainSlug>).');
      }
      domainSlug = val;
      continue;
    }
    remaining.push(tok);
  }

  if (isGlobal && domainSlug !== undefined) {
    throw new Error('Cannot combine --global with --domain.');
  }

  const scopeOpts: MutationScopeOptions = isGlobal
    ? { global: true }
    : domainSlug !== undefined
      ? { domain: domainSlug }
      : {};

  return {
    tokens: remaining,
    rest: remaining.join(' ').trim(),
    scopeOpts,
    hasExplicitScope: isGlobal || domainSlug !== undefined,
  };
}

export function extractMutationScopeFlags(rest: string): ExtractedScopeFlags {
  const trimmed = rest.trim();
  const tokens = trimmed ? trimmed.split(/\s+/u).filter(Boolean) : [];
  return extractMutationScopeFromTokens(tokens);
}

export interface ResolvedInteractiveScope {
  readonly scope: MutationScope;
  readonly scopeOpts: MutationScopeOptions;
  readonly scopeTag: string;
}

export function resolveInteractiveMutationScope(
  app: Pick<OrcApp, 'resolveMutationScope'>,
  scopeOpts?: MutationScopeOptions,
  activeDomain?: Domain,
): ResolvedInteractiveScope {
  const effectiveOpts: MutationScopeOptions =
    scopeOpts?.global === true
      ? { global: true }
      : scopeOpts?.domain !== undefined
        ? { domain: scopeOpts.domain }
        : activeDomain
          ? { domain: activeDomain }
          : { defaultScope: 'domain' };

  const scope = app.resolveMutationScope(effectiveOpts);
  const normalizedOpts: MutationScopeOptions =
    scope.kind === 'global' ? { global: true } : { domain: scope.domain };
  return {
    scope,
    scopeOpts: normalizedOpts,
    scopeTag: formatMutationScopeTag(scope),
  };
}

export interface ResolvedRegistryScope {
  readonly scopeLabel: string;
  readonly scopeTag: string;
  readonly domains: readonly string[] | undefined;
}

/**
 * Guards registry-style mutations (KB sources, external MCP servers/profiles,
 * lifecycle hooks, skill policies) against implicit global registration.
 * Requires either `--global` or at least one `--domain` / `--domains` entry.
 */
export function resolveRegistryScopeGuard(opts: {
  readonly domains?: readonly string[];
  readonly global?: boolean;
}): ResolvedRegistryScope {
  const normalized = (opts.domains ?? [])
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  const uniqueDomains = [...new Set(normalized)];
  if (opts.global && uniqueDomains.length > 0) {
    throw new Error('Cannot combine --global with --domain/--domains.');
  }
  if (!opts.global && uniqueDomains.length === 0) {
    throw new Error(
      'Refusing to register globally without --global. Pass --domain <slug> to scope to a domain, or --global to expose to all domains.',
    );
  }
  if (opts.global) {
    return { scopeLabel: 'global', scopeTag: '[scope: global]', domains: undefined };
  }
  const joined = uniqueDomains.join(',');
  return {
    scopeLabel: `domain:${joined}`,
    scopeTag: `[scope: domain:${joined}]`,
    domains: uniqueDomains,
  };
}

export interface ScopedDecisionSlashCommandResult extends DecisionSlashCommandResult {
  readonly scope: MutationScope;
  readonly scopeTag: string;
}

/**
 * Wraps `executeDecisionSlashCommand` with `--global` / `--domain <slug>` flag parsing
 * and active-domain default isolation.
 */
export async function executeScopedDecisionSlashCommand(
  app: Pick<OrcApp, 'decisions' | 'store' | 'resolveMutationScope'>,
  rest: string,
  ctx: {
    readonly domain: Domain;
    readonly cwd: string;
  },
): Promise<ScopedDecisionSlashCommandResult> {
  const extracted = extractMutationScopeFlags(rest);
  const resolved = resolveInteractiveMutationScope(app, extracted.scopeOpts, ctx.domain);
  const targetDomain = resolved.scope.kind === 'domain' ? resolved.scope.domain : ctx.domain;

  const scopedDecisions: DecisionService = new Proxy(app.decisions, {
    get(target, prop, receiver) {
      if (prop === 'updateConfig') {
        return (patch: Parameters<DecisionService['updateConfig']>[0]) =>
          target.updateConfig(patch, resolved.scopeOpts);
      }
      if (prop === 'setAgentBinding') {
        return (spec: string) => target.setAgentBinding(spec, resolved.scopeOpts);
      }
      if (prop === 'setScenarioEnabled') {
        return (
          scenario: Parameters<DecisionService['setScenarioEnabled']>[0],
          enabled: boolean,
        ) => target.setScenarioEnabled(scenario, enabled, resolved.scopeOpts);
      }
      if (prop === 'getConfig') {
        return () =>
          resolved.scope.kind === 'domain'
            ? target.getEffectiveConfig(resolved.scope.domain)
            : target.getConfig();
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const res = await executeDecisionSlashCommand(scopedDecisions, app.store, extracted.rest, {
    domainSlug: targetDomain.slug,
    domainId: targetDomain.id,
    cwd: ctx.cwd,
  });

  const title = res.ok && res.mutated ? `${res.title} ${resolved.scopeTag}` : res.title;
  return {
    ...res,
    title,
    scope: resolved.scope,
    scopeTag: resolved.scopeTag,
  };
}

export interface ParsedScenarioSetArgs {
  readonly rawSpec: string;
  readonly effort?: ReasoningEffort;
}

export function parseScenarioSetArgs(tokens: readonly string[]): ParsedScenarioSetArgs {
  let presetOpt: string | undefined;
  let effortRaw: string | undefined;
  let positionalSpec: string | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--preset') {
      const next = tokens[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --preset (expected <presetId>).');
      }
      presetOpt = next;
      i += 1;
    } else if (tok.startsWith('--preset=')) {
      const val = tok.slice('--preset='.length).trim();
      if (!val) {
        throw new Error('Missing value for --preset= (expected <presetId>).');
      }
      presetOpt = val;
    } else if (tok === '--effort') {
      const next = tokens[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(
          'Missing value for --effort (expected off|minimal|low|medium|high|xhigh|max).',
        );
      }
      effortRaw = next;
      i += 1;
    } else if (tok.startsWith('--effort=')) {
      const val = tok.slice('--effort='.length).trim();
      if (!val) {
        throw new Error(
          'Missing value for --effort= (expected off|minimal|low|medium|high|xhigh|max).',
        );
      }
      effortRaw = val;
    } else if (tok.startsWith('-')) {
      throw new Error(
        `Unknown option '${tok}'. Supported options: --preset <id>, --effort <level>.`,
      );
    } else if (!positionalSpec) {
      positionalSpec = tok;
    } else {
      throw new Error(`Unexpected extra argument '${tok}'.`);
    }
  }

  if (presetOpt && positionalSpec) {
    throw new Error('Specify either a positional <spec> or --preset <id>, not both.');
  }
  const rawSpec = presetOpt ? `preset:${presetOpt}` : (positionalSpec ?? '').trim();
  if (!rawSpec) {
    throw new Error(
      'Missing scenario target. Expected <role|preset:<id>|<native|pi|acp>:<target>[@model]> or --preset <id>.',
    );
  }
  const effort = effortRaw !== undefined ? parseReasoningEffortStrict(effortRaw) : undefined;
  return { rawSpec, ...(effort !== undefined ? { effort } : {}) };
}

export type DeliverySettingResult =
  | { readonly kind: 'show'; readonly deliveryMode: DeliveryMode; readonly scopeTag: string }
  | { readonly kind: 'invalid'; readonly raw: string }
  | {
      readonly kind: 'updated';
      readonly deliveryMode: DeliveryMode;
      readonly scope: MutationScope;
      readonly scopeTag: string;
    };

export function applyDeliverySettingCommand(
  app: Pick<
    OrcApp,
    'getUiPreferences' | 'getEffectiveUiPreferences' | 'updateScopedPreferences' | 'resolveMutationScope'
  >,
  rest: string,
  activeDomain?: Domain,
): DeliverySettingResult {
  const extracted = extractMutationScopeFlags(rest);
  const resolved = resolveInteractiveMutationScope(app, extracted.scopeOpts, activeDomain);
  const currentPrefs =
    resolved.scope.kind === 'domain'
      ? app.getEffectiveUiPreferences(resolved.scope.domain)
      : app.getUiPreferences();
  const rawArg = extracted.rest.trim().toLowerCase();
  if (!rawArg || rawArg === 'show' || rawArg === 'status') {
    return {
      kind: 'show',
      deliveryMode: currentPrefs.deliveryMode,
      scopeTag: resolved.scopeTag,
    };
  }
  const parsedMode = parseDeliveryMode(rawArg);
  if (!parsedMode) {
    return { kind: 'invalid', raw: extracted.rest.trim() };
  }
  const updated = app.updateScopedPreferences({ deliveryMode: parsedMode }, resolved.scopeOpts);
  return {
    kind: 'updated',
    deliveryMode: updated.preferences.deliveryMode,
    scope: updated.scope,
    scopeTag: formatMutationScopeTag(updated.scope),
  };
}

export type MainSettingUsage = 'think' | 'style' | 'agent' | 'main';

export type MainSettingResult =
  | { readonly kind: 'empty'; readonly prefs: UiPreferences; readonly scopeTag: string }
  | { readonly kind: 'show'; readonly prefs: UiPreferences; readonly scopeTag: string }
  | { readonly kind: 'usage'; readonly usage: MainSettingUsage }
  | {
      readonly kind: 'think';
      readonly effort: MainReasoningEffort;
      readonly scope: MutationScope;
      readonly scopeTag: string;
    }
  | {
      readonly kind: 'style';
      readonly style: SessionStyle;
      readonly scope: MutationScope;
      readonly scopeOpts: MutationScopeOptions;
      readonly scopeTag: string;
    }
  | { readonly kind: 'agent_inherit'; readonly scope: MutationScope; readonly scopeTag: string }
  | {
      readonly kind: 'agent_binding';
      readonly bindingLabel: string;
      readonly scope: MutationScope;
      readonly scopeTag: string;
    };

export interface ApplyMainSettingOptions {
  readonly allowEffortAlias?: boolean;
  readonly allowStatusAlias?: boolean;
  readonly strictStyleParse?: boolean;
  readonly activeDomain?: Domain;
}

export function applyMainSettingCommand(
  app: Pick<
    OrcApp,
    'getUiPreferences' | 'getEffectiveUiPreferences' | 'updateScopedPreferences' | 'resolveMutationScope'
  > & {
    readonly agents: Pick<OrcApp['agents'], 'resolveBindingOrPresetSpec'>;
  },
  rest: string,
  options?: ApplyMainSettingOptions,
): MainSettingResult {
  const extracted = extractMutationScopeFlags(rest);
  const resolved = resolveInteractiveMutationScope(app, extracted.scopeOpts, options?.activeDomain);
  const readPrefs = (): UiPreferences =>
    resolved.scope.kind === 'domain'
      ? app.getEffectiveUiPreferences(resolved.scope.domain)
      : app.getUiPreferences();

  const tokens = extracted.tokens;
  if (tokens.length === 0) {
    return { kind: 'empty', prefs: readPrefs(), scopeTag: resolved.scopeTag };
  }
  const sub = tokens[0]!.toLowerCase();
  const arg = tokens.slice(1).join(' ').trim();
  if (sub === 'show' || (options?.allowStatusAlias && sub === 'status')) {
    if (options?.allowStatusAlias || !arg) {
      return { kind: 'show', prefs: readPrefs(), scopeTag: resolved.scopeTag };
    }
    return { kind: 'usage', usage: 'main' };
  }
  if (sub === 'think' || (options?.allowEffortAlias && sub === 'effort')) {
    if (!arg || !isMainReasoningEffort(arg.toLowerCase())) {
      return { kind: 'usage', usage: 'think' };
    }
    const effort = arg.toLowerCase() as MainReasoningEffort;
    const updated = app.updateScopedPreferences(
      { mainReasoningEffort: effort },
      resolved.scopeOpts,
    );
    return {
      kind: 'think',
      effort,
      scope: updated.scope,
      scopeTag: formatMutationScopeTag(updated.scope),
    };
  }
  if (sub === 'style') {
    if (!arg) {
      return { kind: 'usage', usage: 'style' };
    }
    const style = options?.strictStyleParse
      ? parseSessionStyleStrict(arg)
      : normalizeSessionStyle(arg);
    if (!style) {
      return { kind: 'usage', usage: 'style' };
    }
    return {
      kind: 'style',
      style,
      scope: resolved.scope,
      scopeOpts: resolved.scopeOpts,
      scopeTag: resolved.scopeTag,
    };
  }
  if (sub === 'agent') {
    if (!arg) {
      return { kind: 'usage', usage: 'agent' };
    }
    if (arg.toLowerCase() === 'inherit' || arg.toLowerCase() === 'clear') {
      const updated = app.updateScopedPreferences({ mainBinding: null }, resolved.scopeOpts);
      return {
        kind: 'agent_inherit',
        scope: updated.scope,
        scopeTag: formatMutationScopeTag(updated.scope),
      };
    }
    const resolvedBinding = app.agents.resolveBindingOrPresetSpec(arg);
    const updated = app.updateScopedPreferences(
      { mainBinding: stripBindingPermission(resolvedBinding.binding) },
      resolved.scopeOpts,
    );
    return {
      kind: 'agent_binding',
      bindingLabel: formatBinding(resolvedBinding.binding),
      scope: updated.scope,
      scopeTag: formatMutationScopeTag(updated.scope),
    };
  }
  return { kind: 'usage', usage: 'main' };
}

export type OutputSettingResult =
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'updated';
      readonly outputMode: OutputMode;
      readonly scope: MutationScope;
      readonly scopeTag: string;
    };

export function applyOutputSettingCommand(
  app: Pick<OrcApp, 'updateScopedPreferences' | 'resolveMutationScope'>,
  currentOutputMode: OutputMode,
  rest: string,
  activeDomain?: Domain,
): OutputSettingResult {
  const extracted = extractMutationScopeFlags(rest);
  const resolved = resolveInteractiveMutationScope(app, extracted.scopeOpts, activeDomain);
  const nextMode = extracted.rest
    ? parseOutputMode(extracted.rest)
    : toggleOutputMode(currentOutputMode);
  if (!nextMode) {
    return { kind: 'invalid' };
  }
  const updated = app.updateScopedPreferences({ outputMode: nextMode }, resolved.scopeOpts);
  return {
    kind: 'updated',
    outputMode: nextMode,
    scope: updated.scope,
    scopeTag: formatMutationScopeTag(updated.scope),
  };
}

export type LanguageSettingResult =
  | { readonly kind: 'show'; readonly info: ResolvedLocaleInfo; readonly scopeTag: string }
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'updated';
      readonly preference: LanguagePreference;
      readonly effectiveLocale: Locale;
      readonly scope: MutationScope;
      readonly scopeTag: string;
    };

export function applyLanguageSettingCommand(
  app: Pick<OrcApp, 'getLocaleInfo' | 'updateScopedPreferences' | 'resolveMutationScope'>,
  rest: string,
  languageOption?: string,
  activeDomain?: Domain,
): LanguageSettingResult {
  const extracted = extractMutationScopeFlags(rest);
  const resolved = resolveInteractiveMutationScope(app, extracted.scopeOpts, activeDomain);
  const arg = extracted.rest.trim();
  const lower = arg.toLowerCase();
  if (!arg || lower === 'show') {
    const info =
      resolved.scope.kind === 'domain'
        ? app.getLocaleInfo(languageOption, resolved.scope.domain)
        : app.getLocaleInfo(languageOption);
    return { kind: 'show', info, scopeTag: resolved.scopeTag };
  }
  const nextPref: LanguagePreference | undefined =
    lower === 'toggle' ? toggleLocale(getActiveLocale()) : parseLanguagePreference(arg);
  if (!nextPref) {
    return { kind: 'invalid' };
  }
  const updated = app.updateScopedPreferences({ language: nextPref }, resolved.scopeOpts);
  const targetDomain = updated.scope.kind === 'domain' ? updated.scope.domain : undefined;
  const effectiveLocale =
    nextPref === 'auto' ? app.getLocaleInfo(languageOption, targetDomain).locale : nextPref;
  if (
    updated.scope.kind === 'global' ||
    !activeDomain ||
    updated.scope.domain.id === activeDomain.id
  ) {
    setActiveLocale(effectiveLocale);
  }
  return {
    kind: 'updated',
    preference: nextPref,
    effectiveLocale,
    scope: updated.scope,
    scopeTag: formatMutationScopeTag(updated.scope),
  };
}

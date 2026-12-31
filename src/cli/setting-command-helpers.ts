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
  type MainReasoningEffort,
  type ReasoningEffort,
  type SessionStyle,
  type UiPreferences,
} from '../domain/types.js';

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
  | { readonly kind: 'show'; readonly deliveryMode: DeliveryMode }
  | { readonly kind: 'invalid'; readonly raw: string }
  | { readonly kind: 'updated'; readonly deliveryMode: DeliveryMode };

export function applyDeliverySettingCommand(
  app: Pick<OrcApp, 'getUiPreferences' | 'updateUiPreferences'>,
  rest: string,
): DeliverySettingResult {
  const currentDelivery = app.getUiPreferences().deliveryMode;
  const rawArg = rest.trim().toLowerCase();
  if (!rawArg || rawArg === 'show' || rawArg === 'status') {
    return { kind: 'show', deliveryMode: currentDelivery };
  }
  const parsedMode = parseDeliveryMode(rawArg);
  if (!parsedMode) {
    return { kind: 'invalid', raw: rest.trim() };
  }
  const updated = app.updateUiPreferences({ deliveryMode: parsedMode });
  return { kind: 'updated', deliveryMode: updated.deliveryMode };
}

export type MainSettingUsage = 'think' | 'style' | 'agent' | 'main';

export type MainSettingResult =
  | { readonly kind: 'empty'; readonly prefs: UiPreferences }
  | { readonly kind: 'show'; readonly prefs: UiPreferences }
  | { readonly kind: 'usage'; readonly usage: MainSettingUsage }
  | { readonly kind: 'think'; readonly effort: MainReasoningEffort }
  | { readonly kind: 'style'; readonly style: SessionStyle }
  | { readonly kind: 'agent_inherit' }
  | { readonly kind: 'agent_binding'; readonly bindingLabel: string };

export interface ApplyMainSettingOptions {
  readonly allowEffortAlias?: boolean;
  readonly allowStatusAlias?: boolean;
  readonly strictStyleParse?: boolean;
}

export function applyMainSettingCommand(
  app: Pick<OrcApp, 'getUiPreferences' | 'updateUiPreferences'> & {
    readonly agents: Pick<OrcApp['agents'], 'resolveBindingOrPresetSpec'>;
  },
  rest: string,
  options?: ApplyMainSettingOptions,
): MainSettingResult {
  const tokens = rest ? rest.split(/\s+/u).filter(Boolean) : [];
  if (tokens.length === 0) {
    return { kind: 'empty', prefs: app.getUiPreferences() };
  }
  const sub = tokens[0]!.toLowerCase();
  const arg = tokens.slice(1).join(' ').trim();
  if (sub === 'show' || (options?.allowStatusAlias && sub === 'status')) {
    if (options?.allowStatusAlias || !arg) {
      return { kind: 'show', prefs: app.getUiPreferences() };
    }
    return { kind: 'usage', usage: 'main' };
  }
  if (sub === 'think' || (options?.allowEffortAlias && sub === 'effort')) {
    if (!arg || !isMainReasoningEffort(arg.toLowerCase())) {
      return { kind: 'usage', usage: 'think' };
    }
    const effort = arg.toLowerCase() as MainReasoningEffort;
    app.updateUiPreferences({ mainReasoningEffort: effort });
    return { kind: 'think', effort };
  }
  if (sub === 'style') {
    if (!arg) {
      return { kind: 'usage', usage: 'style' };
    }
    if (options?.strictStyleParse) {
      return { kind: 'style', style: parseSessionStyleStrict(arg) };
    }
    const style = normalizeSessionStyle(arg);
    if (!style) {
      return { kind: 'usage', usage: 'style' };
    }
    return { kind: 'style', style };
  }
  if (sub === 'agent') {
    if (!arg) {
      return { kind: 'usage', usage: 'agent' };
    }
    if (arg.toLowerCase() === 'inherit' || arg.toLowerCase() === 'clear') {
      app.updateUiPreferences({ mainBinding: undefined });
      return { kind: 'agent_inherit' };
    }
    const resolved = app.agents.resolveBindingOrPresetSpec(arg);
    app.updateUiPreferences({ mainBinding: stripBindingPermission(resolved.binding) });
    return { kind: 'agent_binding', bindingLabel: formatBinding(resolved.binding) };
  }
  return { kind: 'usage', usage: 'main' };
}

export type OutputSettingResult =
  | { readonly kind: 'invalid' }
  | { readonly kind: 'updated'; readonly outputMode: OutputMode };

export function applyOutputSettingCommand(
  app: Pick<OrcApp, 'updateUiPreferences'>,
  currentOutputMode: OutputMode,
  rest: string,
): OutputSettingResult {
  const nextMode = rest ? parseOutputMode(rest) : toggleOutputMode(currentOutputMode);
  if (!nextMode) {
    return { kind: 'invalid' };
  }
  app.updateUiPreferences({ outputMode: nextMode });
  return { kind: 'updated', outputMode: nextMode };
}

export type LanguageSettingResult =
  | { readonly kind: 'show'; readonly info: ResolvedLocaleInfo }
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'updated';
      readonly preference: LanguagePreference;
      readonly effectiveLocale: Locale;
    };

export function applyLanguageSettingCommand(
  app: Pick<OrcApp, 'getLocaleInfo' | 'updateUiPreferences'>,
  rest: string,
  languageOption?: string,
): LanguageSettingResult {
  const arg = rest.trim();
  const lower = arg.toLowerCase();
  if (!arg || lower === 'show') {
    return { kind: 'show', info: app.getLocaleInfo(languageOption) };
  }
  const nextPref: LanguagePreference | undefined =
    lower === 'toggle' ? toggleLocale(getActiveLocale()) : parseLanguagePreference(arg);
  if (!nextPref) {
    return { kind: 'invalid' };
  }
  app.updateUiPreferences({ language: nextPref });
  const effectiveLocale = nextPref === 'auto' ? app.getLocaleInfo().locale : nextPref;
  setActiveLocale(effectiveLocale);
  return { kind: 'updated', preference: nextPref, effectiveLocale };
}

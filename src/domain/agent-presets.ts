import type { HarnessKind } from 'harnix';
import type { AgentBinding, PermissionMode, ReasoningEffort } from './types.js';

export const REASONING_EFFORTS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export interface ReasoningEffortOption {
  readonly value: ReasoningEffort;
  readonly label: string;
  readonly description: string;
}

export const REASONING_EFFORT_OPTIONS: readonly ReasoningEffortOption[] = [
  { value: 'off', label: 'off', description: 'Disable extended reasoning' },
  { value: 'minimal', label: 'minimal', description: 'Minimal reasoning overhead' },
  { value: 'low', label: 'low', description: 'Fast minimal reasoning' },
  { value: 'medium', label: 'medium', description: 'Balanced reasoning' },
  { value: 'high', label: 'high', description: 'Deep reasoning effort' },
  { value: 'xhigh', label: 'xhigh', description: 'Extra-high reasoning effort' },
  { value: 'max', label: 'max', description: 'Maximum reasoning effort' },
];

export interface DynamicEffortChoice {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

/**
 * Builds effort picker choices from model/ACP-advertised options when available,
 * falling back to the full standard 7-level list when no dynamic metadata exists.
 * Always keeps `off` available and preserves any future agent-advertised level (e.g. `max`, `ultra`).
 */
export function buildDynamicEffortOptions(
  advertised?: readonly {
    readonly value: string;
    readonly name?: string;
    readonly description?: string;
  }[],
): readonly DynamicEffortChoice[] {
  if (!advertised || advertised.length === 0) {
    return REASONING_EFFORT_OPTIONS;
  }

  const byStd = new Map<string, ReasoningEffortOption>(
    REASONING_EFFORT_OPTIONS.map((o) => [o.value, o]),
  );
  const out: DynamicEffortChoice[] = [];
  const seen = new Set<string>();

  const pushChoice = (rawValue: string, name?: string, description?: string): void => {
    const cleaned = rawValue.trim().toLowerCase();
    const mapped = cleaned === 'none' ? 'off' : cleaned;
    if (!mapped || seen.has(mapped)) return;
    seen.add(mapped);
    const std = byStd.get(mapped);
    out.push({
      value: mapped,
      label: std?.label ?? mapped,
      description:
        description?.trim() ||
        (name && name.trim().toLowerCase() !== mapped ? `${name.trim()} reasoning effort` : undefined) ||
        std?.description ||
        'Agent-advertised reasoning effort',
    });
  };

  pushChoice('off');
  for (const item of advertised) {
    pushChoice(item.value, item.name, item.description);
  }
  return out.length > 1 ? out : REASONING_EFFORT_OPTIONS;
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

export function normalizeReasoningEffort(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return isReasoningEffort(cleaned) ? cleaned : undefined;
}

export function parseReasoningEffortStrict(raw: string): ReasoningEffort {
  const normalized = normalizeReasoningEffort(raw);
  if (!normalized) {
    throw new Error(
      `Invalid reasoning effort '${raw}'. Expected one of: ${REASONING_EFFORTS.join(', ')}.`,
    );
  }
  return normalized;
}

export interface AgentPreset {
  readonly id: string;
  readonly label?: string;
  /** Agent + optional model binding (permissionMode is always stripped from presets). */
  readonly binding: AgentBinding;
  readonly reasoningEffort: ReasoningEffort;
  readonly description?: string;
  /** Optional domain slug allowlist (lowercase unique slugs; undefined/empty means all domains). */
  readonly domains?: readonly string[];
}

export interface AgentPresetsConfig {
  readonly presets: readonly AgentPreset[];
  readonly activePresetId?: string;
}

export const DEFAULT_AGENT_PRESETS_CONFIG: AgentPresetsConfig = {
  presets: [],
};

export const RESERVED_AGENT_PRESET_IDS: ReadonlySet<string> = new Set([
  'inherit',
  'all',
  'list',
  'ls',
  'add',
  'save',
  'set',
  'use',
  'rm',
  'remove',
  'del',
  'delete',
  'move',
  'mv',
  'next',
  'prev',
  'cycle',
  'clear',
  'reset',
  'help',
  'native',
  'pi',
  'discover',
  'probe',
]);

export function normalizeAgentPresetId(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_.-]{0,39}$/u.test(id)) {
    throw new Error(
      `Invalid preset id '${raw}'. Use 1-40 lowercase letters, digits, '-', '_' or '.' (e.g. codex-high, fast).`,
    );
  }
  if (RESERVED_AGENT_PRESET_IDS.has(id)) {
    throw new Error(`Preset id '${id}' is reserved. Choose a different name.`);
  }
  return id;
}

export function parsePresetReference(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('preset:')) return undefined;
  const name = trimmed.slice(7).trim().toLowerCase();
  return name.length > 0 ? name : undefined;
}

export function stripBindingPermission(binding: AgentBinding): AgentBinding {
  const harnessKind = binding.harnessKind;
  const providerId =
    harnessKind !== 'acp' && binding.providerId?.trim() ? binding.providerId.trim() : undefined;
  const acpAgentId =
    harnessKind === 'acp' && binding.acpAgentId?.trim() ? binding.acpAgentId.trim() : undefined;
  const model = binding.model?.trim() ? binding.model.trim() : undefined;
  return {
    harnessKind,
    ...(providerId ? { providerId } : {}),
    ...(acpAgentId ? { acpAgentId } : {}),
    ...(model ? { model } : {}),
  };
}

export function toAgentPresetBinding(
  preset: AgentPreset,
  options?: { readonly permissionMode?: PermissionMode },
): AgentBinding {
  return {
    ...stripBindingPermission(preset.binding),
    reasoningEffort: preset.reasoningEffort,
    ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
  };
}

export function formatAgentPresetSpec(preset: AgentPreset): string {
  const target =
    preset.binding.harnessKind === 'acp'
      ? preset.binding.acpAgentId ?? 'default'
      : preset.binding.providerId ?? 'default';
  const modelPart = preset.binding.model ? `@${preset.binding.model}` : '';
  return `${preset.binding.harnessKind}:${target}${modelPart} · think:${preset.reasoningEffort}`;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function sanitizePresetBinding(raw: unknown): AgentBinding | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const harnessKind = raw['harnessKind'];
  if (harnessKind !== 'native' && harnessKind !== 'pi' && harnessKind !== 'acp') {
    return undefined;
  }
  const providerId =
    harnessKind !== 'acp' && typeof raw['providerId'] === 'string' && raw['providerId'].trim()
      ? raw['providerId'].trim()
      : undefined;
  const acpAgentId =
    harnessKind === 'acp' && typeof raw['acpAgentId'] === 'string' && raw['acpAgentId'].trim()
      ? raw['acpAgentId'].trim()
      : undefined;
  if (harnessKind === 'acp' && !acpAgentId) return undefined;
  if (harnessKind !== 'acp' && !providerId) return undefined;
  const model =
    typeof raw['model'] === 'string' && raw['model'].trim() ? raw['model'].trim() : undefined;
  return {
    harnessKind,
    ...(providerId ? { providerId } : {}),
    ...(acpAgentId ? { acpAgentId } : {}),
    ...(model ? { model } : {}),
  };
}

export function normalizeAgentPresetDomains(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

export function isAgentPresetAllowedInDomain(
  preset: Pick<AgentPreset, 'domains'>,
  domainSlug?: string,
): boolean {
  if (!preset.domains || preset.domains.length === 0) return true;
  const target = domainSlug?.trim().toLowerCase();
  if (!target) return true;
  return preset.domains.some((d) => d.trim().toLowerCase() === target);
}

export function filterAgentPresetsForDomain(
  presets: readonly AgentPreset[],
  domainSlug?: string,
): readonly AgentPreset[] {
  return presets.filter((preset) => isAgentPresetAllowedInDomain(preset, domainSlug));
}

export function normalizeAgentPresetsConfig(raw: unknown): AgentPresetsConfig {
  if (!isPlainRecord(raw)) return DEFAULT_AGENT_PRESETS_CONFIG;
  const rawList = Array.isArray(raw['presets']) ? raw['presets'] : [];
  const presets: AgentPreset[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (!isPlainRecord(item)) continue;
    const rawId = typeof item['id'] === 'string' ? item['id'].trim().toLowerCase() : '';
    if (!rawId || !/^[a-z0-9][a-z0-9_.-]{0,39}$/u.test(rawId) || RESERVED_AGENT_PRESET_IDS.has(rawId)) {
      continue;
    }
    if (seen.has(rawId)) continue;
    const binding = sanitizePresetBinding(item['binding']);
    if (!binding) continue;
    const reasoningEffort =
      normalizeReasoningEffort(item['reasoningEffort']) ??
      normalizeReasoningEffort(isPlainRecord(item['binding']) ? item['binding']['reasoningEffort'] : undefined) ??
      'medium';
    const label =
      typeof item['label'] === 'string' && item['label'].trim() ? item['label'].trim() : undefined;
    const description =
      typeof item['description'] === 'string' && item['description'].trim()
        ? item['description'].trim()
        : undefined;
    const domains = normalizeAgentPresetDomains(item['domains']);
    seen.add(rawId);
    presets.push({
      id: rawId,
      ...(label ? { label } : {}),
      binding,
      reasoningEffort,
      ...(description ? { description } : {}),
      ...(domains ? { domains } : {}),
    });
  }

  const rawActive =
    typeof raw['activePresetId'] === 'string' ? raw['activePresetId'].trim().toLowerCase() : undefined;
  const activePresetId = rawActive && seen.has(rawActive) ? rawActive : undefined;

  return {
    presets,
    ...(activePresetId ? { activePresetId } : {}),
  };
}

export interface ActiveAgentStateForPresetMatch {
  readonly harnessKind?: HarnessKind;
  readonly providerId?: string;
  readonly acpAgentId?: string;
  readonly model?: string;
  readonly effectiveModel?: string;
  readonly reasoningEffort?: ReasoningEffort;
}

export function doesBindingMatchPreset(
  preset: AgentPreset,
  active: ActiveAgentStateForPresetMatch,
): boolean {
  if (!active.harnessKind || preset.binding.harnessKind !== active.harnessKind) return false;
  if (preset.binding.harnessKind === 'acp') {
    if (preset.binding.acpAgentId !== active.acpAgentId) return false;
    if (preset.binding.model) {
      const activeModel = active.model ?? active.effectiveModel;
      if (preset.binding.model !== activeModel) return false;
    } else if (active.model) {
      // Preset specifies ACP default (no explicit model), while user explicitly pinned a model
      return false;
    }
  } else {
    if (preset.binding.providerId !== active.providerId) return false;
    const activeModel = active.model ?? active.effectiveModel;
    if (preset.binding.model && preset.binding.model !== activeModel) return false;
  }
  if (active.reasoningEffort !== undefined && preset.reasoningEffort !== active.reasoningEffort) {
    return false;
  }
  return true;
}

export function findMatchingAgentPreset(
  presets: readonly AgentPreset[],
  active: ActiveAgentStateForPresetMatch,
  preferredId?: string,
): AgentPreset | undefined {
  if (preferredId) {
    const preferred = presets.find((p) => p.id === preferredId);
    if (preferred && doesBindingMatchPreset(preferred, active)) {
      return preferred;
    }
  }
  return presets.find((p) => doesBindingMatchPreset(p, active));
}

export function getNextAgentPreset(
  presets: readonly AgentPreset[],
  currentPresetId?: string,
  direction: 1 | -1 = 1,
): AgentPreset | undefined {
  if (presets.length === 0) return undefined;
  if (!currentPresetId) {
    return direction === 1 ? presets[0] : presets[presets.length - 1];
  }
  const idx = presets.findIndex((p) => p.id === currentPresetId);
  if (idx < 0) {
    return direction === 1 ? presets[0] : presets[presets.length - 1];
  }
  const nextIdx = (idx + direction + presets.length) % presets.length;
  return presets[nextIdx];
}

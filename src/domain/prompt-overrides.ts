import { ROLE_IDS, isRoleId, type RoleId } from './roles.js';
import { LLM_SCENARIO_IDS, isLlmScenarioId, type LlmScenarioId } from './scenarios.js';

export const PROMPT_OVERRIDES_SETTING_KEY = 'prompt_overrides';

export const PROMPT_OVERRIDE_MODES = ['append', 'prepend', 'replace'] as const;
export type PromptOverrideMode = (typeof PROMPT_OVERRIDE_MODES)[number];
export const DEFAULT_PROMPT_OVERRIDE_MODE: PromptOverrideMode = 'append';

export const COUNCIL_PROMPT_TARGETS = ['seat', 'master'] as const;
export type CouncilPromptTarget = (typeof COUNCIL_PROMPT_TARGETS)[number];

export const MAX_PROMPT_OVERRIDE_CHARS = 32_000;

export type PromptTargetKey =
  | `scenario:${LlmScenarioId}`
  | `role:${RoleId}`
  | `council:${CouncilPromptTarget}`
  | 'plan';

export type ParsedPromptTarget =
  | {
      readonly kind: 'scenario';
      readonly scenarioId: LlmScenarioId;
      readonly key: `scenario:${LlmScenarioId}`;
    }
  | {
      readonly kind: 'role';
      readonly roleId: RoleId;
      readonly key: `role:${RoleId}`;
    }
  | {
      readonly kind: 'council';
      readonly councilTarget: CouncilPromptTarget;
      readonly key: `council:${CouncilPromptTarget}`;
    }
  | {
      readonly kind: 'plan';
      readonly key: 'plan';
    };

export interface PromptOverride {
  readonly mode?: PromptOverrideMode;
  readonly content: string;
  readonly updatedAt?: string;
}

export interface CouncilPromptOverrideMap {
  readonly seat?: PromptOverride;
  readonly master?: PromptOverride;
}

export interface PromptOverrideMap {
  readonly scenarios?: Readonly<Partial<Record<LlmScenarioId, PromptOverride>>>;
  readonly roles?: Readonly<Partial<Record<RoleId, PromptOverride>>>;
  readonly council?: CouncilPromptOverrideMap;
  readonly plan?: PromptOverride;
}

export interface CouncilPromptOverrideMapPatch {
  readonly seat?: PromptOverride | null;
  readonly master?: PromptOverride | null;
}

export interface PromptOverrideMapPatch {
  readonly scenarios?: Readonly<Partial<Record<LlmScenarioId, PromptOverride | null>>> | null;
  readonly roles?: Readonly<Partial<Record<RoleId, PromptOverride | null>>> | null;
  readonly council?: CouncilPromptOverrideMapPatch | null;
  readonly plan?: PromptOverride | null;
}

export interface PromptOverrideMapEntry {
  readonly target: PromptTargetKey;
  readonly parsedTarget: ParsedPromptTarget;
  readonly override: PromptOverride;
}

export interface ComposePromptWithOverridesInput {
  readonly basePrompt: string;
  readonly safetyTail?: string;
  readonly globalOverride?: PromptOverride;
  readonly domainOverride?: PromptOverride;
  readonly heading?: string;
  readonly globalHeading?: string;
  readonly domainHeading?: string;
}

export const ALL_PROMPT_TARGET_KEYS: readonly PromptTargetKey[] = [
  ...LLM_SCENARIO_IDS.map((id): PromptTargetKey => `scenario:${id}`),
  ...ROLE_IDS.map((id): PromptTargetKey => `role:${id}`),
  ...COUNCIL_PROMPT_TARGETS.map((id): PromptTargetKey => `council:${id}`),
  'plan',
];

const ALLOWED_OVERRIDE_KEYS = new Set(['mode', 'content', 'updatedAt']);
const ALLOWED_MAP_KEYS = new Set(['scenarios', 'roles', 'council', 'plan']);
const ALLOWED_COUNCIL_KEYS = new Set<string>(COUNCIL_PROMPT_TARGETS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown prompt override field '${prefix ? `${prefix}.${key}` : key}'.`);
    }
  }
}

export function isPromptOverrideMode(value: unknown): value is PromptOverrideMode {
  return (
    typeof value === 'string' && (PROMPT_OVERRIDE_MODES as readonly string[]).includes(value)
  );
}

export function parsePromptOverrideMode(raw: unknown): PromptOverrideMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return isPromptOverrideMode(cleaned) ? cleaned : undefined;
}

export function parsePromptOverrideModeStrict(raw: string): PromptOverrideMode {
  const parsed = parsePromptOverrideMode(raw);
  if (!parsed) {
    throw new Error(
      `Invalid prompt override mode '${raw}'. Expected one of: ${PROMPT_OVERRIDE_MODES.join(', ')}.`,
    );
  }
  return parsed;
}

export function isCouncilPromptTarget(value: unknown): value is CouncilPromptTarget {
  return (
    typeof value === 'string' && (COUNCIL_PROMPT_TARGETS as readonly string[]).includes(value)
  );
}

export function parsePromptTarget(raw: unknown): ParsedPromptTarget | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;

  if (trimmed === 'plan') {
    return { kind: 'plan', key: 'plan' };
  }

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return undefined;

  const prefix = trimmed.slice(0, colonIdx).trim();
  const rest = trimmed.slice(colonIdx + 1).trim();
  if (!rest) return undefined;

  if (prefix === 'scenario') {
    const scenarioId = rest.replace(/-/gu, '_');
    if (!isLlmScenarioId(scenarioId)) return undefined;
    return {
      kind: 'scenario',
      scenarioId,
      key: `scenario:${scenarioId}`,
    };
  }

  if (prefix === 'role') {
    const roleId = rest.replace(/^@/u, '');
    if (!isRoleId(roleId)) return undefined;
    return {
      kind: 'role',
      roleId,
      key: `role:${roleId}`,
    };
  }

  if (prefix === 'council') {
    if (!isCouncilPromptTarget(rest)) return undefined;
    return {
      kind: 'council',
      councilTarget: rest,
      key: `council:${rest}`,
    };
  }

  return undefined;
}

export function parsePromptTargetStrict(raw: string): ParsedPromptTarget {
  const parsed = parsePromptTarget(raw);
  if (!parsed) {
    throw new Error(
      `Invalid prompt target '${raw}'. Expected 'scenario:<id>', 'role:<id>', 'council:seat', 'council:master', or 'plan'.`,
    );
  }
  return parsed;
}

export function isPromptTargetKey(value: unknown): value is PromptTargetKey {
  if (typeof value !== 'string') return false;
  const parsed = parsePromptTarget(value);
  return parsed !== undefined && parsed.key === value;
}

export function formatPromptTarget(target: ParsedPromptTarget | PromptTargetKey): PromptTargetKey {
  return typeof target === 'string' ? parsePromptTargetStrict(target).key : target.key;
}

function resolveTarget(target: PromptTargetKey | ParsedPromptTarget | string): ParsedPromptTarget {
  return typeof target === 'string' ? parsePromptTargetStrict(target) : target;
}

/**
 * Lenient normalizer for persisted PromptOverride values.
 * Drops empty/whitespace-only entries and defaults invalid/missing modes to `'append'`.
 */
export function normalizePromptOverride(raw: unknown): PromptOverride | undefined {
  if (typeof raw === 'string') {
    const content = raw.trim().slice(0, MAX_PROMPT_OVERRIDE_CHARS);
    return content ? { mode: DEFAULT_PROMPT_OVERRIDE_MODE, content } : undefined;
  }
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw['content'] !== 'string') return undefined;
  const content = raw['content'].trim().slice(0, MAX_PROMPT_OVERRIDE_CHARS);
  if (!content) return undefined;

  const mode = parsePromptOverrideMode(raw['mode']) ?? DEFAULT_PROMPT_OVERRIDE_MODE;
  const updatedAt =
    typeof raw['updatedAt'] === 'string' && raw['updatedAt'].trim()
      ? raw['updatedAt'].trim()
      : undefined;

  return {
    mode,
    content,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/**
 * Strict validator for CLI/API/service writes of a single PromptOverride.
 * Trims content and drops empty/whitespace-only entries (returns `undefined`).
 */
export function validatePromptOverride(
  raw: unknown,
  fieldPath = 'promptOverride',
): PromptOverride | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid '${fieldPath}': expected an object with 'content' and optional 'mode'.`);
  }
  assertAllowedKeys(raw, ALLOWED_OVERRIDE_KEYS, fieldPath);

  if (typeof raw['content'] !== 'string') {
    throw new Error(`Invalid '${fieldPath}.content': expected a string.`);
  }
  const content = raw['content'].trim();
  if (!content) {
    return undefined;
  }
  if (content.length > MAX_PROMPT_OVERRIDE_CHARS) {
    throw new Error(
      `Invalid '${fieldPath}.content': exceeds maximum length of ${MAX_PROMPT_OVERRIDE_CHARS} characters.`,
    );
  }

  let mode: PromptOverrideMode = DEFAULT_PROMPT_OVERRIDE_MODE;
  if (raw['mode'] !== undefined) {
    if (typeof raw['mode'] !== 'string') {
      throw new Error(
        `Invalid '${fieldPath}.mode': expected one of ${PROMPT_OVERRIDE_MODES.join(', ')}.`,
      );
    }
    mode = parsePromptOverrideModeStrict(raw['mode']);
  }

  let updatedAt: string | undefined;
  if (raw['updatedAt'] !== undefined) {
    if (typeof raw['updatedAt'] !== 'string') {
      throw new Error(`Invalid '${fieldPath}.updatedAt': expected an ISO timestamp string.`);
    }
    const trimmed = raw['updatedAt'].trim();
    if (trimmed) {
      updatedAt = trimmed;
    }
  }

  return {
    mode,
    content,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function isEmptyPromptOverrideMap(map: PromptOverrideMap | undefined): boolean {
  if (!map) return true;
  const hasScenarios = map.scenarios !== undefined && Object.keys(map.scenarios).length > 0;
  const hasRoles = map.roles !== undefined && Object.keys(map.roles).length > 0;
  const hasCouncil = map.council !== undefined && Object.keys(map.council).length > 0;
  const hasPlan = map.plan !== undefined && map.plan.content.trim().length > 0;
  return !hasScenarios && !hasRoles && !hasCouncil && !hasPlan;
}

export function countPromptOverrides(map: PromptOverrideMap | undefined): number {
  if (!map) return 0;
  let count = 0;
  if (map.scenarios) count += Object.keys(map.scenarios).length;
  if (map.roles) count += Object.keys(map.roles).length;
  if (map.council?.seat) count += 1;
  if (map.council?.master) count += 1;
  if (map.plan) count += 1;
  return count;
}

/**
 * Lenient normalizer for persisted PromptOverrideMap JSON.
 * Drops unknown keys and empty entries; returns `undefined` when no overrides remain.
 */
export function normalizePromptOverrideMap(raw: unknown): PromptOverrideMap | undefined {
  if (!isPlainRecord(raw)) return undefined;

  let scenarios: Partial<Record<LlmScenarioId, PromptOverride>> | undefined;
  if (isPlainRecord(raw['scenarios'])) {
    const next: Partial<Record<LlmScenarioId, PromptOverride>> = {};
    for (const scenarioId of LLM_SCENARIO_IDS) {
      const normalized = normalizePromptOverride(raw['scenarios'][scenarioId]);
      if (normalized) {
        next[scenarioId] = normalized;
      }
    }
    if (Object.keys(next).length > 0) {
      scenarios = next;
    }
  }

  let roles: Partial<Record<RoleId, PromptOverride>> | undefined;
  if (isPlainRecord(raw['roles'])) {
    const next: Partial<Record<RoleId, PromptOverride>> = {};
    for (const roleId of ROLE_IDS) {
      const normalized = normalizePromptOverride(raw['roles'][roleId]);
      if (normalized) {
        next[roleId] = normalized;
      }
    }
    if (Object.keys(next).length > 0) {
      roles = next;
    }
  }

  let council: CouncilPromptOverrideMap | undefined;
  if (isPlainRecord(raw['council'])) {
    const seat = normalizePromptOverride(raw['council']['seat']);
    const master = normalizePromptOverride(raw['council']['master']);
    if (seat || master) {
      council = {
        ...(seat ? { seat } : {}),
        ...(master ? { master } : {}),
      };
    }
  }

  const plan = normalizePromptOverride(raw['plan']);

  const normalized: PromptOverrideMap = {
    ...(scenarios ? { scenarios } : {}),
    ...(roles ? { roles } : {}),
    ...(council ? { council } : {}),
    ...(plan ? { plan } : {}),
  };

  return isEmptyPromptOverrideMap(normalized) ? undefined : normalized;
}

/**
 * Strict validator for CLI/API/service writes of PromptOverrideMap.
 * Rejects unknown sections/targets and invalid overrides; drops empty entries; returns `undefined` when empty.
 */
export function validatePromptOverrideMap(
  raw: unknown,
  fieldPath = 'prompts',
): PromptOverrideMap | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid '${fieldPath}': expected a JSON object.`);
  }
  assertAllowedKeys(raw, ALLOWED_MAP_KEYS, fieldPath);

  let scenarios: Partial<Record<LlmScenarioId, PromptOverride>> | undefined;
  if (raw['scenarios'] !== undefined && raw['scenarios'] !== null) {
    if (!isPlainRecord(raw['scenarios'])) {
      throw new Error(`Invalid '${fieldPath}.scenarios': expected an object.`);
    }
    const next: Partial<Record<LlmScenarioId, PromptOverride>> = {};
    for (const [key, value] of Object.entries(raw['scenarios'])) {
      const normalizedKey = key.trim().toLowerCase().replace(/-/gu, '_');
      if (!isLlmScenarioId(normalizedKey)) {
        throw new Error(
          `Unknown scenario prompt target '${fieldPath}.scenarios.${key}'. Expected one of: ${LLM_SCENARIO_IDS.join(', ')}.`,
        );
      }
      const validated = validatePromptOverride(value, `${fieldPath}.scenarios.${normalizedKey}`);
      if (validated) {
        next[normalizedKey] = validated;
      }
    }
    if (Object.keys(next).length > 0) {
      scenarios = next;
    }
  }

  let roles: Partial<Record<RoleId, PromptOverride>> | undefined;
  if (raw['roles'] !== undefined && raw['roles'] !== null) {
    if (!isPlainRecord(raw['roles'])) {
      throw new Error(`Invalid '${fieldPath}.roles': expected an object.`);
    }
    const next: Partial<Record<RoleId, PromptOverride>> = {};
    for (const [key, value] of Object.entries(raw['roles'])) {
      const normalizedKey = key.trim().toLowerCase().replace(/^@/u, '');
      if (!isRoleId(normalizedKey)) {
        throw new Error(
          `Unknown role prompt target '${fieldPath}.roles.${key}'. Expected one of: ${ROLE_IDS.join(', ')}.`,
        );
      }
      const validated = validatePromptOverride(value, `${fieldPath}.roles.${normalizedKey}`);
      if (validated) {
        next[normalizedKey] = validated;
      }
    }
    if (Object.keys(next).length > 0) {
      roles = next;
    }
  }

  let council: CouncilPromptOverrideMap | undefined;
  if (raw['council'] !== undefined && raw['council'] !== null) {
    if (!isPlainRecord(raw['council'])) {
      throw new Error(`Invalid '${fieldPath}.council': expected an object.`);
    }
    assertAllowedKeys(raw['council'], ALLOWED_COUNCIL_KEYS, `${fieldPath}.council`);
    const seat = validatePromptOverride(raw['council']['seat'], `${fieldPath}.council.seat`);
    const master = validatePromptOverride(raw['council']['master'], `${fieldPath}.council.master`);
    if (seat || master) {
      council = {
        ...(seat ? { seat } : {}),
        ...(master ? { master } : {}),
      };
    }
  }

  const plan =
    raw['plan'] !== undefined && raw['plan'] !== null
      ? validatePromptOverride(raw['plan'], `${fieldPath}.plan`)
      : undefined;

  const validated: PromptOverrideMap = {
    ...(scenarios ? { scenarios } : {}),
    ...(roles ? { roles } : {}),
    ...(council ? { council } : {}),
    ...(plan ? { plan } : {}),
  };

  return isEmptyPromptOverrideMap(validated) ? undefined : validated;
}

/**
 * Deep-merges a sparse PromptOverrideMapPatch onto an existing PromptOverrideMap by target key.
 * Setting the map, a section, or an individual target to `null` removes that override.
 */
export function mergePromptOverrideMaps(
  base: PromptOverrideMap | undefined,
  patch: PromptOverrideMapPatch | null | undefined,
  fieldPath = 'prompts',
): PromptOverrideMap | undefined {
  if (patch === null) return undefined;
  if (patch === undefined) return normalizePromptOverrideMap(base);

  const mergeRecordSection = <K extends string>(
    baseSection: Readonly<Partial<Record<K, PromptOverride>>> | undefined,
    patchSection: Readonly<Partial<Record<K, PromptOverride | null>>> | null | undefined,
  ): Record<string, unknown> | undefined => {
    if (patchSection === null) return undefined;
    if (patchSection === undefined) {
      return baseSection ? { ...baseSection } : undefined;
    }
    const next: Record<string, unknown> = { ...(baseSection ?? {}) };
    for (const [key, value] of Object.entries(patchSection)) {
      if (value === null) {
        delete next[key];
      } else if (value !== undefined) {
        next[key] = value;
      }
    }
    return Object.keys(next).length > 0 ? next : undefined;
  };

  const merged: Record<string, unknown> = {};
  const nextScenarios = mergeRecordSection(base?.scenarios, patch.scenarios);
  if (nextScenarios) merged['scenarios'] = nextScenarios;

  const nextRoles = mergeRecordSection(base?.roles, patch.roles);
  if (nextRoles) merged['roles'] = nextRoles;

  const nextCouncil = mergeRecordSection(
    base?.council as Readonly<Partial<Record<CouncilPromptTarget, PromptOverride>>> | undefined,
    patch.council as Readonly<Partial<Record<CouncilPromptTarget, PromptOverride | null>>> | null | undefined,
  );
  if (nextCouncil) merged['council'] = nextCouncil;

  if (patch.plan === null) {
    // cleared
  } else if (patch.plan !== undefined) {
    merged['plan'] = patch.plan;
  } else if (base?.plan !== undefined) {
    merged['plan'] = base.plan;
  }

  return validatePromptOverrideMap(merged, fieldPath);
}

export function getPromptOverrideFromMap(
  map: PromptOverrideMap | undefined,
  target: PromptTargetKey | ParsedPromptTarget | string,
): PromptOverride | undefined {
  if (!map) return undefined;
  const parsed = resolveTarget(target);
  switch (parsed.kind) {
    case 'scenario':
      return map.scenarios?.[parsed.scenarioId];
    case 'role':
      return map.roles?.[parsed.roleId];
    case 'council':
      return map.council?.[parsed.councilTarget];
    case 'plan':
      return map.plan;
  }
}

export function buildPromptOverrideTargetPatch(
  target: PromptTargetKey | ParsedPromptTarget | string,
  override: PromptOverride | null,
): PromptOverrideMapPatch {
  const parsed = resolveTarget(target);
  switch (parsed.kind) {
    case 'scenario':
      return { scenarios: { [parsed.scenarioId]: override } };
    case 'role':
      return { roles: { [parsed.roleId]: override } };
    case 'council':
      return { council: { [parsed.councilTarget]: override } };
    case 'plan':
      return { plan: override };
  }
}

export function setPromptOverrideInMap(
  map: PromptOverrideMap | undefined,
  target: PromptTargetKey | ParsedPromptTarget | string,
  override: PromptOverride,
): PromptOverrideMap | undefined {
  return mergePromptOverrideMaps(map, buildPromptOverrideTargetPatch(target, override));
}

export function unsetPromptOverrideInMap(
  map: PromptOverrideMap | undefined,
  target: PromptTargetKey | ParsedPromptTarget | string,
): PromptOverrideMap | undefined {
  return mergePromptOverrideMaps(map, buildPromptOverrideTargetPatch(target, null));
}

export function listPromptOverrideMapEntries(
  map: PromptOverrideMap | undefined,
): readonly PromptOverrideMapEntry[] {
  if (!map) return [];
  const entries: PromptOverrideMapEntry[] = [];
  for (const scenarioId of LLM_SCENARIO_IDS) {
    const override = map.scenarios?.[scenarioId];
    if (override) {
      const parsedTarget: ParsedPromptTarget = {
        kind: 'scenario',
        scenarioId,
        key: `scenario:${scenarioId}`,
      };
      entries.push({ target: parsedTarget.key, parsedTarget, override });
    }
  }
  for (const roleId of ROLE_IDS) {
    const override = map.roles?.[roleId];
    if (override) {
      const parsedTarget: ParsedPromptTarget = {
        kind: 'role',
        roleId,
        key: `role:${roleId}`,
      };
      entries.push({ target: parsedTarget.key, parsedTarget, override });
    }
  }
  for (const councilTarget of COUNCIL_PROMPT_TARGETS) {
    const override = map.council?.[councilTarget];
    if (override) {
      const parsedTarget: ParsedPromptTarget = {
        kind: 'council',
        councilTarget,
        key: `council:${councilTarget}`,
      };
      entries.push({ target: parsedTarget.key, parsedTarget, override });
    }
  }
  if (map.plan) {
    const parsedTarget: ParsedPromptTarget = { kind: 'plan', key: 'plan' };
    entries.push({ target: 'plan', parsedTarget, override: map.plan });
  }
  return entries;
}

function joinPromptBlocks(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  return `${left}\n\n${right}`;
}

function formatOverrideBlock(content: string, heading?: string): string {
  const trimmedContent = content.trim();
  const trimmedHeading = heading?.trim();
  if (!trimmedHeading) return trimmedContent;
  return `${trimmedHeading}\n${trimmedContent}`;
}

function applySingleOverride(
  currentBody: string,
  override: PromptOverride | undefined,
  heading?: string,
): string {
  if (!override) return currentBody;
  const content = override.content.trim();
  if (!content) return currentBody;

  const mode = override.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE;
  if (mode === 'replace') {
    return content;
  }
  const block = formatOverrideBlock(content, heading);
  if (mode === 'prepend') {
    return joinPromptBlocks(block, currentBody);
  }
  return joinPromptBlocks(currentBody, block);
}

/**
 * Pure layered prompt composer.
 *
 * Precedence: built-in `basePrompt` -> `globalOverride` -> `domainOverride`.
 * - `append` (default): appends override after the current prompt.
 * - `prepend`: prepends override before the current prompt.
 * - `replace`: replaces the accumulated prompt body up to that layer.
 *   - If `domainOverride` uses `replace`, it replaces `basePrompt + globalOverride`.
 *   - If `globalOverride` uses `replace` and `domainOverride` uses `append`/`prepend`,
 *     `domainOverride` layers onto `globalOverride`'s replaced text.
 * - **Safety invariant**: When `safetyTail` is provided, it is ALWAYS appended at the end,
 *   even when `mode === 'replace'`, so user custom prompts can never break machine-parsed
 *   output schemas or readonly guardrails.
 */
export function composePromptWithOverrides(input: ComposePromptWithOverridesInput): string {
  let body = input.basePrompt.trim();

  body = applySingleOverride(body, input.globalOverride, input.globalHeading ?? input.heading);
  body = applySingleOverride(body, input.domainOverride, input.domainHeading ?? input.heading);

  const tail = input.safetyTail?.trim();
  if (tail) {
    body = joinPromptBlocks(body, tail);
  }

  return body;
}

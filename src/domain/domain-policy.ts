import {
  countPromptOverrides,
  isEmptyPromptOverrideMap,
  mergePromptOverrideMaps,
  normalizePromptOverrideMap,
  validatePromptOverrideMap,
  type PromptOverrideMap,
  type PromptOverrideMapPatch,
} from './prompt-overrides.js';
import type { PermissionMode } from './types.js';

export const DOMAIN_DELIVERY_MODES = [
  'confirm_all',
  'auto_local_confirm_remote',
  'auto_all',
  'mr_required',
] as const;
export type DomainDeliveryMode = (typeof DOMAIN_DELIVERY_MODES)[number];

export const DOMAIN_MERGE_STRATEGIES = ['direct_merge', 'mr_only', 'squash_mr'] as const;
export type DomainMergeStrategy = (typeof DOMAIN_MERGE_STRATEGIES)[number];

export const DOMAIN_DANGER_GUARD_MODES = ['strict', 'standard', 'off'] as const;
export type DomainDangerGuardMode = (typeof DOMAIN_DANGER_GUARD_MODES)[number];

const DOMAIN_PERMISSION_MODES = ['readonly', 'ask', 'auto'] as const;
const MAX_RELEASE_STAGES = 32;
const MAX_STAGE_NAME_CHARS = 64;
const MAX_GUIDELINES_CHARS = 4_000;
const REVIEW_ENGINE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/u;

const ALLOWED_POLICY_KEYS = new Set([
  'delivery',
  'safety',
  'review',
  'postCompletion',
  'guidelines',
  'prompts',
]);
const ALLOWED_DELIVERY_KEYS = new Set([
  'mode',
  'mergeStrategy',
  'protectDefaultBranch',
  'releaseStages',
  'approvalRequiredStages',
]);
const ALLOWED_SAFETY_KEYS = new Set(['permissionMode', 'dangerGuard', 'useWorktree']);
const ALLOWED_REVIEW_KEYS = new Set(['requiredBeforeDelivery', 'engine', 'saveByDefault']);
const ALLOWED_POST_COMPLETION_KEYS = new Set(['enabled', 'requireTrackerUpdate']);

export interface DomainDeliveryPolicy {
  readonly mode?: DomainDeliveryMode;
  readonly mergeStrategy?: DomainMergeStrategy;
  readonly protectDefaultBranch?: boolean;
  readonly releaseStages?: readonly string[];
  readonly approvalRequiredStages?: readonly string[];
}

export interface DomainSafetyPolicy {
  readonly permissionMode?: PermissionMode;
  readonly dangerGuard?: DomainDangerGuardMode;
  readonly useWorktree?: boolean;
}

export interface DomainReviewPolicy {
  readonly requiredBeforeDelivery?: boolean;
  readonly engine?: string;
  readonly saveByDefault?: boolean;
}

export interface DomainPostCompletionPolicy {
  readonly enabled?: boolean;
  readonly requireTrackerUpdate?: boolean;
}

export interface DomainPolicy {
  readonly delivery?: DomainDeliveryPolicy;
  readonly safety?: DomainSafetyPolicy;
  readonly review?: DomainReviewPolicy;
  readonly postCompletion?: DomainPostCompletionPolicy;
  readonly guidelines?: string;
  readonly prompts?: PromptOverrideMap;
}

export interface DomainDeliveryPolicyPatch {
  readonly mode?: DomainDeliveryMode | null;
  readonly mergeStrategy?: DomainMergeStrategy | null;
  readonly protectDefaultBranch?: boolean | null;
  readonly releaseStages?: readonly string[] | null;
  readonly approvalRequiredStages?: readonly string[] | null;
}

export interface DomainSafetyPolicyPatch {
  readonly permissionMode?: PermissionMode | null;
  readonly dangerGuard?: DomainDangerGuardMode | boolean | null;
  readonly useWorktree?: boolean | null;
}

export interface DomainReviewPolicyPatch {
  readonly requiredBeforeDelivery?: boolean | null;
  readonly engine?: string | null;
  readonly saveByDefault?: boolean | null;
}

export interface DomainPostCompletionPolicyPatch {
  readonly enabled?: boolean | null;
  readonly requireTrackerUpdate?: boolean | null;
}

export interface DomainPolicyPatch {
  readonly delivery?: DomainDeliveryPolicyPatch | null;
  readonly safety?: DomainSafetyPolicyPatch | null;
  readonly review?: DomainReviewPolicyPatch | null;
  readonly postCompletion?: DomainPostCompletionPolicyPatch | null;
  readonly guidelines?: string | null;
  readonly prompts?: PromptOverrideMapPatch | null;
}

export interface GlobalDomainPolicyDefaults {
  readonly deliveryMode?: DomainDeliveryMode;
  readonly mergeStrategy?: DomainMergeStrategy;
  readonly protectDefaultBranch?: boolean;
  readonly permissionMode?: PermissionMode;
  readonly dangerGuard?: boolean;
  readonly useWorktree?: boolean;
  readonly reviewEngine?: string;
  readonly reviewRequiredBeforeDelivery?: boolean;
  readonly reviewSaveByDefault?: boolean;
  readonly postCompletionEnabled?: boolean;
  readonly postCompletionRequireTrackerUpdate?: boolean;
}

export interface EffectiveDomainPolicy {
  readonly delivery: {
    readonly mode: DomainDeliveryMode;
    readonly mergeStrategy: DomainMergeStrategy;
    readonly protectDefaultBranch: boolean;
    readonly releaseStages: readonly string[];
    readonly approvalRequiredStages: readonly string[];
  };
  readonly safety: {
    readonly permissionMode: PermissionMode;
    readonly dangerGuard: boolean;
    readonly dangerGuardMode: DomainDangerGuardMode;
    readonly useWorktree: boolean;
  };
  readonly review: {
    readonly requiredBeforeDelivery: boolean;
    readonly engine?: string;
    readonly saveByDefault: boolean;
  };
  readonly postCompletion: {
    readonly enabled: boolean;
    readonly requireTrackerUpdate: boolean;
  };
  readonly guidelines?: string;
  readonly prompts?: PromptOverrideMap;
  readonly hasOverrides: boolean;
}

export function isDomainDeliveryMode(value: unknown): value is DomainDeliveryMode {
  return (
    typeof value === 'string' && (DOMAIN_DELIVERY_MODES as readonly string[]).includes(value)
  );
}

export function parseDomainDeliveryMode(raw: unknown): DomainDeliveryMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/-/gu, '_');
  if (isDomainDeliveryMode(cleaned)) return cleaned;
  if (cleaned === 'confirm') return 'confirm_all';
  if (cleaned === 'auto_local') return 'auto_local_confirm_remote';
  if (cleaned === 'mr') return 'mr_required';
  return undefined;
}

export function parseDomainDeliveryModeStrict(raw: string): DomainDeliveryMode {
  const parsed = parseDomainDeliveryMode(raw);
  if (!parsed) {
    throw new Error(
      `Invalid domain delivery mode '${raw}'. Expected one of: ${DOMAIN_DELIVERY_MODES.join(', ')}.`,
    );
  }
  return parsed;
}

export function isDomainMergeStrategy(value: unknown): value is DomainMergeStrategy {
  return (
    typeof value === 'string' && (DOMAIN_MERGE_STRATEGIES as readonly string[]).includes(value)
  );
}

export function parseDomainMergeStrategy(raw: unknown): DomainMergeStrategy | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/-/gu, '_');
  if (isDomainMergeStrategy(cleaned)) return cleaned;
  if (cleaned === 'direct') return 'direct_merge';
  if (cleaned === 'mr') return 'mr_only';
  if (cleaned === 'squash') return 'squash_mr';
  return undefined;
}

export function parseDomainMergeStrategyStrict(raw: string): DomainMergeStrategy {
  const parsed = parseDomainMergeStrategy(raw);
  if (!parsed) {
    throw new Error(
      `Invalid domain merge strategy '${raw}'. Expected one of: ${DOMAIN_MERGE_STRATEGIES.join(', ')}.`,
    );
  }
  return parsed;
}

export function isDomainDangerGuardMode(value: unknown): value is DomainDangerGuardMode {
  return (
    typeof value === 'string' && (DOMAIN_DANGER_GUARD_MODES as readonly string[]).includes(value)
  );
}

export function parseDomainDangerGuardMode(raw: unknown): DomainDangerGuardMode | undefined {
  if (typeof raw === 'boolean') return raw ? 'standard' : 'off';
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (isDomainDangerGuardMode(cleaned)) return cleaned;
  if (cleaned === 'on' || cleaned === 'true' || cleaned === 'enabled') return 'standard';
  if (cleaned === 'false' || cleaned === 'disabled') return 'off';
  return undefined;
}

export function parseDomainDangerGuardModeStrict(raw: string | boolean): DomainDangerGuardMode {
  const parsed = parseDomainDangerGuardMode(raw);
  if (!parsed) {
    throw new Error(
      `Invalid domain dangerGuard mode '${String(raw)}'. Expected one of: ${DOMAIN_DANGER_GUARD_MODES.join(', ')}.`,
    );
  }
  return parsed;
}

function isPermissionModeValue(value: unknown): value is PermissionMode {
  return (
    typeof value === 'string' && (DOMAIN_PERMISSION_MODES as readonly string[]).includes(value)
  );
}

function parsePermissionModeValue(raw: unknown): PermissionMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return isPermissionModeValue(cleaned) ? cleaned : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStageListLenient(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const clipped = trimmed.slice(0, MAX_STAGE_NAME_CHARS);
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= MAX_RELEASE_STAGES) break;
  }
  return out;
}

function validateStageListStrict(raw: unknown, fieldPath: string): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid '${fieldPath}': expected an array of stage names.`);
  }
  if (raw.length > MAX_RELEASE_STAGES) {
    throw new Error(
      `Invalid '${fieldPath}': too many stages (${raw.length}, max ${MAX_RELEASE_STAGES}).`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error(`Invalid '${fieldPath}': every stage must be a non-empty string.`);
    }
    const trimmed = item.trim();
    if (!trimmed) {
      throw new Error(`Invalid '${fieldPath}': stage names must not be empty.`);
    }
    if (trimmed.length > MAX_STAGE_NAME_CHARS) {
      throw new Error(
        `Invalid '${fieldPath}': stage '${trimmed.slice(0, 24)}...' exceeds ${MAX_STAGE_NAME_CHARS} characters.`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown domain policy field '${prefix ? `${prefix}.${key}` : key}'.`);
    }
  }
}

export function isEmptyDomainPolicy(policy: DomainPolicy | undefined): boolean {
  if (!policy) return true;
  const hasDelivery = policy.delivery !== undefined && Object.keys(policy.delivery).length > 0;
  const hasSafety = policy.safety !== undefined && Object.keys(policy.safety).length > 0;
  const hasReview = policy.review !== undefined && Object.keys(policy.review).length > 0;
  const hasPostCompletion =
    policy.postCompletion !== undefined && Object.keys(policy.postCompletion).length > 0;
  const hasGuidelines = Boolean(policy.guidelines && policy.guidelines.trim().length > 0);
  const hasPrompts = !isEmptyPromptOverrideMap(policy.prompts);
  return (
    !hasDelivery &&
    !hasSafety &&
    !hasReview &&
    !hasPostCompletion &&
    !hasGuidelines &&
    !hasPrompts
  );
}

/**
 * Lenient normalizer for reading persisted `domains.policy_json` without crashing on
 * legacy or partially populated values. Returns `undefined` when no overrides remain.
 */
export function normalizeStoredDomainPolicy(raw: unknown): DomainPolicy | undefined {
  if (!isPlainRecord(raw)) return undefined;

  let delivery: DomainDeliveryPolicy | undefined;
  if (isPlainRecord(raw['delivery'])) {
    const d = raw['delivery'];
    const mode = parseDomainDeliveryMode(d['mode']);
    const mergeStrategy = parseDomainMergeStrategy(d['mergeStrategy']);
    const protectDefaultBranch =
      typeof d['protectDefaultBranch'] === 'boolean' ? d['protectDefaultBranch'] : undefined;
    const releaseStages = normalizeStageListLenient(d['releaseStages']);
    const approvalRequiredStages = normalizeStageListLenient(d['approvalRequiredStages']);
    const nextDelivery: DomainDeliveryPolicy = {
      ...(mode !== undefined ? { mode } : {}),
      ...(mergeStrategy !== undefined ? { mergeStrategy } : {}),
      ...(protectDefaultBranch !== undefined ? { protectDefaultBranch } : {}),
      ...(releaseStages !== undefined ? { releaseStages } : {}),
      ...(approvalRequiredStages !== undefined ? { approvalRequiredStages } : {}),
    };
    if (Object.keys(nextDelivery).length > 0) {
      delivery = nextDelivery;
    }
  }

  let safety: DomainSafetyPolicy | undefined;
  if (isPlainRecord(raw['safety'])) {
    const s = raw['safety'];
    const permissionMode = parsePermissionModeValue(s['permissionMode']);
    const dangerGuard = parseDomainDangerGuardMode(s['dangerGuard']);
    const useWorktree = typeof s['useWorktree'] === 'boolean' ? s['useWorktree'] : undefined;
    const nextSafety: DomainSafetyPolicy = {
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(dangerGuard !== undefined ? { dangerGuard } : {}),
      ...(useWorktree !== undefined ? { useWorktree } : {}),
    };
    if (Object.keys(nextSafety).length > 0) {
      safety = nextSafety;
    }
  }

  let review: DomainReviewPolicy | undefined;
  if (isPlainRecord(raw['review'])) {
    const r = raw['review'];
    const requiredBeforeDelivery =
      typeof r['requiredBeforeDelivery'] === 'boolean' ? r['requiredBeforeDelivery'] : undefined;
    const rawEngine = typeof r['engine'] === 'string' ? r['engine'].trim().toLowerCase() : '';
    const engine = rawEngine && REVIEW_ENGINE_PATTERN.test(rawEngine) ? rawEngine : undefined;
    const saveByDefault =
      typeof r['saveByDefault'] === 'boolean' ? r['saveByDefault'] : undefined;
    const nextReview: DomainReviewPolicy = {
      ...(requiredBeforeDelivery !== undefined ? { requiredBeforeDelivery } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(saveByDefault !== undefined ? { saveByDefault } : {}),
    };
    if (Object.keys(nextReview).length > 0) {
      review = nextReview;
    }
  }

  let postCompletion: DomainPostCompletionPolicy | undefined;
  if (isPlainRecord(raw['postCompletion'])) {
    const p = raw['postCompletion'];
    const enabled = typeof p['enabled'] === 'boolean' ? p['enabled'] : undefined;
    const requireTrackerUpdate =
      typeof p['requireTrackerUpdate'] === 'boolean' ? p['requireTrackerUpdate'] : undefined;
    const nextPostCompletion: DomainPostCompletionPolicy = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(requireTrackerUpdate !== undefined ? { requireTrackerUpdate } : {}),
    };
    if (Object.keys(nextPostCompletion).length > 0) {
      postCompletion = nextPostCompletion;
    }
  }

  const rawGuidelines =
    typeof raw['guidelines'] === 'string' ? raw['guidelines'].trim().slice(0, MAX_GUIDELINES_CHARS) : '';
  const guidelines = rawGuidelines || undefined;
  const prompts = normalizePromptOverrideMap(raw['prompts']);

  const normalized: DomainPolicy = {
    ...(delivery ? { delivery } : {}),
    ...(safety ? { safety } : {}),
    ...(review ? { review } : {}),
    ...(postCompletion ? { postCompletion } : {}),
    ...(guidelines ? { guidelines } : {}),
    ...(prompts ? { prompts } : {}),
  };

  return isEmptyDomainPolicy(normalized) ? undefined : normalized;
}

/**
 * Strict validator & normalizer for CLI/API/service writes. Rejects unknown keys,
 * malformed types, invalid enums, and inconsistent stage definitions.
 */
export function validateDomainPolicy(raw: unknown): DomainPolicy | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid domain policy: expected a JSON object.');
  }
  assertAllowedKeys(raw, ALLOWED_POLICY_KEYS, '');

  let delivery: DomainDeliveryPolicy | undefined;
  if (raw['delivery'] !== undefined && raw['delivery'] !== null) {
    if (!isPlainRecord(raw['delivery'])) {
      throw new Error("Invalid 'delivery' policy: expected an object.");
    }
    const d = raw['delivery'];
    assertAllowedKeys(d, ALLOWED_DELIVERY_KEYS, 'delivery');

    let mode: DomainDeliveryMode | undefined;
    if (d['mode'] !== undefined) {
      if (typeof d['mode'] !== 'string') {
        throw new Error("Invalid 'delivery.mode': expected a string.");
      }
      mode = parseDomainDeliveryModeStrict(d['mode']);
    }

    let mergeStrategy: DomainMergeStrategy | undefined;
    if (d['mergeStrategy'] !== undefined) {
      if (typeof d['mergeStrategy'] !== 'string') {
        throw new Error("Invalid 'delivery.mergeStrategy': expected a string.");
      }
      mergeStrategy = parseDomainMergeStrategyStrict(d['mergeStrategy']);
    }

    let protectDefaultBranch: boolean | undefined;
    if (d['protectDefaultBranch'] !== undefined) {
      if (typeof d['protectDefaultBranch'] !== 'boolean') {
        throw new Error("Invalid 'delivery.protectDefaultBranch': expected a boolean.");
      }
      protectDefaultBranch = d['protectDefaultBranch'];
    }

    const releaseStages =
      d['releaseStages'] !== undefined
        ? validateStageListStrict(d['releaseStages'], 'delivery.releaseStages')
        : undefined;
    const approvalRequiredStages =
      d['approvalRequiredStages'] !== undefined
        ? validateStageListStrict(d['approvalRequiredStages'], 'delivery.approvalRequiredStages')
        : undefined;

    if (releaseStages && releaseStages.length > 0 && approvalRequiredStages) {
      const stageSet = new Set(releaseStages);
      const missing = approvalRequiredStages.filter((stage) => !stageSet.has(stage));
      if (missing.length > 0) {
        throw new Error(
          `Invalid 'delivery.approvalRequiredStages': stage(s) not present in delivery.releaseStages: ${missing.join(', ')}.`,
        );
      }
    }

    const nextDelivery: DomainDeliveryPolicy = {
      ...(mode !== undefined ? { mode } : {}),
      ...(mergeStrategy !== undefined ? { mergeStrategy } : {}),
      ...(protectDefaultBranch !== undefined ? { protectDefaultBranch } : {}),
      ...(releaseStages !== undefined ? { releaseStages } : {}),
      ...(approvalRequiredStages !== undefined ? { approvalRequiredStages } : {}),
    };
    if (Object.keys(nextDelivery).length > 0) {
      delivery = nextDelivery;
    }
  }

  let safety: DomainSafetyPolicy | undefined;
  if (raw['safety'] !== undefined && raw['safety'] !== null) {
    if (!isPlainRecord(raw['safety'])) {
      throw new Error("Invalid 'safety' policy: expected an object.");
    }
    const s = raw['safety'];
    assertAllowedKeys(s, ALLOWED_SAFETY_KEYS, 'safety');

    let permissionMode: PermissionMode | undefined;
    if (s['permissionMode'] !== undefined) {
      if (typeof s['permissionMode'] !== 'string') {
        throw new Error("Invalid 'safety.permissionMode': expected a string.");
      }
      const parsed = parsePermissionModeValue(s['permissionMode']);
      if (!parsed) {
        throw new Error(
          `Invalid 'safety.permissionMode' '${s['permissionMode']}'. Expected one of: ${DOMAIN_PERMISSION_MODES.join(', ')}.`,
        );
      }
      permissionMode = parsed;
    }

    let dangerGuard: DomainDangerGuardMode | undefined;
    if (s['dangerGuard'] !== undefined) {
      if (typeof s['dangerGuard'] !== 'string' && typeof s['dangerGuard'] !== 'boolean') {
        throw new Error(
          "Invalid 'safety.dangerGuard': expected 'strict', 'standard', 'off', or a boolean.",
        );
      }
      dangerGuard = parseDomainDangerGuardModeStrict(s['dangerGuard']);
    }

    let useWorktree: boolean | undefined;
    if (s['useWorktree'] !== undefined) {
      if (typeof s['useWorktree'] !== 'boolean') {
        throw new Error("Invalid 'safety.useWorktree': expected a boolean.");
      }
      useWorktree = s['useWorktree'];
    }

    const nextSafety: DomainSafetyPolicy = {
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(dangerGuard !== undefined ? { dangerGuard } : {}),
      ...(useWorktree !== undefined ? { useWorktree } : {}),
    };
    if (Object.keys(nextSafety).length > 0) {
      safety = nextSafety;
    }
  }

  let review: DomainReviewPolicy | undefined;
  if (raw['review'] !== undefined && raw['review'] !== null) {
    if (!isPlainRecord(raw['review'])) {
      throw new Error("Invalid 'review' policy: expected an object.");
    }
    const r = raw['review'];
    assertAllowedKeys(r, ALLOWED_REVIEW_KEYS, 'review');

    let requiredBeforeDelivery: boolean | undefined;
    if (r['requiredBeforeDelivery'] !== undefined) {
      if (typeof r['requiredBeforeDelivery'] !== 'boolean') {
        throw new Error("Invalid 'review.requiredBeforeDelivery': expected a boolean.");
      }
      requiredBeforeDelivery = r['requiredBeforeDelivery'];
    }

    let engine: string | undefined;
    if (r['engine'] !== undefined) {
      if (typeof r['engine'] !== 'string') {
        throw new Error("Invalid 'review.engine': expected a string.");
      }
      const cleaned = r['engine'].trim().toLowerCase();
      if (!cleaned || !REVIEW_ENGINE_PATTERN.test(cleaned)) {
        throw new Error(
          `Invalid 'review.engine' '${r['engine']}'. Expected a valid engine identifier (e.g. 'builtin', 'acp').`,
        );
      }
      engine = cleaned;
    }

    let saveByDefault: boolean | undefined;
    if (r['saveByDefault'] !== undefined) {
      if (typeof r['saveByDefault'] !== 'boolean') {
        throw new Error("Invalid 'review.saveByDefault': expected a boolean.");
      }
      saveByDefault = r['saveByDefault'];
    }

    const nextReview: DomainReviewPolicy = {
      ...(requiredBeforeDelivery !== undefined ? { requiredBeforeDelivery } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(saveByDefault !== undefined ? { saveByDefault } : {}),
    };
    if (Object.keys(nextReview).length > 0) {
      review = nextReview;
    }
  }

  let postCompletion: DomainPostCompletionPolicy | undefined;
  if (raw['postCompletion'] !== undefined && raw['postCompletion'] !== null) {
    if (!isPlainRecord(raw['postCompletion'])) {
      throw new Error("Invalid 'postCompletion' policy: expected an object.");
    }
    const p = raw['postCompletion'];
    assertAllowedKeys(p, ALLOWED_POST_COMPLETION_KEYS, 'postCompletion');

    let enabled: boolean | undefined;
    if (p['enabled'] !== undefined) {
      if (typeof p['enabled'] !== 'boolean') {
        throw new Error("Invalid 'postCompletion.enabled': expected a boolean.");
      }
      enabled = p['enabled'];
    }

    let requireTrackerUpdate: boolean | undefined;
    if (p['requireTrackerUpdate'] !== undefined) {
      if (typeof p['requireTrackerUpdate'] !== 'boolean') {
        throw new Error("Invalid 'postCompletion.requireTrackerUpdate': expected a boolean.");
      }
      requireTrackerUpdate = p['requireTrackerUpdate'];
    }

    const nextPostCompletion: DomainPostCompletionPolicy = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(requireTrackerUpdate !== undefined ? { requireTrackerUpdate } : {}),
    };
    if (Object.keys(nextPostCompletion).length > 0) {
      postCompletion = nextPostCompletion;
    }
  }

  let guidelines: string | undefined;
  if (raw['guidelines'] !== undefined && raw['guidelines'] !== null) {
    if (typeof raw['guidelines'] !== 'string') {
      throw new Error("Invalid 'guidelines': expected a string.");
    }
    const trimmed = raw['guidelines'].trim();
    if (trimmed.length > MAX_GUIDELINES_CHARS) {
      throw new Error(
        `Invalid 'guidelines': exceeds maximum length of ${MAX_GUIDELINES_CHARS} characters.`,
      );
    }
    if (trimmed) {
      guidelines = trimmed;
    }
  }

  const prompts =
    raw['prompts'] !== undefined && raw['prompts'] !== null
      ? validatePromptOverrideMap(raw['prompts'], 'prompts')
      : undefined;

  const validated: DomainPolicy = {
    ...(delivery ? { delivery } : {}),
    ...(safety ? { safety } : {}),
    ...(review ? { review } : {}),
    ...(postCompletion ? { postCompletion } : {}),
    ...(guidelines ? { guidelines } : {}),
    ...(prompts ? { prompts } : {}),
  };

  return isEmptyDomainPolicy(validated) ? undefined : validated;
}

/**
 * Merges a sparse patch onto an existing DomainPolicy (setting a section or field to `null`
 * removes that override so it falls back to global defaults), then strictly validates the result.
 */
export function mergeDomainPolicy(
  base: DomainPolicy | undefined,
  patch: DomainPolicyPatch | null,
): DomainPolicy | undefined {
  if (patch === null) return undefined;

  const mergeSection = <T extends Record<string, unknown>>(
    baseSec: T | undefined,
    patchSec: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> | undefined => {
    if (patchSec === null) return undefined;
    if (patchSec === undefined) return baseSec ? { ...baseSec } : undefined;
    const next: Record<string, unknown> = { ...(baseSec ?? {}) };
    for (const [key, val] of Object.entries(patchSec)) {
      if (val === null) {
        delete next[key];
      } else if (val !== undefined) {
        next[key] = val;
      }
    }
    return Object.keys(next).length > 0 ? next : undefined;
  };

  const merged: Record<string, unknown> = {};
  const nextDelivery = mergeSection(
    base?.delivery as Record<string, unknown> | undefined,
    patch.delivery as Record<string, unknown> | null | undefined,
  );
  if (nextDelivery) merged['delivery'] = nextDelivery;

  const nextSafety = mergeSection(
    base?.safety as Record<string, unknown> | undefined,
    patch.safety as Record<string, unknown> | null | undefined,
  );
  if (nextSafety) merged['safety'] = nextSafety;

  const nextReview = mergeSection(
    base?.review as Record<string, unknown> | undefined,
    patch.review as Record<string, unknown> | null | undefined,
  );
  if (nextReview) merged['review'] = nextReview;

  const nextPostCompletion = mergeSection(
    base?.postCompletion as Record<string, unknown> | undefined,
    patch.postCompletion as Record<string, unknown> | null | undefined,
  );
  if (nextPostCompletion) merged['postCompletion'] = nextPostCompletion;

  if (patch.guidelines === null) {
    // cleared
  } else if (patch.guidelines !== undefined) {
    merged['guidelines'] = patch.guidelines;
  } else if (base?.guidelines !== undefined) {
    merged['guidelines'] = base.guidelines;
  }

  const nextPrompts = mergePromptOverrideMaps(base?.prompts, patch.prompts, 'prompts');
  if (nextPrompts) {
    merged['prompts'] = nextPrompts;
  }

  return validateDomainPolicy(merged);
}

/**
 * Resolves the effective runtime policy for a domain by layering sparse `domainPolicy`
 * overrides on top of `globalDefaults`.
 */
export function resolveEffectiveDomainPolicy(
  globalDefaults: GlobalDomainPolicyDefaults | undefined,
  domainPolicy: DomainPolicy | undefined,
): EffectiveDomainPolicy {
  const normalizedPolicy = normalizeStoredDomainPolicy(domainPolicy);

  const deliveryMode: DomainDeliveryMode =
    normalizedPolicy?.delivery?.mode ??
    globalDefaults?.deliveryMode ??
    'auto_local_confirm_remote';

  const mergeStrategy: DomainMergeStrategy =
    normalizedPolicy?.delivery?.mergeStrategy ??
    (deliveryMode === 'mr_required'
      ? 'mr_only'
      : (globalDefaults?.mergeStrategy ?? 'direct_merge'));

  const protectDefaultBranch: boolean =
    normalizedPolicy?.delivery?.protectDefaultBranch ??
    (deliveryMode === 'mr_required'
      ? true
      : (globalDefaults?.protectDefaultBranch ?? false));

  const releaseStages: readonly string[] = normalizedPolicy?.delivery?.releaseStages ?? [];
  const approvalRequiredStages: readonly string[] =
    normalizedPolicy?.delivery?.approvalRequiredStages ?? [];

  const permissionMode: PermissionMode =
    normalizedPolicy?.safety?.permissionMode ?? globalDefaults?.permissionMode ?? 'ask';

  const defaultDangerGuardMode: DomainDangerGuardMode =
    (globalDefaults?.dangerGuard ?? true) ? 'standard' : 'off';
  const dangerGuardMode: DomainDangerGuardMode =
    normalizedPolicy?.safety?.dangerGuard ?? defaultDangerGuardMode;
  const dangerGuard = dangerGuardMode !== 'off';

  const useWorktree: boolean =
    normalizedPolicy?.safety?.useWorktree ?? globalDefaults?.useWorktree ?? true;

  const reviewRequiredBeforeDelivery: boolean =
    normalizedPolicy?.review?.requiredBeforeDelivery ??
    globalDefaults?.reviewRequiredBeforeDelivery ??
    false;
  const reviewEngine: string | undefined =
    normalizedPolicy?.review?.engine ?? globalDefaults?.reviewEngine;
  const reviewSaveByDefault: boolean =
    normalizedPolicy?.review?.saveByDefault ?? globalDefaults?.reviewSaveByDefault ?? false;

  const postCompletionEnabled: boolean =
    normalizedPolicy?.postCompletion?.enabled ?? globalDefaults?.postCompletionEnabled ?? true;
  const postCompletionRequireTrackerUpdate: boolean =
    normalizedPolicy?.postCompletion?.requireTrackerUpdate ??
    globalDefaults?.postCompletionRequireTrackerUpdate ??
    false;

  const guidelines = normalizedPolicy?.guidelines;
  const prompts = normalizedPolicy?.prompts;

  return {
    delivery: {
      mode: deliveryMode,
      mergeStrategy,
      protectDefaultBranch,
      releaseStages,
      approvalRequiredStages,
    },
    safety: {
      permissionMode,
      dangerGuard,
      dangerGuardMode,
      useWorktree,
    },
    review: {
      requiredBeforeDelivery: reviewRequiredBeforeDelivery,
      ...(reviewEngine ? { engine: reviewEngine } : {}),
      saveByDefault: reviewSaveByDefault,
    },
    postCompletion: {
      enabled: postCompletionEnabled,
      requireTrackerUpdate: postCompletionRequireTrackerUpdate,
    },
    ...(guidelines ? { guidelines } : {}),
    ...(prompts ? { prompts } : {}),
    hasOverrides: !isEmptyDomainPolicy(normalizedPolicy),
  };
}

/**
 * Formats a compact one-line summary of explicit domain policy overrides for tables and headers.
 */
export function formatDomainPolicySummary(policy: DomainPolicy | undefined): string {
  const normalized = normalizeStoredDomainPolicy(policy);
  if (!normalized) return '(inherit)';
  const parts: string[] = [];
  if (normalized.delivery?.mode) parts.push(`delivery=${normalized.delivery.mode}`);
  if (normalized.delivery?.mergeStrategy) parts.push(`merge=${normalized.delivery.mergeStrategy}`);
  if (normalized.delivery?.protectDefaultBranch !== undefined) {
    parts.push(`protectDefault=${normalized.delivery.protectDefaultBranch ? 'on' : 'off'}`);
  }
  if (normalized.delivery?.releaseStages && normalized.delivery.releaseStages.length > 0) {
    parts.push(`stages=${normalized.delivery.releaseStages.length}`);
  }
  if (normalized.safety?.permissionMode) parts.push(`perm=${normalized.safety.permissionMode}`);
  if (normalized.safety?.dangerGuard) parts.push(`danger=${normalized.safety.dangerGuard}`);
  if (normalized.safety?.useWorktree !== undefined) {
    parts.push(`worktree=${normalized.safety.useWorktree ? 'on' : 'off'}`);
  }
  if (normalized.review?.requiredBeforeDelivery) parts.push('review=required');
  if (normalized.review?.engine) parts.push(`reviewEngine=${normalized.review.engine}`);
  if (normalized.postCompletion?.requireTrackerUpdate) parts.push('tracker=required');
  if (normalized.guidelines) parts.push('guidelines');
  const promptCount = countPromptOverrides(normalized.prompts);
  if (promptCount > 0) parts.push(`prompts=${promptCount}`);
  return parts.length > 0 ? parts.join(' · ') : '(inherit)';
}

/**
 * Builds concise system prompt directives describing effective per-domain policy overrides.
 * Returns an empty list when the domain has no policy overrides so default prompts stay lean.
 */
export function buildDomainPolicyPromptLines(
  domain: { readonly slug: string; readonly name: string },
  effective: EffectiveDomainPolicy,
): readonly string[] {
  if (!effective.hasOverrides) return [];

  const lines: string[] = [
    `### Domain Policy (${domain.name} · \`${domain.slug}\`)`,
    `- **Delivery**: mode=\`${effective.delivery.mode}\`, mergeStrategy=\`${effective.delivery.mergeStrategy}\`, protectDefaultBranch=\`${effective.delivery.protectDefaultBranch ? 'on' : 'off'}\``,
  ];

  if (effective.delivery.releaseStages.length > 0) {
    lines.push(
      `- **Release Stages**: ${effective.delivery.releaseStages.map((s) => `\`${s}\``).join(' → ')}`,
    );
  }
  if (effective.delivery.approvalRequiredStages.length > 0) {
    lines.push(
      `- **Approval-Required Stages (MUST pause & confirm before executing)**: ${effective.delivery.approvalRequiredStages.map((s) => `\`${s}\``).join(', ')}`,
    );
  }

  lines.push(
    `- **Safety**: permissionMode=\`${effective.safety.permissionMode}\`, dangerGuard=\`${effective.safety.dangerGuardMode}\`, useWorktree=\`${effective.safety.useWorktree ? 'on' : 'off'}\``,
  );

  if (effective.review.requiredBeforeDelivery || effective.review.engine) {
    const engineLabel = effective.review.engine ?? 'builtin';
    lines.push(
      `- **Review**: requiredBeforeDelivery=\`${effective.review.requiredBeforeDelivery ? 'yes' : 'no'}\`, engine=\`${engineLabel}\``,
    );
  }

  if (!effective.postCompletion.enabled || effective.postCompletion.requireTrackerUpdate) {
    lines.push(
      `- **Post-Completion**: enabled=\`${effective.postCompletion.enabled ? 'on' : 'off'}\`, requireTrackerUpdate=\`${effective.postCompletion.requireTrackerUpdate ? 'yes' : 'no'}\``,
    );
  }

  if (effective.guidelines) {
    lines.push(`- **Domain Guidelines**: ${effective.guidelines}`);
  }

  return lines;
}


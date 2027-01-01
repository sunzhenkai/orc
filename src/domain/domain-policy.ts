import {
  normalizeReasoningEffort,
  parseReasoningEffortStrict,
} from './agent-presets.js';
import {
  clampDecisionTimeoutMs,
  DECISION_SCENARIOS,
  DECISION_TIMEOUT_MAX_MS,
  DECISION_TIMEOUT_MIN_MS,
  isDecisionConfidence,
  isDecisionMode,
  normalizeDecisionConfig,
  normalizeSafeHttpGetHosts,
  normalizeScenarioTimeouts,
  parseDecisionConfidenceStrict,
  parseDecisionModeStrict,
  type DecisionConfidence,
  type DecisionConfig,
  type DecisionMode,
  type DecisionScenario,
} from './decision.js';
import {
  parseLanguagePreference,
  requireLanguagePreference,
  type LanguagePreference,
} from './i18n.js';
import {
  KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MAX,
  KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MIN,
  KNOWLEDGE_RETRIEVAL_MAX_HITS_MAX,
  KNOWLEDGE_RETRIEVAL_MAX_HITS_MIN,
  KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MAX,
  KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MIN,
  KNOWLEDGE_RETRIEVAL_TIMEOUT_MAX_MS,
  KNOWLEDGE_RETRIEVAL_TIMEOUT_MIN_MS,
  normalizeKnowledgeRetrievalConfig,
  type KnowledgeRetrievalConfig,
} from './knowledge-retrieval.js';
import { parseOutputMode, requireOutputMode, type OutputMode } from './output-mode.js';
import {
  countPromptOverrides,
  isEmptyPromptOverrideMap,
  mergePromptOverrideMaps,
  normalizePromptOverrideMap,
  validatePromptOverrideMap,
  type PromptOverrideMap,
  type PromptOverrideMapPatch,
} from './prompt-overrides.js';
import {
  DEFAULT_COUNCIL_PRESET,
  DEFAULT_ROLE_PROFILES_CONFIG,
  getRoleBindingIdentity,
  sanitizeRoleBinding,
  SINGLE_BINDING_ROLE_IDS,
  type CouncilConfig,
  type CouncilSeat,
  type SingleBindingRoleId,
} from './roles.js';
import {
  LLM_SCENARIO_IDS,
  validateScenarioRoleOverride,
  validateScenarioTargetOverride,
  type LlmScenarioId,
  type ScenarioTargetOverride,
} from './scenarios.js';
import {
  clampMainOffloadElapsedMs,
  clampMainOffloadSteps,
  isMainReasoningEffort,
  MAIN_OFFLOAD_ELAPSED_MAX_MS,
  MAIN_OFFLOAD_ELAPSED_MIN_MS,
  MAIN_OFFLOAD_STEP_MAX,
  MAIN_OFFLOAD_STEP_MIN,
  MAX_SAFE_READONLY_SCRIPTS,
  normalizeSafeReadonlyScripts,
  parseMainReasoningEffortStrict,
  type AgentBinding,
  type MainReasoningEffort,
  type PermissionMode,
  type ReasoningEffort,
} from './types.js';
import {
  normalizeSessionStyle,
  parseSessionStyleStrict,
  type SessionStyle,
} from './work-session-state-machine.js';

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
const MAX_ROLE_FALLBACKS = 16;
const MAX_ROLE_SYSTEM_PROMPT_CHARS = 8_000;
const MAX_SAFE_HTTP_GET_HOSTS = 128;
const MAX_COUNCIL_PRESETS = 32;
const MAX_COUNCIL_SEATS = 16;
const MAX_COUNCIL_FOCUS_CHARS = 240;
const COUNCIL_PRESET_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const COUNCIL_SEAT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/u;
const REVIEW_ENGINE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/u;

const ALLOWED_POLICY_KEYS = new Set([
  'delivery',
  'safety',
  'review',
  'postCompletion',
  'guidelines',
  'session',
  'roles',
  'scenarioTargets',
  'scenarioRoles',
  'council',
  'decision',
  'knowledgeRetrieval',
  'prompts',
]);
const ALLOWED_SCENARIO_KEYS = new Set<string>(LLM_SCENARIO_IDS);
const ALLOWED_COUNCIL_KEYS = new Set(['master', 'activePreset', 'presets']);
const ALLOWED_COUNCIL_SEAT_KEYS = new Set(['name', 'binding', 'focus', 'enabled']);
const ALLOWED_DELIVERY_KEYS = new Set([
  'mode',
  'mergeStrategy',
  'protectDefaultBranch',
  'releaseStages',
  'approvalRequiredStages',
]);
const ALLOWED_SAFETY_KEYS = new Set([
  'permissionMode',
  'dangerGuard',
  'useWorktree',
  'safeReadonlyScripts',
]);
const ALLOWED_REVIEW_KEYS = new Set(['requiredBeforeDelivery', 'engine', 'saveByDefault']);
const ALLOWED_POST_COMPLETION_KEYS = new Set(['enabled', 'requireTrackerUpdate']);
const ALLOWED_SESSION_KEYS = new Set([
  'mainBinding',
  'mainReasoningEffort',
  'reasoningEffort',
  'defaultSessionStyle',
  'outputMode',
  'language',
  'injectWorkspaceContext',
  'mainOffloadMaxReadonlySteps',
  'mainOffloadMaxElapsedMs',
]);
const ALLOWED_ROLE_OVERRIDE_KEYS = new Set(['binding', 'fallbacks', 'systemPromptOverride']);
const ALLOWED_SINGLE_BINDING_ROLE_KEYS = new Set<string>(SINGLE_BINDING_ROLE_IDS);
const ALLOWED_AGENT_BINDING_KEYS = new Set([
  'harnessKind',
  'providerId',
  'acpAgentId',
  'model',
  'permissionMode',
  'reasoningEffort',
]);
const ALLOWED_DECISION_KEYS = new Set([
  'enabled',
  'mode',
  'binding',
  'reasoningEffort',
  'timeoutMs',
  'minConfidence',
  'auditEnabled',
  'scenarios',
  'safeHttpGetHosts',
  'scenarioTimeouts',
]);
const ALLOWED_DECISION_SCENARIO_KEYS = new Set<string>(DECISION_SCENARIOS);
const ALLOWED_KNOWLEDGE_RETRIEVAL_KEYS = new Set([
  'enabled',
  'timeoutMs',
  'maxWrapupHits',
  'maxKbHits',
  'maxContextChars',
  'maxWorkerBriefChars',
  'useDecisionQuery',
  'includeQuickExternalKb',
]);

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
  readonly safeReadonlyScripts?: readonly string[];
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

export interface DomainSessionPolicy {
  readonly mainBinding?: AgentBinding;
  readonly mainReasoningEffort?: MainReasoningEffort;
  readonly reasoningEffort?: ReasoningEffort;
  readonly defaultSessionStyle?: SessionStyle;
  readonly outputMode?: OutputMode;
  readonly language?: LanguagePreference;
  readonly injectWorkspaceContext?: boolean;
  readonly mainOffloadMaxReadonlySteps?: number;
  readonly mainOffloadMaxElapsedMs?: number;
}

export interface DomainRoleOverride {
  readonly binding?: AgentBinding;
  readonly fallbacks?: readonly AgentBinding[];
  readonly systemPromptOverride?: string;
}

export type DomainRolesPolicy = Readonly<Partial<Record<SingleBindingRoleId, DomainRoleOverride>>>;

export type DomainScenarioTargetsPolicy = Readonly<
  Partial<Record<LlmScenarioId, ScenarioTargetOverride>>
>;

export type DomainScenarioRolesPolicy = Readonly<
  Partial<Record<LlmScenarioId, SingleBindingRoleId>>
>;

export interface DomainCouncilPolicy {
  readonly master?: AgentBinding;
  readonly activePreset?: string;
  readonly presets?: Readonly<Record<string, readonly CouncilSeat[]>>;
}

export interface DomainDecisionPolicy {
  readonly enabled?: boolean;
  readonly mode?: DecisionMode;
  readonly binding?: AgentBinding;
  readonly reasoningEffort?: ReasoningEffort;
  readonly timeoutMs?: number;
  readonly minConfidence?: DecisionConfidence;
  readonly auditEnabled?: boolean;
  readonly scenarios?: Readonly<Partial<Record<DecisionScenario, boolean>>>;
  readonly safeHttpGetHosts?: readonly string[];
  readonly scenarioTimeouts?: Readonly<Partial<Record<DecisionScenario, number>>>;
}

export interface DomainKnowledgeRetrievalPolicy {
  readonly enabled?: boolean;
  readonly timeoutMs?: number;
  readonly maxWrapupHits?: number;
  readonly maxKbHits?: number;
  readonly maxContextChars?: number;
  readonly maxWorkerBriefChars?: number;
  readonly useDecisionQuery?: boolean;
  readonly includeQuickExternalKb?: boolean;
}

export interface DomainPolicy {
  readonly delivery?: DomainDeliveryPolicy;
  readonly safety?: DomainSafetyPolicy;
  readonly review?: DomainReviewPolicy;
  readonly postCompletion?: DomainPostCompletionPolicy;
  readonly guidelines?: string;
  readonly session?: DomainSessionPolicy;
  readonly roles?: DomainRolesPolicy;
  readonly scenarioTargets?: DomainScenarioTargetsPolicy;
  readonly scenarioRoles?: DomainScenarioRolesPolicy;
  readonly council?: DomainCouncilPolicy;
  readonly decision?: DomainDecisionPolicy;
  readonly knowledgeRetrieval?: DomainKnowledgeRetrievalPolicy;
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
  readonly safeReadonlyScripts?: readonly string[] | null;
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

export interface DomainSessionPolicyPatch {
  readonly mainBinding?: AgentBinding | null;
  readonly mainReasoningEffort?: MainReasoningEffort | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly defaultSessionStyle?: SessionStyle | null;
  readonly outputMode?: OutputMode | null;
  readonly language?: LanguagePreference | null;
  readonly injectWorkspaceContext?: boolean | null;
  readonly mainOffloadMaxReadonlySteps?: number | null;
  readonly mainOffloadMaxElapsedMs?: number | null;
}

export interface DomainRoleOverridePatch {
  readonly binding?: AgentBinding | null;
  readonly fallbacks?: readonly AgentBinding[] | null;
  readonly systemPromptOverride?: string | null;
}

export type DomainRolesPolicyPatch = Readonly<
  Partial<Record<SingleBindingRoleId, DomainRoleOverridePatch | null>>
>;

export type DomainScenarioTargetsPolicyPatch = Readonly<
  Partial<Record<LlmScenarioId, ScenarioTargetOverride | null>>
>;

export type DomainScenarioRolesPolicyPatch = Readonly<
  Partial<Record<LlmScenarioId, SingleBindingRoleId | null>>
>;

export interface DomainCouncilPolicyPatch {
  readonly master?: AgentBinding | null;
  readonly activePreset?: string | null;
  readonly presets?: Readonly<Record<string, readonly CouncilSeat[] | null>> | null;
}

export interface DomainDecisionPolicyPatch {
  readonly enabled?: boolean | null;
  readonly mode?: DecisionMode | null;
  readonly binding?: AgentBinding | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly timeoutMs?: number | null;
  readonly minConfidence?: DecisionConfidence | null;
  readonly auditEnabled?: boolean | null;
  readonly scenarios?: Readonly<Partial<Record<DecisionScenario, boolean | null>>> | null;
  readonly safeHttpGetHosts?: readonly string[] | null;
  readonly scenarioTimeouts?: Readonly<Partial<Record<DecisionScenario, number | null>>> | null;
}

export interface DomainKnowledgeRetrievalPolicyPatch {
  readonly enabled?: boolean | null;
  readonly timeoutMs?: number | null;
  readonly maxWrapupHits?: number | null;
  readonly maxKbHits?: number | null;
  readonly maxContextChars?: number | null;
  readonly maxWorkerBriefChars?: number | null;
  readonly useDecisionQuery?: boolean | null;
  readonly includeQuickExternalKb?: boolean | null;
}

export interface DomainPolicyPatch {
  readonly delivery?: DomainDeliveryPolicyPatch | null;
  readonly safety?: DomainSafetyPolicyPatch | null;
  readonly review?: DomainReviewPolicyPatch | null;
  readonly postCompletion?: DomainPostCompletionPolicyPatch | null;
  readonly guidelines?: string | null;
  readonly session?: DomainSessionPolicyPatch | null;
  readonly roles?: DomainRolesPolicyPatch | null;
  readonly scenarioTargets?: DomainScenarioTargetsPolicyPatch | null;
  readonly scenarioRoles?: DomainScenarioRolesPolicyPatch | null;
  readonly council?: DomainCouncilPolicyPatch | null;
  readonly decision?: DomainDecisionPolicyPatch | null;
  readonly knowledgeRetrieval?: DomainKnowledgeRetrievalPolicyPatch | null;
  readonly prompts?: PromptOverrideMapPatch | null;
}

export interface GlobalDomainPolicyDefaults {
  readonly deliveryMode?: DomainDeliveryMode;
  readonly mergeStrategy?: DomainMergeStrategy;
  readonly protectDefaultBranch?: boolean;
  readonly permissionMode?: PermissionMode;
  readonly dangerGuard?: boolean;
  readonly useWorktree?: boolean;
  readonly safeReadonlyScripts?: readonly string[];
  readonly reviewEngine?: string;
  readonly reviewRequiredBeforeDelivery?: boolean;
  readonly reviewSaveByDefault?: boolean;
  readonly postCompletionEnabled?: boolean;
  readonly postCompletionRequireTrackerUpdate?: boolean;
  readonly session?: DomainSessionPolicy;
  readonly roles?: DomainRolesPolicy;
  readonly scenarioTargets?: DomainScenarioTargetsPolicy;
  readonly scenarioRoles?: DomainScenarioRolesPolicy;
  readonly council?: CouncilConfig;
  readonly decision?: Partial<DecisionConfig>;
  readonly knowledgeRetrieval?: Partial<KnowledgeRetrievalConfig>;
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
    readonly safeReadonlyScripts?: readonly string[];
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
  readonly session: {
    readonly mainBinding?: AgentBinding;
    readonly mainReasoningEffort: MainReasoningEffort;
    readonly reasoningEffort: ReasoningEffort;
    readonly defaultSessionStyle: SessionStyle;
    readonly outputMode: OutputMode;
    readonly language: LanguagePreference;
    readonly injectWorkspaceContext: boolean;
    readonly mainOffloadMaxReadonlySteps: number;
    readonly mainOffloadMaxElapsedMs: number;
  };
  readonly roles: DomainRolesPolicy;
  readonly scenarioTargets: DomainScenarioTargetsPolicy;
  readonly scenarioRoles: DomainScenarioRolesPolicy;
  readonly council: CouncilConfig;
  readonly decision: DecisionConfig;
  readonly knowledgeRetrieval: KnowledgeRetrievalConfig;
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

function validateBoundedIntStrict(
  raw: unknown,
  fieldPath: string,
  min: number,
  max: number,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new Error(`Invalid '${fieldPath}': expected an integer between ${min} and ${max}.`);
  }
  if (raw < min || raw > max) {
    throw new Error(
      `Invalid '${fieldPath}': ${raw} is out of range [${min}, ${max}].`,
    );
  }
  return raw;
}

function clampBoundedIntLenient(raw: unknown, min: number, max: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function validateAgentBindingStrict(raw: unknown, fieldPath: string): AgentBinding {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid '${fieldPath}': expected an agent binding object.`);
  }
  assertAllowedKeys(raw, ALLOWED_AGENT_BINDING_KEYS, fieldPath);

  const harnessKind = raw['harnessKind'];
  if (harnessKind !== 'native' && harnessKind !== 'pi' && harnessKind !== 'acp') {
    throw new Error(
      `Invalid '${fieldPath}.harnessKind': expected 'native', 'pi', or 'acp'.`,
    );
  }

  let providerId: string | undefined;
  if (raw['providerId'] !== undefined) {
    if (typeof raw['providerId'] !== 'string' || !raw['providerId'].trim()) {
      throw new Error(`Invalid '${fieldPath}.providerId': expected a non-empty string.`);
    }
    providerId = raw['providerId'].trim();
  }

  let acpAgentId: string | undefined;
  if (raw['acpAgentId'] !== undefined) {
    if (typeof raw['acpAgentId'] !== 'string' || !raw['acpAgentId'].trim()) {
      throw new Error(`Invalid '${fieldPath}.acpAgentId': expected a non-empty string.`);
    }
    acpAgentId = raw['acpAgentId'].trim();
  }

  if (harnessKind === 'acp' && !acpAgentId) {
    throw new Error(`Invalid '${fieldPath}': ACP binding requires 'acpAgentId'.`);
  }

  let model: string | undefined;
  if (raw['model'] !== undefined) {
    if (typeof raw['model'] !== 'string' || !raw['model'].trim()) {
      throw new Error(`Invalid '${fieldPath}.model': expected a non-empty string.`);
    }
    model = raw['model'].trim();
  }

  let permissionMode: PermissionMode | undefined;
  if (raw['permissionMode'] !== undefined) {
    if (typeof raw['permissionMode'] !== 'string') {
      throw new Error(`Invalid '${fieldPath}.permissionMode': expected a string.`);
    }
    const parsedPerm = parsePermissionModeValue(raw['permissionMode']);
    if (!parsedPerm) {
      throw new Error(
        `Invalid '${fieldPath}.permissionMode' '${raw['permissionMode']}'. Expected one of: ${DOMAIN_PERMISSION_MODES.join(', ')}.`,
      );
    }
    permissionMode = parsedPerm;
  }

  let reasoningEffort: ReasoningEffort | undefined;
  if (raw['reasoningEffort'] !== undefined) {
    if (typeof raw['reasoningEffort'] !== 'string') {
      throw new Error(`Invalid '${fieldPath}.reasoningEffort': expected a string.`);
    }
    reasoningEffort = parseReasoningEffortStrict(raw['reasoningEffort']);
  }

  return {
    harnessKind,
    ...(providerId ? { providerId } : {}),
    ...(acpAgentId ? { acpAgentId } : {}),
    ...(model ? { model } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function validateSafeReadonlyScriptsStrict(raw: unknown, fieldPath: string): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid '${fieldPath}': expected an array of script names or paths.`);
  }
  if (raw.length > MAX_SAFE_READONLY_SCRIPTS) {
    throw new Error(
      `Invalid '${fieldPath}': too many entries (${raw.length}, max ${MAX_SAFE_READONLY_SCRIPTS}).`,
    );
  }
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`Invalid '${fieldPath}': every entry must be a non-empty string.`);
    }
  }
  return normalizeSafeReadonlyScripts(raw);
}

function validateSafeHttpGetHostsStrict(raw: unknown, fieldPath: string): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid '${fieldPath}': expected an array of hostnames.`);
  }
  if (raw.length > MAX_SAFE_HTTP_GET_HOSTS) {
    throw new Error(
      `Invalid '${fieldPath}': too many entries (${raw.length}, max ${MAX_SAFE_HTTP_GET_HOSTS}).`,
    );
  }
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`Invalid '${fieldPath}': every host must be a non-empty string.`);
    }
    if (normalizeSafeHttpGetHosts([item]).length === 0) {
      throw new Error(
        `Invalid '${fieldPath}': malformed hostname '${item}'. Expected a bare hostname or '*.domain' pattern without scheme, path, or port.`,
      );
    }
  }
  return normalizeSafeHttpGetHosts(raw);
}

export function isEmptyDomainPolicy(policy: DomainPolicy | undefined): boolean {
  if (!policy) return true;
  const hasDelivery = policy.delivery !== undefined && Object.keys(policy.delivery).length > 0;
  const hasSafety = policy.safety !== undefined && Object.keys(policy.safety).length > 0;
  const hasReview = policy.review !== undefined && Object.keys(policy.review).length > 0;
  const hasPostCompletion =
    policy.postCompletion !== undefined && Object.keys(policy.postCompletion).length > 0;
  const hasGuidelines = Boolean(policy.guidelines && policy.guidelines.trim().length > 0);
  const hasSession = policy.session !== undefined && Object.keys(policy.session).length > 0;
  const hasRoles = policy.roles !== undefined && Object.keys(policy.roles).length > 0;
  const hasScenarioTargets =
    policy.scenarioTargets !== undefined && Object.keys(policy.scenarioTargets).length > 0;
  const hasScenarioRoles =
    policy.scenarioRoles !== undefined && Object.keys(policy.scenarioRoles).length > 0;
  const hasCouncil =
    policy.council !== undefined &&
    (policy.council.master !== undefined ||
      policy.council.activePreset !== undefined ||
      (policy.council.presets !== undefined && Object.keys(policy.council.presets).length > 0));
  const hasDecision = policy.decision !== undefined && Object.keys(policy.decision).length > 0;
  const hasKnowledgeRetrieval =
    policy.knowledgeRetrieval !== undefined &&
    Object.keys(policy.knowledgeRetrieval).length > 0;
  const hasPrompts = !isEmptyPromptOverrideMap(policy.prompts);
  return (
    !hasDelivery &&
    !hasSafety &&
    !hasReview &&
    !hasPostCompletion &&
    !hasGuidelines &&
    !hasSession &&
    !hasRoles &&
    !hasScenarioTargets &&
    !hasScenarioRoles &&
    !hasCouncil &&
    !hasDecision &&
    !hasKnowledgeRetrieval &&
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
    const safeReadonlyScripts = Array.isArray(s['safeReadonlyScripts'])
      ? normalizeSafeReadonlyScripts(s['safeReadonlyScripts'])
      : undefined;
    const nextSafety: DomainSafetyPolicy = {
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(dangerGuard !== undefined ? { dangerGuard } : {}),
      ...(useWorktree !== undefined ? { useWorktree } : {}),
      ...(safeReadonlyScripts !== undefined ? { safeReadonlyScripts } : {}),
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

  let session: DomainSessionPolicy | undefined;
  if (isPlainRecord(raw['session'])) {
    const s = raw['session'];
    const mainBinding = sanitizeRoleBinding(s['mainBinding']);
    const rawMainEffort =
      typeof s['mainReasoningEffort'] === 'string'
        ? s['mainReasoningEffort'].trim().toLowerCase()
        : undefined;
    const mainReasoningEffort: MainReasoningEffort | undefined =
      rawMainEffort && isMainReasoningEffort(rawMainEffort) ? rawMainEffort : undefined;
    const reasoningEffort = normalizeReasoningEffort(s['reasoningEffort']);
    const defaultSessionStyle = normalizeSessionStyle(s['defaultSessionStyle']);
    const outputMode =
      typeof s['outputMode'] === 'string' ? parseOutputMode(s['outputMode']) : undefined;
    const language = parseLanguagePreference(s['language']);
    const injectWorkspaceContext =
      typeof s['injectWorkspaceContext'] === 'boolean' ? s['injectWorkspaceContext'] : undefined;
    const mainOffloadMaxReadonlySteps =
      typeof s['mainOffloadMaxReadonlySteps'] === 'number' &&
      Number.isFinite(s['mainOffloadMaxReadonlySteps'])
        ? clampMainOffloadSteps(s['mainOffloadMaxReadonlySteps'])
        : undefined;
    const mainOffloadMaxElapsedMs =
      typeof s['mainOffloadMaxElapsedMs'] === 'number' &&
      Number.isFinite(s['mainOffloadMaxElapsedMs'])
        ? clampMainOffloadElapsedMs(s['mainOffloadMaxElapsedMs'])
        : undefined;
    const nextSession: DomainSessionPolicy = {
      ...(mainBinding ? { mainBinding } : {}),
      ...(mainReasoningEffort !== undefined ? { mainReasoningEffort } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(defaultSessionStyle !== undefined ? { defaultSessionStyle } : {}),
      ...(outputMode !== undefined ? { outputMode } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(injectWorkspaceContext !== undefined ? { injectWorkspaceContext } : {}),
      ...(mainOffloadMaxReadonlySteps !== undefined ? { mainOffloadMaxReadonlySteps } : {}),
      ...(mainOffloadMaxElapsedMs !== undefined ? { mainOffloadMaxElapsedMs } : {}),
    };
    if (Object.keys(nextSession).length > 0) {
      session = nextSession;
    }
  }

  let roles: DomainRolesPolicy | undefined;
  if (isPlainRecord(raw['roles'])) {
    const rawRoles = raw['roles'];
    const nextRoles: Partial<Record<SingleBindingRoleId, DomainRoleOverride>> = {};
    for (const roleId of SINGLE_BINDING_ROLE_IDS) {
      const entry = rawRoles[roleId];
      if (!isPlainRecord(entry)) continue;
      const binding = sanitizeRoleBinding(entry['binding']);
      let fallbacks: readonly AgentBinding[] | undefined;
      if (Array.isArray(entry['fallbacks'])) {
        const seen = new Set<string>();
        if (binding) seen.add(getRoleBindingIdentity(binding));
        const list: AgentBinding[] = [];
        for (const rawFb of entry['fallbacks']) {
          const fb = sanitizeRoleBinding(rawFb);
          if (!fb) continue;
          const id = getRoleBindingIdentity(fb);
          if (seen.has(id)) continue;
          seen.add(id);
          list.push(fb);
          if (list.length >= MAX_ROLE_FALLBACKS) break;
        }
        fallbacks = list;
      }
      const rawPrompt =
        typeof entry['systemPromptOverride'] === 'string'
          ? entry['systemPromptOverride'].trim().slice(0, MAX_ROLE_SYSTEM_PROMPT_CHARS)
          : '';
      const systemPromptOverride = rawPrompt || undefined;
      const nextOverride: DomainRoleOverride = {
        ...(binding ? { binding } : {}),
        ...(fallbacks !== undefined ? { fallbacks } : {}),
        ...(systemPromptOverride ? { systemPromptOverride } : {}),
      };
      if (Object.keys(nextOverride).length > 0) {
        nextRoles[roleId] = nextOverride;
      }
    }
    if (Object.keys(nextRoles).length > 0) {
      roles = nextRoles;
    }
  }

  let scenarioTargets: DomainScenarioTargetsPolicy | undefined;
  if (isPlainRecord(raw['scenarioTargets'])) {
    const rawTargets = raw['scenarioTargets'];
    const nextTargets: Partial<Record<LlmScenarioId, ScenarioTargetOverride>> = {};
    for (const scenarioId of LLM_SCENARIO_IDS) {
      const entry = rawTargets[scenarioId];
      if (entry === undefined || entry === null) continue;
      const validation = validateScenarioTargetOverride(scenarioId, entry);
      if (validation.ok) {
        nextTargets[scenarioId] = validation.target;
      }
    }
    if (Object.keys(nextTargets).length > 0) {
      scenarioTargets = nextTargets;
    }
  }

  let scenarioRoles: DomainScenarioRolesPolicy | undefined;
  if (isPlainRecord(raw['scenarioRoles'])) {
    const rawScRoles = raw['scenarioRoles'];
    const nextScRoles: Partial<Record<LlmScenarioId, SingleBindingRoleId>> = {};
    for (const scenarioId of LLM_SCENARIO_IDS) {
      const entry = rawScRoles[scenarioId];
      if (typeof entry !== 'string') continue;
      const validation = validateScenarioRoleOverride(scenarioId, entry);
      if (validation.ok) {
        nextScRoles[scenarioId] = validation.roleId;
      }
    }
    if (Object.keys(nextScRoles).length > 0) {
      scenarioRoles = nextScRoles;
    }
  }

  let council: DomainCouncilPolicy | undefined;
  if (isPlainRecord(raw['council'])) {
    const c = raw['council'];
    const master = sanitizeRoleBinding(c['master']);
    const rawActivePreset =
      typeof c['activePreset'] === 'string' ? c['activePreset'].trim().toLowerCase() : '';
    const activePreset =
      rawActivePreset && COUNCIL_PRESET_NAME_PATTERN.test(rawActivePreset)
        ? rawActivePreset
        : undefined;
    let presets: Record<string, readonly CouncilSeat[]> | undefined;
    if (isPlainRecord(c['presets'])) {
      const nextPresets: Record<string, readonly CouncilSeat[]> = {};
      for (const [presetKey, rawSeats] of Object.entries(c['presets'])) {
        const presetName = presetKey.trim().toLowerCase();
        if (!COUNCIL_PRESET_NAME_PATTERN.test(presetName)) continue;
        if (!Array.isArray(rawSeats)) continue;
        const seats: CouncilSeat[] = [];
        const seenNames = new Set<string>();
        for (const rawSeat of rawSeats) {
          if (!isPlainRecord(rawSeat)) continue;
          const seatName = typeof rawSeat['name'] === 'string' ? rawSeat['name'].trim() : '';
          if (!seatName || !COUNCIL_SEAT_NAME_PATTERN.test(seatName)) continue;
          const lowerSeat = seatName.toLowerCase();
          if (seenNames.has(lowerSeat)) continue;
          const seatBinding = sanitizeRoleBinding(rawSeat['binding']);
          if (!seatBinding) continue;
          seenNames.add(lowerSeat);
          const focus =
            typeof rawSeat['focus'] === 'string'
              ? rawSeat['focus'].trim().slice(0, MAX_COUNCIL_FOCUS_CHARS) || undefined
              : undefined;
          const enabled = typeof rawSeat['enabled'] === 'boolean' ? rawSeat['enabled'] : true;
          seats.push({
            name: seatName,
            binding: seatBinding,
            ...(focus ? { focus } : {}),
            enabled,
          });
          if (seats.length >= MAX_COUNCIL_SEATS) break;
        }
        nextPresets[presetName] = seats;
        if (Object.keys(nextPresets).length >= MAX_COUNCIL_PRESETS) break;
      }
      if (Object.keys(nextPresets).length > 0) {
        presets = nextPresets;
      }
    }
    const nextCouncil: DomainCouncilPolicy = {
      ...(master ? { master } : {}),
      ...(activePreset ? { activePreset } : {}),
      ...(presets ? { presets } : {}),
    };
    if (Object.keys(nextCouncil).length > 0) {
      council = nextCouncil;
    }
  }

  let decision: DomainDecisionPolicy | undefined;
  if (isPlainRecord(raw['decision'])) {
    const d = raw['decision'];
    const enabled = typeof d['enabled'] === 'boolean' ? d['enabled'] : undefined;
    const rawMode = typeof d['mode'] === 'string' ? d['mode'].trim().toLowerCase() : undefined;
    const mode: DecisionMode | undefined = rawMode && isDecisionMode(rawMode) ? rawMode : undefined;
    const binding = sanitizeRoleBinding(d['binding']);
    const reasoningEffort = normalizeReasoningEffort(d['reasoningEffort']);
    const timeoutMs =
      typeof d['timeoutMs'] === 'number' && Number.isFinite(d['timeoutMs'])
        ? clampDecisionTimeoutMs(d['timeoutMs'])
        : undefined;
    const rawMinConf =
      typeof d['minConfidence'] === 'string' ? d['minConfidence'].trim().toLowerCase() : undefined;
    const minConfidence: DecisionConfidence | undefined =
      rawMinConf && isDecisionConfidence(rawMinConf) ? rawMinConf : undefined;
    const auditEnabled = typeof d['auditEnabled'] === 'boolean' ? d['auditEnabled'] : undefined;

    let scenarios: Partial<Record<DecisionScenario, boolean>> | undefined;
    if (isPlainRecord(d['scenarios'])) {
      const nextScenarios: Partial<Record<DecisionScenario, boolean>> = {};
      for (const scenario of DECISION_SCENARIOS) {
        if (typeof d['scenarios'][scenario] === 'boolean') {
          nextScenarios[scenario] = d['scenarios'][scenario] as boolean;
        }
      }
      if (Object.keys(nextScenarios).length > 0) {
        scenarios = nextScenarios;
      }
    }

    const safeHttpGetHosts = Array.isArray(d['safeHttpGetHosts'])
      ? normalizeSafeHttpGetHosts(d['safeHttpGetHosts'])
      : undefined;

    let scenarioTimeouts: Partial<Record<DecisionScenario, number>> | undefined;
    if (isPlainRecord(d['scenarioTimeouts'])) {
      const normalizedTimeouts = normalizeScenarioTimeouts(d['scenarioTimeouts']);
      if (Object.keys(normalizedTimeouts).length > 0) {
        scenarioTimeouts = normalizedTimeouts;
      }
    }

    const nextDecision: DomainDecisionPolicy = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(binding ? { binding } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(auditEnabled !== undefined ? { auditEnabled } : {}),
      ...(scenarios ? { scenarios } : {}),
      ...(safeHttpGetHosts !== undefined ? { safeHttpGetHosts } : {}),
      ...(scenarioTimeouts ? { scenarioTimeouts } : {}),
    };
    if (Object.keys(nextDecision).length > 0) {
      decision = nextDecision;
    }
  }

  let knowledgeRetrieval: DomainKnowledgeRetrievalPolicy | undefined;
  if (isPlainRecord(raw['knowledgeRetrieval'])) {
    const k = raw['knowledgeRetrieval'];
    const enabled = typeof k['enabled'] === 'boolean' ? k['enabled'] : undefined;
    const timeoutMs = clampBoundedIntLenient(
      k['timeoutMs'],
      KNOWLEDGE_RETRIEVAL_TIMEOUT_MIN_MS,
      KNOWLEDGE_RETRIEVAL_TIMEOUT_MAX_MS,
    );
    const maxWrapupHits = clampBoundedIntLenient(
      k['maxWrapupHits'],
      KNOWLEDGE_RETRIEVAL_MAX_HITS_MIN,
      KNOWLEDGE_RETRIEVAL_MAX_HITS_MAX,
    );
    const maxKbHits = clampBoundedIntLenient(
      k['maxKbHits'],
      KNOWLEDGE_RETRIEVAL_MAX_HITS_MIN,
      KNOWLEDGE_RETRIEVAL_MAX_HITS_MAX,
    );
    const maxContextChars = clampBoundedIntLenient(
      k['maxContextChars'],
      KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MIN,
      KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MAX,
    );
    const maxWorkerBriefChars = clampBoundedIntLenient(
      k['maxWorkerBriefChars'],
      KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MIN,
      KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MAX,
    );
    const useDecisionQuery =
      typeof k['useDecisionQuery'] === 'boolean' ? k['useDecisionQuery'] : undefined;
    const includeQuickExternalKb =
      typeof k['includeQuickExternalKb'] === 'boolean' ? k['includeQuickExternalKb'] : undefined;
    const nextKr: DomainKnowledgeRetrievalPolicy = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxWrapupHits !== undefined ? { maxWrapupHits } : {}),
      ...(maxKbHits !== undefined ? { maxKbHits } : {}),
      ...(maxContextChars !== undefined ? { maxContextChars } : {}),
      ...(maxWorkerBriefChars !== undefined ? { maxWorkerBriefChars } : {}),
      ...(useDecisionQuery !== undefined ? { useDecisionQuery } : {}),
      ...(includeQuickExternalKb !== undefined ? { includeQuickExternalKb } : {}),
    };
    if (Object.keys(nextKr).length > 0) {
      knowledgeRetrieval = nextKr;
    }
  }

  const normalized: DomainPolicy = {
    ...(delivery ? { delivery } : {}),
    ...(safety ? { safety } : {}),
    ...(review ? { review } : {}),
    ...(postCompletion ? { postCompletion } : {}),
    ...(guidelines ? { guidelines } : {}),
    ...(session ? { session } : {}),
    ...(roles ? { roles } : {}),
    ...(scenarioTargets ? { scenarioTargets } : {}),
    ...(scenarioRoles ? { scenarioRoles } : {}),
    ...(council ? { council } : {}),
    ...(decision ? { decision } : {}),
    ...(knowledgeRetrieval ? { knowledgeRetrieval } : {}),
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

    const safeReadonlyScripts =
      s['safeReadonlyScripts'] !== undefined
        ? validateSafeReadonlyScriptsStrict(s['safeReadonlyScripts'], 'safety.safeReadonlyScripts')
        : undefined;

    const nextSafety: DomainSafetyPolicy = {
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(dangerGuard !== undefined ? { dangerGuard } : {}),
      ...(useWorktree !== undefined ? { useWorktree } : {}),
      ...(safeReadonlyScripts !== undefined ? { safeReadonlyScripts } : {}),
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

  let session: DomainSessionPolicy | undefined;
  if (raw['session'] !== undefined && raw['session'] !== null) {
    if (!isPlainRecord(raw['session'])) {
      throw new Error("Invalid 'session' policy: expected an object.");
    }
    const s = raw['session'];
    assertAllowedKeys(s, ALLOWED_SESSION_KEYS, 'session');

    const mainBinding =
      s['mainBinding'] !== undefined
        ? validateAgentBindingStrict(s['mainBinding'], 'session.mainBinding')
        : undefined;

    let mainReasoningEffort: MainReasoningEffort | undefined;
    if (s['mainReasoningEffort'] !== undefined) {
      if (typeof s['mainReasoningEffort'] !== 'string') {
        throw new Error("Invalid 'session.mainReasoningEffort': expected a string.");
      }
      mainReasoningEffort = parseMainReasoningEffortStrict(s['mainReasoningEffort']);
    }

    let reasoningEffort: ReasoningEffort | undefined;
    if (s['reasoningEffort'] !== undefined) {
      if (typeof s['reasoningEffort'] !== 'string') {
        throw new Error("Invalid 'session.reasoningEffort': expected a string.");
      }
      reasoningEffort = parseReasoningEffortStrict(s['reasoningEffort']);
    }

    let defaultSessionStyle: SessionStyle | undefined;
    if (s['defaultSessionStyle'] !== undefined) {
      if (typeof s['defaultSessionStyle'] !== 'string') {
        throw new Error("Invalid 'session.defaultSessionStyle': expected a string.");
      }
      defaultSessionStyle = parseSessionStyleStrict(s['defaultSessionStyle']);
    }

    let outputMode: OutputMode | undefined;
    if (s['outputMode'] !== undefined) {
      if (typeof s['outputMode'] !== 'string') {
        throw new Error("Invalid 'session.outputMode': expected a string.");
      }
      outputMode = requireOutputMode(s['outputMode']);
    }

    let language: LanguagePreference | undefined;
    if (s['language'] !== undefined) {
      if (typeof s['language'] !== 'string') {
        throw new Error("Invalid 'session.language': expected a string.");
      }
      language = requireLanguagePreference(s['language']);
    }

    let injectWorkspaceContext: boolean | undefined;
    if (s['injectWorkspaceContext'] !== undefined) {
      if (typeof s['injectWorkspaceContext'] !== 'boolean') {
        throw new Error("Invalid 'session.injectWorkspaceContext': expected a boolean.");
      }
      injectWorkspaceContext = s['injectWorkspaceContext'];
    }

    const mainOffloadMaxReadonlySteps =
      s['mainOffloadMaxReadonlySteps'] !== undefined
        ? validateBoundedIntStrict(
            s['mainOffloadMaxReadonlySteps'],
            'session.mainOffloadMaxReadonlySteps',
            MAIN_OFFLOAD_STEP_MIN,
            MAIN_OFFLOAD_STEP_MAX,
          )
        : undefined;

    const mainOffloadMaxElapsedMs =
      s['mainOffloadMaxElapsedMs'] !== undefined
        ? validateBoundedIntStrict(
            s['mainOffloadMaxElapsedMs'],
            'session.mainOffloadMaxElapsedMs',
            MAIN_OFFLOAD_ELAPSED_MIN_MS,
            MAIN_OFFLOAD_ELAPSED_MAX_MS,
          )
        : undefined;

    const nextSession: DomainSessionPolicy = {
      ...(mainBinding ? { mainBinding } : {}),
      ...(mainReasoningEffort !== undefined ? { mainReasoningEffort } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(defaultSessionStyle !== undefined ? { defaultSessionStyle } : {}),
      ...(outputMode !== undefined ? { outputMode } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(injectWorkspaceContext !== undefined ? { injectWorkspaceContext } : {}),
      ...(mainOffloadMaxReadonlySteps !== undefined ? { mainOffloadMaxReadonlySteps } : {}),
      ...(mainOffloadMaxElapsedMs !== undefined ? { mainOffloadMaxElapsedMs } : {}),
    };
    if (Object.keys(nextSession).length > 0) {
      session = nextSession;
    }
  }

  let roles: DomainRolesPolicy | undefined;
  if (raw['roles'] !== undefined && raw['roles'] !== null) {
    if (!isPlainRecord(raw['roles'])) {
      throw new Error("Invalid 'roles' policy: expected an object keyed by role ID.");
    }
    const r = raw['roles'];
    assertAllowedKeys(r, ALLOWED_SINGLE_BINDING_ROLE_KEYS, 'roles');
    const nextRoles: Partial<Record<SingleBindingRoleId, DomainRoleOverride>> = {};

    for (const roleId of SINGLE_BINDING_ROLE_IDS) {
      const entry = r[roleId];
      if (entry === undefined || entry === null) continue;
      if (!isPlainRecord(entry)) {
        throw new Error(`Invalid 'roles.${roleId}': expected an object.`);
      }
      assertAllowedKeys(entry, ALLOWED_ROLE_OVERRIDE_KEYS, `roles.${roleId}`);

      const binding =
        entry['binding'] !== undefined
          ? validateAgentBindingStrict(entry['binding'], `roles.${roleId}.binding`)
          : undefined;

      let fallbacks: readonly AgentBinding[] | undefined;
      if (entry['fallbacks'] !== undefined) {
        if (!Array.isArray(entry['fallbacks'])) {
          throw new Error(`Invalid 'roles.${roleId}.fallbacks': expected an array of bindings.`);
        }
        if (entry['fallbacks'].length > MAX_ROLE_FALLBACKS) {
          throw new Error(
            `Invalid 'roles.${roleId}.fallbacks': too many fallbacks (${entry['fallbacks'].length}, max ${MAX_ROLE_FALLBACKS}).`,
          );
        }
        const seen = new Set<string>();
        if (binding) seen.add(getRoleBindingIdentity(binding));
        const deduped: AgentBinding[] = [];
        for (let i = 0; i < entry['fallbacks'].length; i += 1) {
          const fb = validateAgentBindingStrict(
            entry['fallbacks'][i],
            `roles.${roleId}.fallbacks[${i}]`,
          );
          const id = getRoleBindingIdentity(fb);
          if (!seen.has(id)) {
            seen.add(id);
            deduped.push(fb);
          }
        }
        fallbacks = deduped;
      }

      let systemPromptOverride: string | undefined;
      if (entry['systemPromptOverride'] !== undefined) {
        if (typeof entry['systemPromptOverride'] !== 'string') {
          throw new Error(
            `Invalid 'roles.${roleId}.systemPromptOverride': expected a string.`,
          );
        }
        const trimmed = entry['systemPromptOverride'].trim();
        if (trimmed.length > MAX_ROLE_SYSTEM_PROMPT_CHARS) {
          throw new Error(
            `Invalid 'roles.${roleId}.systemPromptOverride': exceeds maximum length of ${MAX_ROLE_SYSTEM_PROMPT_CHARS} characters.`,
          );
        }
        if (trimmed) {
          systemPromptOverride = trimmed;
        }
      }

      const nextOverride: DomainRoleOverride = {
        ...(binding ? { binding } : {}),
        ...(fallbacks !== undefined ? { fallbacks } : {}),
        ...(systemPromptOverride ? { systemPromptOverride } : {}),
      };
      if (Object.keys(nextOverride).length > 0) {
        nextRoles[roleId] = nextOverride;
      }
    }

    if (Object.keys(nextRoles).length > 0) {
      roles = nextRoles;
    }
  }

  let scenarioTargets: DomainScenarioTargetsPolicy | undefined;
  if (raw['scenarioTargets'] !== undefined && raw['scenarioTargets'] !== null) {
    if (!isPlainRecord(raw['scenarioTargets'])) {
      throw new Error("Invalid 'scenarioTargets' policy: expected an object keyed by scenario ID.");
    }
    const st = raw['scenarioTargets'];
    assertAllowedKeys(st, ALLOWED_SCENARIO_KEYS, 'scenarioTargets');
    const nextTargets: Partial<Record<LlmScenarioId, ScenarioTargetOverride>> = {};
    for (const scenarioId of LLM_SCENARIO_IDS) {
      const entry = st[scenarioId];
      if (entry === undefined || entry === null) continue;
      const validation = validateScenarioTargetOverride(scenarioId, entry);
      if (!validation.ok) {
        throw new Error(`Invalid 'scenarioTargets.${scenarioId}': ${validation.error}`);
      }
      nextTargets[scenarioId] = validation.target;
    }
    if (Object.keys(nextTargets).length > 0) {
      scenarioTargets = nextTargets;
    }
  }

  let scenarioRoles: DomainScenarioRolesPolicy | undefined;
  if (raw['scenarioRoles'] !== undefined && raw['scenarioRoles'] !== null) {
    if (!isPlainRecord(raw['scenarioRoles'])) {
      throw new Error("Invalid 'scenarioRoles' policy: expected an object keyed by scenario ID.");
    }
    const sr = raw['scenarioRoles'];
    assertAllowedKeys(sr, ALLOWED_SCENARIO_KEYS, 'scenarioRoles');
    const nextScRoles: Partial<Record<LlmScenarioId, SingleBindingRoleId>> = {};
    for (const scenarioId of LLM_SCENARIO_IDS) {
      const entry = sr[scenarioId];
      if (entry === undefined || entry === null) continue;
      if (typeof entry !== 'string') {
        throw new Error(`Invalid 'scenarioRoles.${scenarioId}': expected a string role ID.`);
      }
      const validation = validateScenarioRoleOverride(scenarioId, entry);
      if (!validation.ok) {
        throw new Error(`Invalid 'scenarioRoles.${scenarioId}': ${validation.error}`);
      }
      nextScRoles[scenarioId] = validation.roleId;
    }
    if (Object.keys(nextScRoles).length > 0) {
      scenarioRoles = nextScRoles;
    }
  }

  let council: DomainCouncilPolicy | undefined;
  if (raw['council'] !== undefined && raw['council'] !== null) {
    if (!isPlainRecord(raw['council'])) {
      throw new Error("Invalid 'council' policy: expected an object.");
    }
    const c = raw['council'];
    assertAllowedKeys(c, ALLOWED_COUNCIL_KEYS, 'council');

    const master =
      c['master'] !== undefined && c['master'] !== null
        ? validateAgentBindingStrict(c['master'], 'council.master')
        : undefined;

    let activePreset: string | undefined;
    if (c['activePreset'] !== undefined && c['activePreset'] !== null) {
      if (typeof c['activePreset'] !== 'string') {
        throw new Error("Invalid 'council.activePreset': expected a string.");
      }
      const cleaned = c['activePreset'].trim().toLowerCase();
      if (!COUNCIL_PRESET_NAME_PATTERN.test(cleaned)) {
        throw new Error(`Invalid 'council.activePreset': '${c['activePreset']}'.`);
      }
      activePreset = cleaned;
    }

    let presets: Record<string, readonly CouncilSeat[]> | undefined;
    if (c['presets'] !== undefined && c['presets'] !== null) {
      if (!isPlainRecord(c['presets'])) {
        throw new Error("Invalid 'council.presets': expected an object keyed by preset name.");
      }
      const entries = Object.entries(c['presets']);
      if (entries.length > MAX_COUNCIL_PRESETS) {
        throw new Error(
          `Invalid 'council.presets': too many presets (${entries.length}, max ${MAX_COUNCIL_PRESETS}).`,
        );
      }
      const nextPresets: Record<string, readonly CouncilSeat[]> = {};
      for (const [presetKey, rawSeats] of entries) {
        if (rawSeats === undefined || rawSeats === null) continue;
        const presetName = presetKey.trim().toLowerCase();
        if (!COUNCIL_PRESET_NAME_PATTERN.test(presetName)) {
          throw new Error(`Invalid 'council.presets' key '${presetKey}'.`);
        }
        if (!Array.isArray(rawSeats)) {
          throw new Error(
            `Invalid 'council.presets.${presetName}': expected an array of seats.`,
          );
        }
        if (rawSeats.length > MAX_COUNCIL_SEATS) {
          throw new Error(
            `Invalid 'council.presets.${presetName}': too many seats (${rawSeats.length}, max ${MAX_COUNCIL_SEATS}).`,
          );
        }
        const seats: CouncilSeat[] = [];
        const seenNames = new Set<string>();
        for (let i = 0; i < rawSeats.length; i += 1) {
          const rawSeat = rawSeats[i];
          const seatPath = `council.presets.${presetName}[${i}]`;
          if (!isPlainRecord(rawSeat)) {
            throw new Error(`Invalid '${seatPath}': expected a seat object.`);
          }
          assertAllowedKeys(rawSeat, ALLOWED_COUNCIL_SEAT_KEYS, seatPath);
          if (typeof rawSeat['name'] !== 'string' || !rawSeat['name'].trim()) {
            throw new Error(`Invalid '${seatPath}.name': expected a non-empty string.`);
          }
          const seatName = rawSeat['name'].trim();
          if (!COUNCIL_SEAT_NAME_PATTERN.test(seatName)) {
            throw new Error(`Invalid '${seatPath}.name': '${seatName}'.`);
          }
          const lowerSeat = seatName.toLowerCase();
          if (seenNames.has(lowerSeat)) {
            throw new Error(`Duplicate council seat name '${seatName}' in preset '${presetName}'.`);
          }
          seenNames.add(lowerSeat);
          const seatBinding = validateAgentBindingStrict(rawSeat['binding'], `${seatPath}.binding`);
          let focus: string | undefined;
          if (rawSeat['focus'] !== undefined) {
            if (typeof rawSeat['focus'] !== 'string') {
              throw new Error(`Invalid '${seatPath}.focus': expected a string.`);
            }
            const trimmedFocus = rawSeat['focus'].trim();
            if (trimmedFocus.length > MAX_COUNCIL_FOCUS_CHARS) {
              throw new Error(
                `Invalid '${seatPath}.focus': exceeds ${MAX_COUNCIL_FOCUS_CHARS} characters.`,
              );
            }
            if (trimmedFocus) focus = trimmedFocus;
          }
          let enabled = true;
          if (rawSeat['enabled'] !== undefined) {
            if (typeof rawSeat['enabled'] !== 'boolean') {
              throw new Error(`Invalid '${seatPath}.enabled': expected a boolean.`);
            }
            enabled = rawSeat['enabled'];
          }
          seats.push({
            name: seatName,
            binding: seatBinding,
            ...(focus ? { focus } : {}),
            enabled,
          });
        }
        nextPresets[presetName] = seats;
      }
      if (Object.keys(nextPresets).length > 0) {
        presets = nextPresets;
      }
    }

    const nextCouncil: DomainCouncilPolicy = {
      ...(master ? { master } : {}),
      ...(activePreset ? { activePreset } : {}),
      ...(presets ? { presets } : {}),
    };
    if (Object.keys(nextCouncil).length > 0) {
      council = nextCouncil;
    }
  }

  let decision: DomainDecisionPolicy | undefined;
  if (raw['decision'] !== undefined && raw['decision'] !== null) {
    if (!isPlainRecord(raw['decision'])) {
      throw new Error("Invalid 'decision' policy: expected an object.");
    }
    const d = raw['decision'];
    assertAllowedKeys(d, ALLOWED_DECISION_KEYS, 'decision');

    let enabled: boolean | undefined;
    if (d['enabled'] !== undefined) {
      if (typeof d['enabled'] !== 'boolean') {
        throw new Error("Invalid 'decision.enabled': expected a boolean.");
      }
      enabled = d['enabled'];
    }

    let mode: DecisionMode | undefined;
    if (d['mode'] !== undefined) {
      if (typeof d['mode'] !== 'string') {
        throw new Error("Invalid 'decision.mode': expected a string.");
      }
      mode = parseDecisionModeStrict(d['mode']);
    }

    const binding =
      d['binding'] !== undefined
        ? validateAgentBindingStrict(d['binding'], 'decision.binding')
        : undefined;

    let reasoningEffort: ReasoningEffort | undefined;
    if (d['reasoningEffort'] !== undefined) {
      if (typeof d['reasoningEffort'] !== 'string') {
        throw new Error("Invalid 'decision.reasoningEffort': expected a string.");
      }
      reasoningEffort = parseReasoningEffortStrict(d['reasoningEffort']);
    }

    const timeoutMs =
      d['timeoutMs'] !== undefined
        ? validateBoundedIntStrict(
            d['timeoutMs'],
            'decision.timeoutMs',
            DECISION_TIMEOUT_MIN_MS,
            DECISION_TIMEOUT_MAX_MS,
          )
        : undefined;

    let minConfidence: DecisionConfidence | undefined;
    if (d['minConfidence'] !== undefined) {
      if (typeof d['minConfidence'] !== 'string') {
        throw new Error("Invalid 'decision.minConfidence': expected a string.");
      }
      minConfidence = parseDecisionConfidenceStrict(d['minConfidence']);
    }

    let auditEnabled: boolean | undefined;
    if (d['auditEnabled'] !== undefined) {
      if (typeof d['auditEnabled'] !== 'boolean') {
        throw new Error("Invalid 'decision.auditEnabled': expected a boolean.");
      }
      auditEnabled = d['auditEnabled'];
    }

    let scenarios: Partial<Record<DecisionScenario, boolean>> | undefined;
    if (d['scenarios'] !== undefined) {
      if (!isPlainRecord(d['scenarios'])) {
        throw new Error("Invalid 'decision.scenarios': expected an object.");
      }
      assertAllowedKeys(d['scenarios'], ALLOWED_DECISION_SCENARIO_KEYS, 'decision.scenarios');
      const nextScenarios: Partial<Record<DecisionScenario, boolean>> = {};
      for (const scenario of DECISION_SCENARIOS) {
        const val = d['scenarios'][scenario];
        if (val === undefined) continue;
        if (typeof val !== 'boolean') {
          throw new Error(`Invalid 'decision.scenarios.${scenario}': expected a boolean.`);
        }
        nextScenarios[scenario] = val;
      }
      if (Object.keys(nextScenarios).length > 0) {
        scenarios = nextScenarios;
      }
    }

    const safeHttpGetHosts =
      d['safeHttpGetHosts'] !== undefined
        ? validateSafeHttpGetHostsStrict(d['safeHttpGetHosts'], 'decision.safeHttpGetHosts')
        : undefined;

    let scenarioTimeouts: Partial<Record<DecisionScenario, number>> | undefined;
    if (d['scenarioTimeouts'] !== undefined) {
      if (!isPlainRecord(d['scenarioTimeouts'])) {
        throw new Error("Invalid 'decision.scenarioTimeouts': expected an object.");
      }
      assertAllowedKeys(
        d['scenarioTimeouts'],
        ALLOWED_DECISION_SCENARIO_KEYS,
        'decision.scenarioTimeouts',
      );
      const nextTimeouts: Partial<Record<DecisionScenario, number>> = {};
      for (const scenario of DECISION_SCENARIOS) {
        const val = d['scenarioTimeouts'][scenario];
        if (val === undefined) continue;
        nextTimeouts[scenario] = validateBoundedIntStrict(
          val,
          `decision.scenarioTimeouts.${scenario}`,
          DECISION_TIMEOUT_MIN_MS,
          DECISION_TIMEOUT_MAX_MS,
        );
      }
      if (Object.keys(nextTimeouts).length > 0) {
        scenarioTimeouts = nextTimeouts;
      }
    }

    const nextDecision: DomainDecisionPolicy = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(binding ? { binding } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(auditEnabled !== undefined ? { auditEnabled } : {}),
      ...(scenarios ? { scenarios } : {}),
      ...(safeHttpGetHosts !== undefined ? { safeHttpGetHosts } : {}),
      ...(scenarioTimeouts ? { scenarioTimeouts } : {}),
    };
    if (Object.keys(nextDecision).length > 0) {
      decision = nextDecision;
    }
  }

  let knowledgeRetrieval: DomainKnowledgeRetrievalPolicy | undefined;
  if (raw['knowledgeRetrieval'] !== undefined && raw['knowledgeRetrieval'] !== null) {
    if (!isPlainRecord(raw['knowledgeRetrieval'])) {
      throw new Error("Invalid 'knowledgeRetrieval' policy: expected an object.");
    }
    const k = raw['knowledgeRetrieval'];
    assertAllowedKeys(k, ALLOWED_KNOWLEDGE_RETRIEVAL_KEYS, 'knowledgeRetrieval');

    let enabled: boolean | undefined;
    if (k['enabled'] !== undefined) {
      if (typeof k['enabled'] !== 'boolean') {
        throw new Error("Invalid 'knowledgeRetrieval.enabled': expected a boolean.");
      }
      enabled = k['enabled'];
    }

    const timeoutMs =
      k['timeoutMs'] !== undefined
        ? validateBoundedIntStrict(
            k['timeoutMs'],
            'knowledgeRetrieval.timeoutMs',
            KNOWLEDGE_RETRIEVAL_TIMEOUT_MIN_MS,
            KNOWLEDGE_RETRIEVAL_TIMEOUT_MAX_MS,
          )
        : undefined;

    const maxWrapupHits =
      k['maxWrapupHits'] !== undefined
        ? validateBoundedIntStrict(
            k['maxWrapupHits'],
            'knowledgeRetrieval.maxWrapupHits',
            KNOWLEDGE_RETRIEVAL_MAX_HITS_MIN,
            KNOWLEDGE_RETRIEVAL_MAX_HITS_MAX,
          )
        : undefined;

    const maxKbHits =
      k['maxKbHits'] !== undefined
        ? validateBoundedIntStrict(
            k['maxKbHits'],
            'knowledgeRetrieval.maxKbHits',
            KNOWLEDGE_RETRIEVAL_MAX_HITS_MIN,
            KNOWLEDGE_RETRIEVAL_MAX_HITS_MAX,
          )
        : undefined;

    const maxContextChars =
      k['maxContextChars'] !== undefined
        ? validateBoundedIntStrict(
            k['maxContextChars'],
            'knowledgeRetrieval.maxContextChars',
            KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MIN,
            KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MAX,
          )
        : undefined;

    const maxWorkerBriefChars =
      k['maxWorkerBriefChars'] !== undefined
        ? validateBoundedIntStrict(
            k['maxWorkerBriefChars'],
            'knowledgeRetrieval.maxWorkerBriefChars',
            KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MIN,
            KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MAX,
          )
        : undefined;

    let useDecisionQuery: boolean | undefined;
    if (k['useDecisionQuery'] !== undefined) {
      if (typeof k['useDecisionQuery'] !== 'boolean') {
        throw new Error("Invalid 'knowledgeRetrieval.useDecisionQuery': expected a boolean.");
      }
      useDecisionQuery = k['useDecisionQuery'];
    }

    let includeQuickExternalKb: boolean | undefined;
    if (k['includeQuickExternalKb'] !== undefined) {
      if (typeof k['includeQuickExternalKb'] !== 'boolean') {
        throw new Error(
          "Invalid 'knowledgeRetrieval.includeQuickExternalKb': expected a boolean.",
        );
      }
      includeQuickExternalKb = k['includeQuickExternalKb'];
    }

    const nextKr: DomainKnowledgeRetrievalPolicy = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxWrapupHits !== undefined ? { maxWrapupHits } : {}),
      ...(maxKbHits !== undefined ? { maxKbHits } : {}),
      ...(maxContextChars !== undefined ? { maxContextChars } : {}),
      ...(maxWorkerBriefChars !== undefined ? { maxWorkerBriefChars } : {}),
      ...(useDecisionQuery !== undefined ? { useDecisionQuery } : {}),
      ...(includeQuickExternalKb !== undefined ? { includeQuickExternalKb } : {}),
    };
    if (Object.keys(nextKr).length > 0) {
      knowledgeRetrieval = nextKr;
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
    ...(session ? { session } : {}),
    ...(roles ? { roles } : {}),
    ...(scenarioTargets ? { scenarioTargets } : {}),
    ...(scenarioRoles ? { scenarioRoles } : {}),
    ...(council ? { council } : {}),
    ...(decision ? { decision } : {}),
    ...(knowledgeRetrieval ? { knowledgeRetrieval } : {}),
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

  const nextSession = mergeSection(
    base?.session as Record<string, unknown> | undefined,
    patch.session as Record<string, unknown> | null | undefined,
  );
  if (nextSession) merged['session'] = nextSession;

  if (patch.roles === null) {
    // cleared
  } else if (patch.roles === undefined) {
    if (base?.roles && Object.keys(base.roles).length > 0) {
      merged['roles'] = { ...base.roles };
    }
  } else {
    const nextRoles: Record<string, unknown> = { ...(base?.roles ?? {}) };
    for (const [roleId, rolePatch] of Object.entries(patch.roles)) {
      if (rolePatch === null) {
        delete nextRoles[roleId];
      } else if (rolePatch !== undefined) {
        const mergedRole = mergeSection(
          (base?.roles as Record<string, Record<string, unknown>> | undefined)?.[roleId],
          rolePatch as Record<string, unknown>,
        );
        if (mergedRole) {
          nextRoles[roleId] = mergedRole;
        } else {
          delete nextRoles[roleId];
        }
      }
    }
    if (Object.keys(nextRoles).length > 0) {
      merged['roles'] = nextRoles;
    }
  }

  const nextScenarioTargets = mergeSection(
    base?.scenarioTargets as Record<string, unknown> | undefined,
    patch.scenarioTargets as Record<string, unknown> | null | undefined,
  );
  if (nextScenarioTargets) merged['scenarioTargets'] = nextScenarioTargets;

  const nextScenarioRoles = mergeSection(
    base?.scenarioRoles as Record<string, unknown> | undefined,
    patch.scenarioRoles as Record<string, unknown> | null | undefined,
  );
  if (nextScenarioRoles) merged['scenarioRoles'] = nextScenarioRoles;

  if (patch.council === null) {
    // cleared
  } else if (patch.council === undefined) {
    if (base?.council && Object.keys(base.council).length > 0) {
      merged['council'] = { ...base.council };
    }
  } else {
    const nextCouncil: Record<string, unknown> = { ...(base?.council ?? {}) };
    if (patch.council.master === null) {
      delete nextCouncil['master'];
    } else if (patch.council.master !== undefined) {
      nextCouncil['master'] = patch.council.master;
    }
    if (patch.council.activePreset === null) {
      delete nextCouncil['activePreset'];
    } else if (patch.council.activePreset !== undefined) {
      nextCouncil['activePreset'] = patch.council.activePreset;
    }
    if (patch.council.presets === null) {
      delete nextCouncil['presets'];
    } else if (patch.council.presets !== undefined) {
      const mergedPresets = mergeSection(
        base?.council?.presets as Record<string, unknown> | undefined,
        patch.council.presets as Record<string, unknown>,
      );
      if (mergedPresets) {
        nextCouncil['presets'] = mergedPresets;
      } else {
        delete nextCouncil['presets'];
      }
    }
    if (Object.keys(nextCouncil).length > 0) {
      merged['council'] = nextCouncil;
    }
  }

  if (patch.decision === null) {
    // cleared
  } else if (patch.decision === undefined) {
    if (base?.decision && Object.keys(base.decision).length > 0) {
      merged['decision'] = { ...base.decision };
    }
  } else {
    const nextDecision: Record<string, unknown> = { ...(base?.decision ?? {}) };
    for (const [key, val] of Object.entries(patch.decision)) {
      if (key === 'scenarios') {
        const mergedScenarios = mergeSection(
          base?.decision?.scenarios as Record<string, unknown> | undefined,
          val as Record<string, unknown> | null | undefined,
        );
        if (mergedScenarios) {
          nextDecision['scenarios'] = mergedScenarios;
        } else {
          delete nextDecision['scenarios'];
        }
      } else if (key === 'scenarioTimeouts') {
        const mergedTimeouts = mergeSection(
          base?.decision?.scenarioTimeouts as Record<string, unknown> | undefined,
          val as Record<string, unknown> | null | undefined,
        );
        if (mergedTimeouts) {
          nextDecision['scenarioTimeouts'] = mergedTimeouts;
        } else {
          delete nextDecision['scenarioTimeouts'];
        }
      } else if (val === null) {
        delete nextDecision[key];
      } else if (val !== undefined) {
        nextDecision[key] = val;
      }
    }
    if (Object.keys(nextDecision).length > 0) {
      merged['decision'] = nextDecision;
    }
  }

  const nextKnowledgeRetrieval = mergeSection(
    base?.knowledgeRetrieval as Record<string, unknown> | undefined,
    patch.knowledgeRetrieval as Record<string, unknown> | null | undefined,
  );
  if (nextKnowledgeRetrieval) merged['knowledgeRetrieval'] = nextKnowledgeRetrieval;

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

  const effectiveSafeReadonlyScripts: readonly string[] | undefined =
    normalizedPolicy?.safety?.safeReadonlyScripts !== undefined
      ? normalizedPolicy.safety.safeReadonlyScripts
      : globalDefaults?.safeReadonlyScripts !== undefined
        ? normalizeSafeReadonlyScripts(globalDefaults.safeReadonlyScripts)
        : undefined;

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

  const sessionMainBinding =
    normalizedPolicy?.session?.mainBinding ?? globalDefaults?.session?.mainBinding;
  const effectiveSession: EffectiveDomainPolicy['session'] = {
    ...(sessionMainBinding ? { mainBinding: sessionMainBinding } : {}),
    mainReasoningEffort:
      normalizedPolicy?.session?.mainReasoningEffort ??
      globalDefaults?.session?.mainReasoningEffort ??
      'low',
    reasoningEffort:
      normalizedPolicy?.session?.reasoningEffort ??
      globalDefaults?.session?.reasoningEffort ??
      'medium',
    defaultSessionStyle:
      normalizedPolicy?.session?.defaultSessionStyle ??
      globalDefaults?.session?.defaultSessionStyle ??
      'sage',
    outputMode:
      normalizedPolicy?.session?.outputMode ?? globalDefaults?.session?.outputMode ?? 'standard',
    language:
      normalizedPolicy?.session?.language ?? globalDefaults?.session?.language ?? 'auto',
    injectWorkspaceContext:
      normalizedPolicy?.session?.injectWorkspaceContext ??
      globalDefaults?.session?.injectWorkspaceContext ??
      true,
    mainOffloadMaxReadonlySteps:
      normalizedPolicy?.session?.mainOffloadMaxReadonlySteps ??
      globalDefaults?.session?.mainOffloadMaxReadonlySteps ??
      5,
    mainOffloadMaxElapsedMs:
      normalizedPolicy?.session?.mainOffloadMaxElapsedMs ??
      globalDefaults?.session?.mainOffloadMaxElapsedMs ??
      25_000,
  };

  const effectiveRoles: Partial<Record<SingleBindingRoleId, DomainRoleOverride>> = {};
  for (const roleId of SINGLE_BINDING_ROLE_IDS) {
    const globalRole = globalDefaults?.roles?.[roleId];
    const domainRole = normalizedPolicy?.roles?.[roleId];
    if (!globalRole && !domainRole) continue;
    const binding = domainRole?.binding ?? globalRole?.binding;
    const fallbacks = domainRole?.fallbacks ?? globalRole?.fallbacks;
    const systemPromptOverride =
      domainRole?.systemPromptOverride ?? globalRole?.systemPromptOverride;
    const mergedRole: DomainRoleOverride = {
      ...(binding ? { binding } : {}),
      ...(fallbacks !== undefined ? { fallbacks } : {}),
      ...(systemPromptOverride ? { systemPromptOverride } : {}),
    };
    if (Object.keys(mergedRole).length > 0) {
      effectiveRoles[roleId] = mergedRole;
    }
  }

  const effectiveScenarioTargets: DomainScenarioTargetsPolicy = {
    ...(globalDefaults?.scenarioTargets ?? {}),
    ...(normalizedPolicy?.scenarioTargets ?? {}),
  };

  const effectiveScenarioRoles: DomainScenarioRolesPolicy = {
    ...(globalDefaults?.scenarioRoles ?? {}),
    ...(normalizedPolicy?.scenarioRoles ?? {}),
  };

  const baseCouncil = globalDefaults?.council ?? DEFAULT_ROLE_PROFILES_CONFIG.council;
  const domainCouncil = normalizedPolicy?.council;
  const mergedCouncilPresets: Record<string, readonly CouncilSeat[]> = {
    [DEFAULT_COUNCIL_PRESET]: [],
    ...baseCouncil.presets,
    ...(domainCouncil?.presets ?? {}),
  };
  const effectiveCouncilActivePreset =
    domainCouncil?.activePreset ?? baseCouncil.activePreset ?? DEFAULT_COUNCIL_PRESET;
  if (!mergedCouncilPresets[effectiveCouncilActivePreset]) {
    mergedCouncilPresets[effectiveCouncilActivePreset] = [];
  }
  const effectiveCouncilMaster = domainCouncil?.master ?? baseCouncil.master;
  const effectiveCouncil: CouncilConfig = {
    ...(effectiveCouncilMaster ? { master: effectiveCouncilMaster } : {}),
    activePreset: effectiveCouncilActivePreset,
    presets: mergedCouncilPresets,
  };

  const baseDecision = normalizeDecisionConfig(globalDefaults?.decision);
  const domainDecision = normalizedPolicy?.decision;
  const effectiveDecisionBinding = domainDecision?.binding ?? baseDecision.binding;
  const rawEffectiveDecisionMode = domainDecision?.mode ?? baseDecision.mode;
  const effectiveDecisionMode: DecisionMode =
    rawEffectiveDecisionMode === 'dedicated' && !effectiveDecisionBinding
      ? 'auto'
      : rawEffectiveDecisionMode;
  const mergedScenarioTimeouts: Partial<Record<DecisionScenario, number>> = {
    ...(baseDecision.scenarioTimeouts ?? {}),
    ...(domainDecision?.scenarioTimeouts ?? {}),
  };
  const effectiveDecision: DecisionConfig = {
    enabled: domainDecision?.enabled ?? baseDecision.enabled,
    mode: effectiveDecisionMode,
    ...(effectiveDecisionBinding ? { binding: effectiveDecisionBinding } : {}),
    reasoningEffort: domainDecision?.reasoningEffort ?? baseDecision.reasoningEffort,
    timeoutMs: domainDecision?.timeoutMs ?? baseDecision.timeoutMs,
    minConfidence: domainDecision?.minConfidence ?? baseDecision.minConfidence,
    auditEnabled: domainDecision?.auditEnabled ?? baseDecision.auditEnabled,
    scenarios: {
      ...baseDecision.scenarios,
      ...(domainDecision?.scenarios ?? {}),
    },
    safeHttpGetHosts: domainDecision?.safeHttpGetHosts ?? baseDecision.safeHttpGetHosts ?? [],
    ...(Object.keys(mergedScenarioTimeouts).length > 0
      ? { scenarioTimeouts: mergedScenarioTimeouts }
      : {}),
  };

  const baseKr = normalizeKnowledgeRetrievalConfig(globalDefaults?.knowledgeRetrieval);
  const domainKr = normalizedPolicy?.knowledgeRetrieval;
  const effectiveKnowledgeRetrieval: KnowledgeRetrievalConfig = {
    enabled: domainKr?.enabled ?? baseKr.enabled,
    timeoutMs: domainKr?.timeoutMs ?? baseKr.timeoutMs,
    maxWrapupHits: domainKr?.maxWrapupHits ?? baseKr.maxWrapupHits,
    maxKbHits: domainKr?.maxKbHits ?? baseKr.maxKbHits,
    maxContextChars: domainKr?.maxContextChars ?? baseKr.maxContextChars,
    maxWorkerBriefChars: domainKr?.maxWorkerBriefChars ?? baseKr.maxWorkerBriefChars,
    useDecisionQuery: domainKr?.useDecisionQuery ?? baseKr.useDecisionQuery,
    includeQuickExternalKb: domainKr?.includeQuickExternalKb ?? baseKr.includeQuickExternalKb,
  };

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
      ...(effectiveSafeReadonlyScripts !== undefined
        ? { safeReadonlyScripts: effectiveSafeReadonlyScripts }
        : {}),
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
    session: effectiveSession,
    roles: effectiveRoles,
    scenarioTargets: effectiveScenarioTargets,
    scenarioRoles: effectiveScenarioRoles,
    council: effectiveCouncil,
    decision: effectiveDecision,
    knowledgeRetrieval: effectiveKnowledgeRetrieval,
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
  if (normalized.safety?.safeReadonlyScripts !== undefined) {
    parts.push(`safeScripts=${normalized.safety.safeReadonlyScripts.length}`);
  }
  if (normalized.review?.requiredBeforeDelivery) parts.push('review=required');
  if (normalized.review?.engine) parts.push(`reviewEngine=${normalized.review.engine}`);
  if (normalized.postCompletion?.requireTrackerUpdate) parts.push('tracker=required');
  if (normalized.session) {
    if (normalized.session.mainBinding) parts.push('mainBinding');
    if (normalized.session.outputMode) parts.push(`output=${normalized.session.outputMode}`);
    if (normalized.session.language) parts.push(`lang=${normalized.session.language}`);
    if (normalized.session.defaultSessionStyle) {
      parts.push(`style=${normalized.session.defaultSessionStyle}`);
    }
    if (normalized.session.reasoningEffort) {
      parts.push(`effort=${normalized.session.reasoningEffort}`);
    }
    if (normalized.session.mainReasoningEffort) {
      parts.push(`mainEffort=${normalized.session.mainReasoningEffort}`);
    }
    if (normalized.session.injectWorkspaceContext !== undefined) {
      parts.push(`wsCtx=${normalized.session.injectWorkspaceContext ? 'on' : 'off'}`);
    }
    if (
      normalized.session.mainOffloadMaxReadonlySteps !== undefined ||
      normalized.session.mainOffloadMaxElapsedMs !== undefined
    ) {
      parts.push('offload');
    }
  }
  if (normalized.roles && Object.keys(normalized.roles).length > 0) {
    parts.push(`roles=${Object.keys(normalized.roles).length}`);
  }
  const scenarioCount = new Set([
    ...Object.keys(normalized.scenarioTargets ?? {}),
    ...Object.keys(normalized.scenarioRoles ?? {}),
  ]).size;
  if (scenarioCount > 0) {
    parts.push(`scenarios=${scenarioCount}`);
  }
  if (normalized.council) {
    parts.push('council');
  }
  if (normalized.decision) {
    parts.push(
      `decision=${normalized.decision.enabled === false ? 'off' : (normalized.decision.mode ?? 'custom')}`,
    );
  }
  if (normalized.knowledgeRetrieval) {
    parts.push(
      `kbRetrieval=${normalized.knowledgeRetrieval.enabled === false ? 'off' : 'custom'}`,
    );
  }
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


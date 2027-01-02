import type { HarnixSettings, HarnessKind, HarnessUsage } from 'harnix';
import type { DomainPolicy } from './domain-policy.js';
import type { LanguagePreference } from './i18n.js';
import type { WorkSessionKnowledgeRetrievalSnapshot } from './knowledge-retrieval.js';
import type { OutputMode } from './output-mode.js';
import {
  SINGLE_BINDING_ROLE_IDS,
  sanitizeRoleBinding,
  type RoleDelegationMode,
  type RoleDelegationStatus,
  type RoleId,
  type SingleBindingRoleId,
  type SpecialistRoleId,
} from './roles.js';
import type {
  SessionStyle,
  TaskComplexity,
  WorkflowStep,
  WorkSessionPolicy,
  WorkSessionStatus,
} from './work-session-state-machine.js';
import type { WorktreeInfo } from './worktree.js';

export type PluginToolTier = 'readonly' | 'tracking' | 'orchestrator_plan' | 'side_effect';

export {
  buildDomainPolicyPromptLines,
  DOMAIN_DANGER_GUARD_MODES,
  DOMAIN_DELIVERY_MODES,
  DOMAIN_MERGE_STRATEGIES,
  formatDomainPolicySummary,
  isDomainDangerGuardMode,
  isDomainDeliveryMode,
  isDomainMergeStrategy,
  isEmptyDomainPolicy,
  mergeDomainPolicy,
  normalizeStoredDomainPolicy,
  parseDomainDangerGuardMode,
  parseDomainDangerGuardModeStrict,
  parseDomainDeliveryMode,
  parseDomainDeliveryModeStrict,
  parseDomainMergeStrategy,
  parseDomainMergeStrategyStrict,
  resolveEffectiveDomainPolicy,
  validateDomainPolicy,
  type DomainCouncilPolicy,
  type DomainCouncilPolicyPatch,
  type DomainDangerGuardMode,
  type DomainDecisionPolicy,
  type DomainDecisionPolicyPatch,
  type DomainDeliveryMode,
  type DomainDeliveryPolicy,
  type DomainDeliveryPolicyPatch,
  type DomainKnowledgeRetrievalPolicy,
  type DomainKnowledgeRetrievalPolicyPatch,
  type DomainMergeStrategy,
  type DomainPolicy,
  type DomainPolicyPatch,
  type DomainPostCompletionPolicy,
  type DomainPostCompletionPolicyPatch,
  type DomainReviewPolicy,
  type DomainReviewPolicyPatch,
  type DomainRoleOverride,
  type DomainRoleOverridePatch,
  type DomainRolesPolicy,
  type DomainRolesPolicyPatch,
  type DomainSafetyPolicy,
  type DomainSafetyPolicyPatch,
  type DomainScenarioRolesPolicy,
  type DomainScenarioRolesPolicyPatch,
  type DomainScenarioTargetsPolicy,
  type DomainScenarioTargetsPolicyPatch,
  type DomainSessionPolicy,
  type DomainSessionPolicyPatch,
  type EffectiveDomainPolicy,
  type GlobalDomainPolicyDefaults,
} from './domain-policy.js';

export {
  ALL_PROMPT_TARGET_KEYS,
  buildPromptOverrideTargetPatch,
  composePromptWithOverrides,
  COUNCIL_PROMPT_TARGETS,
  countPromptOverrides,
  DEFAULT_PROMPT_OVERRIDE_MODE,
  formatPromptTarget,
  getPromptOverrideFromMap,
  isCouncilPromptTarget,
  isEmptyPromptOverrideMap,
  isPromptOverrideMode,
  isPromptTargetKey,
  listPromptOverrideMapEntries,
  MAX_PROMPT_OVERRIDE_CHARS,
  mergePromptOverrideMaps,
  normalizePromptOverride,
  normalizePromptOverrideMap,
  parsePromptOverrideMode,
  parsePromptOverrideModeStrict,
  parsePromptTarget,
  parsePromptTargetStrict,
  PROMPT_OVERRIDE_MODES,
  PROMPT_OVERRIDES_SETTING_KEY,
  setPromptOverrideInMap,
  unsetPromptOverrideInMap,
  validatePromptOverride,
  validatePromptOverrideMap,
  type ComposePromptWithOverridesInput,
  type CouncilPromptOverrideMap,
  type CouncilPromptOverrideMapPatch,
  type CouncilPromptTarget,
  type ParsedPromptTarget,
  type PromptOverride,
  type PromptOverrideMap,
  type PromptOverrideMapEntry,
  type PromptOverrideMapPatch,
  type PromptOverrideMode,
  type PromptTargetKey,
} from './prompt-overrides.js';

export type { OutputMode } from './output-mode.js';
export {
  aggregateTokenUsage,
  EMPTY_TOKEN_USAGE_STATS,
  EMPTY_WORK_SESSION_TOKEN_USAGE_SUMMARY,
  formatTokenUsageCompact,
  formatTokenUsageDetailed,
  formatWorkSessionUsageBreakdown,
  mergeLiveHarnessUsage,
  mergeTokenUsageStats,
  normalizeUsageRecord,
  sumHarnessUsages,
  type FormatTokenUsageCompactOptions,
  type TokenUsageStats,
  type UsageRecordInput,
  type WorkSessionTokenUsageSummary,
} from './token-usage.js';
export {
  DEFAULT_FALLBACK_LOCALE,
  DEFAULT_LANGUAGE_PREFERENCE,
  detectSystemLocale,
  getActiveLocale,
  isLanguagePreference,
  isLocale,
  LANGUAGE_PREFERENCES,
  normalizeLanguagePreference,
  onLocaleChange,
  parseLanguagePreference,
  parseLocale,
  requireLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  SUPPORTED_LOCALES,
  toggleLocale,
  withLocale,
  type LanguagePreference,
  type Locale,
  type LocaleResolutionSource,
  type ResolvedLocaleInfo,
  type ResolveLocaleOptions,
} from './i18n.js';
export { ConcurrencySemaphore } from './concurrency.js';
export {
  buildDynamicStageRail,
  buildWorkflowStepRail,
  canTransitionWorkSession,
  DEFAULT_SESSION_STYLE,
  DEFAULT_WORK_SESSION_POLICY,
  detectEmptyOrInterruptedTurn,
  evaluateWorkSessionTransition,
  formatWorkSessionPolicyCompact,
  getAllowedNextWorkSessionStatuses,
  inferDefaultComplexityForPreset,
  isAbortError,
  isBenignReadOnlyShellDenial,
  isClosedWorkSessionStatus,
  isOnlyBenignReadOnlyShellDenials,
  isSessionStyle,
  isTaskComplexity,
  isWorkflowStepGate,
  isWorkflowStepStatus,
  isWorkSessionPhaseGate,
  isWorkSessionPreset,
  isWorkSessionStatus,
  isWorkSessionVerificationMode,
  isWorkSessionWorkspaceWriteGated,
  mapLegacyTaskStatusToWorkSessionStatus,
  normalizeSessionStyle,
  normalizeStoredWorkflowSteps,
  normalizeStoredWorkSessionPolicy,
  normalizeTaskComplexity,
  parseSessionStyleStrict,
  parseTaskComplexityStrict,
  parseWorkSessionPhaseGateStrict,
  parseWorkSessionPresetStrict,
  parseWorkSessionStatusStrict,
  parseWorkSessionVerificationModeStrict,
  resolveEffectiveComplexity,
  resolveEffectivePhaseGate,
  resolveWorkSessionConfirmationStage,
  resolveWorkSessionPolicy,
  SESSION_STYLES,
  TASK_COMPLEXITIES,
  VALID_WORK_SESSION_TRANSITIONS,
  WORKFLOW_STEP_GATES,
  WORKFLOW_STEP_STATUSES,
  WORK_SESSION_PHASE_GATES,
  WORK_SESSION_PRESETS,
  WORK_SESSION_STATUSES,
  WORK_SESSION_VERIFICATION_MODES,
  type DynamicStageNode,
  type EmptyOrInterruptedTurnInput,
  type SessionStyle,
  type TaskComplexity,
  type WorkflowStep,
  type WorkflowStepGate,
  type WorkflowStepStatus,
  type WorkSessionConfirmationStage,
  type WorkSessionGateContext,
  type WorkSessionPhaseGate,
  type WorkSessionPolicy,
  type WorkSessionPolicyPatch,
  type WorkSessionPreset,
  type WorkSessionStatus,
  type WorkSessionTransitionActor,
  type WorkSessionTransitionContext,
  type WorkSessionTransitionEvaluation,
  type WorkSessionTransitionRecord,
  type WorkSessionVerificationMode,
} from './work-session-state-machine.js';
export {
  buildAcpShapeGuardrailUnlockedDirective,
  buildAcpTurnPhaseGateDirective,
  buildDangerousActionGuardLines,
  buildDeliveryWrapupProtocolLines,
  buildInitialWorkflowSteps,
  buildNonInteractiveCliDisciplineLines,
  buildWorkflowStepsPromptLines,
  buildWorkSessionPresetSystemDirective,
  formatWorkSessionPresetBadge,
  GENERIC_COMPLEXITY_STEP_TEMPLATES,
  getActiveWorkflowStep,
  getLocalizedWorkSessionPresetDescription,
  getLocalizedWorkSessionPresetRouteReason,
  getWorkflowStepTemplates,
  getWorkSessionLaunchPreset,
  hasExplicitPresetLaunchTitle,
  isWorkSessionLaunchPresetCommand,
  listIncompleteRequiredWorkflowSteps,
  mergeWorkflowStepsForPolicyChange,
  parsePresetLaunchArgs,
  resolvePresetLaunchConfig,
  WORKFLOW_STEP_PRESET_TEMPLATES,
  WORK_SESSION_LAUNCH_PRESET_MAP,
  WORK_SESSION_LAUNCH_PRESETS,
  type ParsedPresetLaunchArgs,
  type ResolvedPresetLaunchConfig,
  type WorkflowStepTemplate,
  type WorkSessionLaunchPresetSpec,
} from './work-session-presets.js';
export {
  classifyReadOnlyShellCommand,
  extractShellCommandFromRequest,
  isSafeReadOnlyShellCommand,
  isStrictReadOnlyShellCommand,
  type ReadOnlyShellCheckResult,
  type ReadOnlyShellRejectCode,
} from './readonly-shell.js';
export {
  clampDecisionTimeoutMs,
  confidenceRank,
  DECISION_CONFIDENCES,
  DECISION_FEEDBACKS,
  DECISION_MODES,
  DECISION_SCENARIO_DESCRIPTIONS,
  DECISION_SCENARIOS,
  DECISION_SOURCES,
  DECISION_TIMEOUT_MAX_MS,
  DECISION_TIMEOUT_MIN_MS,
  DEFAULT_ACP_DECISION_TIMEOUT_MS,
  DEFAULT_DECISION_CONFIG,
  DEFAULT_DECISION_SCENARIOS,
  DEFAULT_DECISION_TIMEOUT_MS,
  extractJsonObjectFromText,
  isDecisionConfidence,
  isDecisionFeedback,
  isDecisionMode,
  isDecisionScenario,
  isDecisionSource,
  meetsMinConfidence,
  normalizeDecisionConfig,
  ORC_DECISION_MARKER,
  parseDecisionConfidenceStrict,
  parseDecisionModeStrict,
  parseDecisionScenarioStrict,
  type CreateDecisionLogInput,
  type DangerGuardDecision,
  type DecisionConfidence,
  type DecisionConfig,
  type DecisionConfigPatch,
  type DecisionFeedback,
  type DecisionLogRecord,
  type DecisionMode,
  type DecisionOutcome,
  type DecisionScenario,
  type DecisionScenarioStats,
  type DecisionScenarioToggles,
  type DecisionSource,
  type DecisionStatsSummary,
  HANDOFF_DELIVERABLE_KINDS,
  type HandoffDeliverableKind,
  type HandoffDistillDecision,
  type HandoffDistillDeliverable,
  type HandoffDistillDisposition,
  type HandoffDistillQuickAction,
  type KnowledgeQueryDecision,
  type MainOffloadDecision,
  type MainRouteAction,
  type MainRouteDecision,
  type SessionTitleDecision,
  type TaskHealthDecision,
} from './decision.js';
export {
  classifyDeliverableKind,
  clipPreservingDeliverablesAndUsage,
  extractDeliverablesFromText,
  extractInboxActionableItems,
  extractUsageBulletsFromText,
  extractUsageSectionFromRawText,
  formatDeliverableBullet,
  isNoiseArtifact,
  mergeDeliverables,
  normalizeDeliverableUrlKey,
  sanitizeArtifacts,
  splitTopLevelArtifactList,
  type InboxActionableItem,
  type InboxActionableItemKind,
} from './handoff-content.js';
export {
  assessAllDangerousActions,
  assessDangerousAction,
  DANGEROUS_ACTION_CATEGORIES,
  DANGEROUS_INFERRED_KIND_PREFIX,
  formatDangerousInferredKind,
  isDangerousInferredKind,
  isSafeWorkspaceTmpRemovalCommand,
  parseDangerousCategoryFromKind,
  type AssessDangerousActionOptions,
  type DangerousActionAssessment,
  type DangerousActionCategory,
  type DetailedDangerousActionAssessment,
  type TurnDangerGrantMatcherId,
} from './dangerous-actions.js';
export {
  buildRedactedPermissionRequestedPayload,
  createPermissionPolicyHandler,
  DEFAULT_TURN_DANGER_GRANT_MAX_USES,
  DEFAULT_TURN_DANGER_GRANT_TTL_MS,
  evaluateIpcPluginPermission,
  extractSafeRemotePublishScopes,
  inferTurnDangerGrantsFromUserConfirmation,
  MAX_PERMISSION_INPUT_KEYS,
  MAX_PERMISSION_OPTION_KINDS,
  MAX_PERMISSION_SUMMARY_CHARS,
  MAX_SESSION_APPROVAL_ENTRIES,
  redactPermissionSummary,
  resolveEffectivePluginToolRequest,
  SessionApprovalStore,
  TURN_DANGER_GRANT_MATCHERS,
  TurnDangerGrantStore,
  type ApprovalScope,
  type DangerScopeTarget,
  type EffectivePluginToolRequest,
  type GreyZoneDangerAssessor,
  type InferTurnDangerGrantInput,
  type InteractivePermissionAnswer,
  type InteractivePermissionPrompt,
  type InteractivePermissionPromptMeta,
  type IpcPluginPermissionInput,
  type IpcPluginPermissionResult,
  type MainReadonlyGuard,
  type PermissionPolicyOptions,
  type PluginToolPermissionMeta,
  type RedactedPermissionRequestedPayload,
  type RemotePublishScopeExtraction,
  type TurnDangerGrant,
  type TurnDangerGrantMatcher,
  type TurnDangerGrantScope,
  type TurnDangerGrantSpec,
} from './permission-policy.js';
export {
  buildSessionWorktreeNames,
  buildWorktreePolicyLines,
  formatWorktreeShortBadge,
  isWorktreeStatus,
  normalizeStoredWorktree,
  parseWorktreeEnvFlag,
  sanitizeCustomBranchName,
  shouldAutoProvisionWorktree,
  slugifyWorktreeSegment,
  WORKTREE_STATUSES,
  type WorktreeDirectiveOptions,
  type WorktreeInfo,
  type WorktreeNamePair,
  type WorktreeStatus,
} from './worktree.js';
export {
  extractSuggestedSessionTitle,
  findReferencedSessionCodes,
  resolveWorkSessionQueryFromList,
  scoreWorkSessionCandidate,
  searchWorkSessionCandidates,
  type WorkSessionQueryResolution,
  type WorkSessionSearchCandidate,
  type WorkSessionSearchMatch,
} from './work-session-search.js';
export {
  buildDynamicEffortOptions,
  DEFAULT_AGENT_PRESETS_CONFIG,
  doesBindingMatchPreset,
  filterAgentPresetsForDomain,
  findMatchingAgentPreset,
  formatAgentPresetSpec,
  getNextAgentPreset,
  isAgentPresetAllowedInDomain,
  isReasoningEffort,
  normalizeAgentPresetDomains,
  normalizeAgentPresetId,
  normalizeAgentPresetsConfig,
  normalizeReasoningEffort,
  parsePresetReference,
  parseReasoningEffortStrict,
  REASONING_EFFORT_OPTIONS,
  REASONING_EFFORTS,
  RESERVED_AGENT_PRESET_IDS,
  stripBindingPermission,
  toAgentPresetBinding,
  type ActiveAgentStateForPresetMatch,
  type AgentPreset,
  type AgentPresetsConfig,
  type DynamicEffortChoice,
  type ReasoningEffortOption,
} from './agent-presets.js';
export {
  CREDENTIAL_HELPER_NEGATIVE_TTL_MAX_MS,
  CREDENTIAL_HELPER_NEGATIVE_TTL_MIN_MS,
  CREDENTIAL_HELPER_TIMEOUT_MAX_MS,
  CREDENTIAL_HELPER_TIMEOUT_MIN_MS,
  CREDENTIAL_HELPER_TTL_MAX_MS,
  CREDENTIAL_HELPER_TTL_MIN_MS,
  CREDENTIAL_HELPERS_SETTING_KEY,
  CREDENTIAL_SCHEME_PATTERN,
  DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS,
  DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
  DEFAULT_CREDENTIAL_HELPER_TTL_MS,
  DEFAULT_CREDENTIAL_HELPERS_CONFIG,
  expandCredentialHelperArgs,
  isExternalSecretRef,
  isReservedCredentialScheme,
  isValidCredentialScheme,
  normalizeCredentialHelpersConfig,
  parseSecretRefScheme,
  RESERVED_CREDENTIAL_SCHEMES,
  validateCredentialHelperInput,
  type CredentialHelperConfig,
  type CredentialHelperInput,
  type CredentialHelpersConfig,
  type CredentialHelperTestResult,
  type ReservedCredentialScheme,
} from './credential-helper.js';
export {
  DEFAULT_KNOWLEDGE_REGISTRY_CONFIG,
  formatKnowledgeKeySource,
  isBuiltinKnowledgeProviderKind,
  isKnowledgeProviderKind,
  isKnowledgeSearchMode,
  isKnowledgeSourceAvailableInDomain,
  isKnowledgeVisibility,
  isKnowledgeWriteMode,
  KNOWLEDGE_PROVIDER_KIND_PATTERN,
  KNOWLEDGE_PROVIDER_KINDS,
  KNOWLEDGE_SEARCH_MODES,
  KNOWLEDGE_VISIBILITIES,
  KNOWLEDGE_WRITE_MODES,
  normalizeKnowledgeSourceId,
  parseKnowledgeProviderKindStrict,
  parseKnowledgeSearchModeStrict,
  parseKnowledgeVisibilityStrict,
  parseKnowledgeWriteModeStrict,
  preflightKnowledgeWrite,
  resolveEffectiveKnowledgeSpace,
  type BuiltinKnowledgeProviderKind,
  type CreateKnowledgeSourceInput,
  type KnowledgeAdapter,
  type KnowledgeAdapterRuntimeContext,
  type KnowledgeCapabilities,
  type KnowledgeDocRef,
  type KnowledgeDocument,
  type KnowledgeHealthResult,
  type KnowledgeProviderKind,
  type KnowledgeRegistryConfig,
  type KnowledgeSearchHit,
  type KnowledgeSearchMode,
  type KnowledgeSearchQuery,
  type KnowledgeSearchResponse,
  type KnowledgeSourceConfig,
  type KnowledgeSpace,
  type KnowledgeVisibility,
  type KnowledgeWriteInput,
  type KnowledgeWriteMode,
  type KnowledgeWritePreflightResult,
  type KnowledgeWriteResult,
  type UpdateKnowledgeSourceInput,
} from './knowledge.js';
export {
  DEFAULT_KNOWLEDGE_RETRIEVAL_CONFIG,
  DEFAULT_KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS,
  DEFAULT_KNOWLEDGE_RETRIEVAL_MAX_KB_HITS,
  DEFAULT_KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS,
  DEFAULT_KNOWLEDGE_RETRIEVAL_MAX_WRAPUP_HITS,
  DEFAULT_KNOWLEDGE_RETRIEVAL_TIMEOUT_MS,
  extractHeuristicRetrievalQueries,
  formatKnowledgeRetrievalContextBlock,
  formatKnowledgeRetrievalTransitionNote,
  formatKnowledgeRetrievalWorkerBriefBlock,
  KNOWLEDGE_RETRIEVAL_HIT_CATEGORIES,
  KNOWLEDGE_RETRIEVAL_HIT_KINDS,
  KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MAX,
  KNOWLEDGE_RETRIEVAL_MAX_CONTEXT_CHARS_MIN,
  KNOWLEDGE_RETRIEVAL_MAX_HITS_MAX,
  KNOWLEDGE_RETRIEVAL_MAX_HITS_MIN,
  KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MAX,
  KNOWLEDGE_RETRIEVAL_MAX_WORKER_BRIEF_CHARS_MIN,
  KNOWLEDGE_RETRIEVAL_QUERY_SOURCES,
  KNOWLEDGE_RETRIEVAL_TIMEOUT_MAX_MS,
  KNOWLEDGE_RETRIEVAL_TIMEOUT_MIN_MS,
  KNOWLEDGE_SOURCE_OBSERVATION_STATUSES,
  normalizeKnowledgeRetrievalConfig,
  normalizeStoredKnowledgeRetrievalSnapshot,
  scoreWrapupRelevance,
  type HeuristicRetrievalQueryInput,
  type HeuristicRetrievalQueryResult,
  type KnowledgeRetrievalConfig,
  type KnowledgeRetrievalConfigPatch,
  type KnowledgeRetrievalHit,
  type KnowledgeRetrievalHitCategory,
  type KnowledgeRetrievalHitKind,
  type KnowledgeRetrievalQuerySource,
  type KnowledgeSourceObservation,
  type KnowledgeSourceObservationStatus,
  type ScoreWrapupRelevanceOptions,
  type WorkSessionKnowledgeRetrievalSnapshot,
} from './knowledge-retrieval.js';
export {
  buildPostCompletionPrompt,
  DEFAULT_POST_COMPLETION_CONFIG,
  DEFAULT_POST_COMPLETION_ISSUE_REPO,
  formatPostCompletionActionsCommand,
  formatPostCompletionActionsId,
  formatPostCompletionActionsLabelEn,
  formatPostCompletionActionsLabelZh,
  isAutoWrapRequestedFromReply,
  isPostCompletionActionKind,
  normalizePostCompletionActions,
  normalizePostCompletionConfig,
  parsePostCompletionAction,
  parsePostCompletionActions,
  parsePostCompletionActionStrict,
  POST_COMPLETION_ACTION_SPECS,
  POST_COMPLETION_ACTIONS,
  type BuildPostCompletionPromptInput,
  type PostCompletionActionKind,
  type PostCompletionActionSpec,
  type PostCompletionConfig,
  type PostCompletionConfigPatch,
  type PostCompletionDiagnosticSummary,
  type PostCompletionHookConfig,
} from './post-completion.js';
export {
  getRoleBindingIdentity,
  getRoleProfileCandidates,
  inferDefaultSpecialistRole,
  isRoleId,
  isSingleBindingRoleId,
  isSpecialistRoleId,
  normalizeRoleId,
  normalizeSpecialistRoleId,
  parseRoleAssignReference,
  sanitizeRoleBinding,
  type CouncilConfig,
  type CouncilRunPayload,
  type CouncilSeat,
  type CouncilSeatResult,
  type RoleBindingProfile,
  type RoleDelegationMode,
  type RoleDelegationRecord,
  type RoleDelegationStatus,
  type RoleId,
  type RolePermissionPolicy,
  type RoleProfilesConfig,
  type RoleSpec,
  type SingleBindingRoleId,
  type SpecialistRoleId,
} from './roles.js';
export {
  BUILT_IN_SCENARIO_SPECS,
  isLlmScenarioId,
  LLM_SCENARIO_IDS,
  normalizeScenarioRoles,
  normalizeScenarioTargets,
  parseLlmScenarioIdStrict,
  validateScenarioRoleOverride,
  validateScenarioTargetOverride,
  type LlmScenarioId,
  type ScenarioRoleOverrideValidation,
  type ScenarioSpec,
  type ScenarioTargetKind,
  type ScenarioTargetOverride,
  type ScenarioTargetOverrideValidation,
} from './scenarios.js';

export const PERMISSION_MODES = ['readonly', 'ask', 'auto'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export type ProviderKind = 'openai-compatible' | 'anthropic';

export const DELIVERY_MODES = ['confirm_all', 'auto_local_confirm_remote'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];
export const DEFAULT_DELIVERY_MODE: DeliveryMode = 'auto_local_confirm_remote';

export function isDeliveryMode(value: unknown): value is DeliveryMode {
  return typeof value === 'string' && (DELIVERY_MODES as readonly string[]).includes(value);
}

export function parseDeliveryMode(raw: unknown): DeliveryMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/-/gu, '_');
  if (isDeliveryMode(cleaned)) return cleaned;
  if (cleaned === 'confirm') return 'confirm_all';
  if (cleaned === 'auto_local') return 'auto_local_confirm_remote';
  return undefined;
}

export function normalizeDeliveryMode(
  raw: unknown,
  fallback: DeliveryMode = DEFAULT_DELIVERY_MODE,
): DeliveryMode {
  return parseDeliveryMode(raw) ?? fallback;
}

export function parseDeliveryModeStrict(raw: string): DeliveryMode {
  const parsed = parseDeliveryMode(raw);
  if (!parsed) {
    throw new Error(
      `Invalid delivery mode '${raw}'. Expected one of: ${DELIVERY_MODES.join(', ')}.`,
    );
  }
  return parsed;
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
}

export function normalizePermissionMode(raw: unknown): PermissionMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return isPermissionMode(cleaned) ? cleaned : undefined;
}

export function parsePermissionModeStrict(raw: string): PermissionMode {
  const normalized = normalizePermissionMode(raw);
  if (!normalized) {
    throw new Error(
      `Invalid permission mode '${raw}'. Expected one of: ${PERMISSION_MODES.join(', ')}.`,
    );
  }
  return normalized;
}

export type ReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type MainReasoningEffort = ReasoningEffort | 'inherit';

export function isMainReasoningEffort(value: unknown): value is MainReasoningEffort {
  return (
    value === 'inherit' ||
    value === 'off' ||
    value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  );
}

export function parseMainReasoningEffortStrict(raw: string): MainReasoningEffort {
  const cleaned = raw.trim().toLowerCase();
  if (!isMainReasoningEffort(cleaned)) {
    throw new Error(
      `Invalid main reasoning effort '${raw}'. Expected one of: off, minimal, low, medium, high, xhigh, max, inherit.`,
    );
  }
  return cleaned;
}

export const BOARD_TABS = ['sessions', 'tasks', 'archive'] as const;
export type BoardTab = (typeof BOARD_TABS)[number];
export type SessionArchiveFilter = 'exclude' | 'only' | 'all';

export interface AgentBinding {
  readonly harnessKind: HarnessKind;
  readonly providerId?: string;
  readonly acpAgentId?: string;
  readonly model?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
}

export type LlmHarnessKind = 'native' | 'pi';

export interface ModelMetadataSummary {
  readonly contextWindow?: number;
  readonly outputLimit?: number;
  readonly reasoning?: boolean;
  readonly reasoningEfforts?: readonly string[];
}

export const MAIN_OFFLOAD_STEP_MIN = 1;
export const MAIN_OFFLOAD_STEP_MAX = 50;
export const MAIN_OFFLOAD_ELAPSED_MIN_MS = 5_000;
export const MAIN_OFFLOAD_ELAPSED_MAX_MS = 300_000;

export function clampMainOffloadSteps(value: unknown, fallback = 5): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(MAIN_OFFLOAD_STEP_MIN, Math.min(MAIN_OFFLOAD_STEP_MAX, n));
}

export function clampMainOffloadElapsedMs(value: unknown, fallback = 25_000): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(MAIN_OFFLOAD_ELAPSED_MIN_MS, Math.min(MAIN_OFFLOAD_ELAPSED_MAX_MS, n));
}

export const MAX_SAFE_READONLY_SCRIPTS = 64;

export function normalizeSafeReadonlyScripts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_SAFE_READONLY_SCRIPTS) break;
  }
  return out;
}

export interface UiPreferences {
  readonly reasoningEffort: ReasoningEffort;
  readonly mainReasoningEffort: MainReasoningEffort;
  readonly mainBinding?: AgentBinding;
  readonly mainOffloadMaxReadonlySteps: number;
  readonly mainOffloadMaxElapsedMs: number;
  readonly permissionMode: PermissionMode;
  readonly deliveryMode: DeliveryMode;
  readonly dangerGuard: boolean;
  readonly safeReadonlyScripts?: readonly string[];
  readonly useWorktree: boolean;
  readonly outputMode: OutputMode;
  readonly language: LanguagePreference;
  readonly injectWorkspaceContext: boolean;
  readonly expandDetails: boolean;
  readonly activeProviderId?: string;
  readonly llmHarnessKind: LlmHarnessKind;
  readonly defaultSessionStyle: SessionStyle;
  readonly lastBoardTab?: BoardTab;
  readonly showSessionSidebar: boolean;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  reasoningEffort: 'medium',
  mainReasoningEffort: 'low',
  mainOffloadMaxReadonlySteps: 5,
  mainOffloadMaxElapsedMs: 25_000,
  permissionMode: 'ask',
  deliveryMode: DEFAULT_DELIVERY_MODE,
  dangerGuard: true,
  safeReadonlyScripts: [],
  useWorktree: true,
  outputMode: 'standard',
  language: 'auto',
  injectWorkspaceContext: true,
  expandDetails: false,
  llmHarnessKind: 'native',
  defaultSessionStyle: 'sage',
  lastBoardTab: 'sessions',
  showSessionSidebar: true,
};

export interface Domain {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly defaultCwd?: string;
  readonly systemPrompt?: string;
  readonly defaultBinding?: AgentBinding;
  readonly allowedProviders?: readonly string[];
  readonly envPassthrough?: readonly string[];
  readonly policy?: DomainPolicy;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateDomainInput {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly defaultCwd?: string;
  readonly systemPrompt?: string;
  readonly defaultBinding?: AgentBinding;
  readonly allowedProviders?: readonly string[];
  readonly envPassthrough?: readonly string[];
  readonly policy?: DomainPolicy;
}

export interface UpdateDomainInput {
  readonly name?: string;
  readonly description?: string;
  readonly defaultCwd?: string | null;
  readonly systemPrompt?: string | null;
  readonly defaultBinding?: AgentBinding | null;
  readonly allowedProviders?: readonly string[] | null;
  readonly envPassthrough?: readonly string[] | null;
  readonly policy?: DomainPolicy | null;
}

export interface DeleteDomainOptions {
  readonly reassignTo?: string;
  readonly force?: boolean;
}

export interface DeleteDomainResult {
  readonly deletedSlug: string;
  readonly deletedId: string;
  readonly reassignedToSlug?: string;
  readonly reassignedWorkSessions: number;
  readonly reassignedSessions: number;
}

export interface RenameDomainOptions {
  readonly name?: string;
}

export interface RenameDomainResult {
  readonly oldSlug: string;
  readonly newSlug: string;
  readonly domain: Domain;
}

export interface ProviderConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateProviderInput {
  readonly id: string;
  readonly name: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly defaultModel: string;
  readonly models?: readonly string[];
  readonly enabled?: boolean;
}

/**
 * Layer-aligned conversation transcript kinds:
 * - `main`: Layer 1 single-active Main Command Deck transcript
 * - `work`: Layer 2 WorkSession conversation transcript (1:1 with `work_sessions`)
 * - `task_worker`: Layer 3 on-demand executable SessionTask worker transcript
 */
export type SessionKind = 'main' | 'work' | 'task_worker';

export interface Session {
  readonly id: string;
  readonly domainId: string;
  readonly kind: SessionKind;
  readonly workSessionId?: string;
  readonly sessionTaskId?: string;
  readonly title: string;
  readonly binding?: AgentBinding;
  readonly acpSessionId?: string;
  readonly cwd: string;
  readonly orcVersion?: string;
  readonly orcCommit?: string;
  readonly lastOrcVersion?: string;
  readonly lastOrcCommit?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type StoredUsage = HarnessUsage & {
  readonly externalContext?: boolean;
};

export interface SessionUsageSummary {
  readonly messageCount: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly cacheHitRate?: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly runCount?: number;
  readonly contextTokens: number;
  readonly contextWindow?: number;
}

export interface StoredMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly role: MessageRole;
  readonly content: string;
  readonly thinking?: string;
  readonly toolCalls?: readonly unknown[];
  readonly usage?: StoredUsage;
  readonly createdAt: string;
}

export interface PlanSections {
  readonly analysis: string;
  readonly steps: string;
  readonly risks: string;
  readonly acceptance: string;
}

export type SessionPlanStatus = 'draft' | 'approved' | 'superseded';

export interface SessionPlan {
  readonly id: string;
  readonly workSessionId: string;
  readonly version: number;
  readonly markdown: string;
  readonly sections: PlanSections;
  readonly status: SessionPlanStatus;
  readonly createdAt: string;
}

export const ROLE_FAILOVER_REASONS = [
  'quota_exhausted',
  'unrecoverable_error',
  'retry_exhausted',
] as const;
export type RoleFailoverReason = (typeof ROLE_FAILOVER_REASONS)[number];

export function isRoleFailoverReason(value: unknown): value is RoleFailoverReason {
  return (
    typeof value === 'string' &&
    (ROLE_FAILOVER_REASONS as readonly string[]).includes(value)
  );
}

export interface RoleFailoverTransition {
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly fromBinding: AgentBinding;
  readonly toBinding: AgentBinding;
  readonly reason: RoleFailoverReason;
  readonly error: string;
  readonly taskKey?: string;
  readonly attemptsConsumed?: number;
  readonly switchedAt: string;
}

export interface RoleSessionFailoverState {
  readonly activeCandidateIndex: number;
  readonly activeBinding: AgentBinding;
  readonly attemptedBindings: readonly AgentBinding[];
  readonly transitions: readonly RoleFailoverTransition[];
  readonly updatedAt: string;
}

export type WorkSessionRoleFailoverMap = Readonly<
  Partial<Record<SingleBindingRoleId, RoleSessionFailoverState>>
>;

export function normalizeStoredRoleFailoverState(
  raw: unknown,
): WorkSessionRoleFailoverMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const out: Partial<Record<SingleBindingRoleId, RoleSessionFailoverState>> = {};

  for (const roleId of SINGLE_BINDING_ROLE_IDS) {
    const entry = record[roleId];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const rawIdx = e['activeCandidateIndex'];
    if (typeof rawIdx !== 'number' || !Number.isInteger(rawIdx) || rawIdx < 0) continue;
    const activeBinding = sanitizeRoleBinding(e['activeBinding']);
    if (!activeBinding) continue;

    const attemptedBindings: AgentBinding[] = [];
    if (Array.isArray(e['attemptedBindings'])) {
      for (const item of e['attemptedBindings']) {
        const sanitized = sanitizeRoleBinding(item);
        if (sanitized) attemptedBindings.push(sanitized);
      }
    }
    if (attemptedBindings.length === 0) {
      attemptedBindings.push(activeBinding);
    }

    const transitions: RoleFailoverTransition[] = [];
    if (Array.isArray(e['transitions'])) {
      for (const rawTr of e['transitions']) {
        if (!rawTr || typeof rawTr !== 'object' || Array.isArray(rawTr)) continue;
        const tr = rawTr as Record<string, unknown>;
        const fromIndex = tr['fromIndex'];
        const toIndex = tr['toIndex'];
        if (
          typeof fromIndex !== 'number' ||
          !Number.isInteger(fromIndex) ||
          fromIndex < 0 ||
          typeof toIndex !== 'number' ||
          !Number.isInteger(toIndex) ||
          toIndex < 0
        ) {
          continue;
        }
        const fromBinding = sanitizeRoleBinding(tr['fromBinding']);
        const toBinding = sanitizeRoleBinding(tr['toBinding']);
        const reason = tr['reason'];
        const switchedAt =
          typeof tr['switchedAt'] === 'string' && tr['switchedAt'].trim()
            ? tr['switchedAt'].trim()
            : undefined;
        if (!fromBinding || !toBinding || !isRoleFailoverReason(reason) || !switchedAt) {
          continue;
        }
        const error = typeof tr['error'] === 'string' ? tr['error'] : '';
        const taskKey =
          typeof tr['taskKey'] === 'string' && tr['taskKey'].trim()
            ? tr['taskKey'].trim()
            : undefined;
        const rawAttemptsConsumed = tr['attemptsConsumed'];
        const attemptsConsumed =
          typeof rawAttemptsConsumed === 'number' &&
          Number.isInteger(rawAttemptsConsumed) &&
          rawAttemptsConsumed >= 0
            ? rawAttemptsConsumed
            : undefined;
        transitions.push({
          fromIndex,
          toIndex,
          fromBinding,
          toBinding,
          reason,
          error,
          ...(taskKey ? { taskKey } : {}),
          ...(attemptsConsumed !== undefined ? { attemptsConsumed } : {}),
          switchedAt,
        });
      }
    }

    const updatedAt =
      typeof e['updatedAt'] === 'string' && e['updatedAt'].trim()
        ? e['updatedAt'].trim()
        : '';

    out[roleId] = {
      activeCandidateIndex: rawIdx,
      activeBinding,
      attemptedBindings,
      transitions,
      updatedAt,
    };
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Layer 2 entity: independent concurrent workstream (`S-n`, preserving migrated `P-n` codes).
 */
export interface WorkSession {
  readonly id: string;
  readonly domainId: string;
  readonly code: string;
  readonly title: string;
  readonly goal: string;
  readonly status: WorkSessionStatus;
  readonly policy: WorkSessionPolicy;
  readonly workflowSteps?: readonly WorkflowStep[];
  readonly permissionMode?: PermissionMode;
  readonly autoCreated: boolean;
  readonly routeReason?: string;
  readonly verificationSummary?: string;
  readonly cwd: string;
  readonly worktree?: WorktreeInfo;
  readonly knowledgeRetrieval?: WorkSessionKnowledgeRetrievalSnapshot;
  readonly roleFailoverState?: Readonly<Partial<Record<SingleBindingRoleId, RoleSessionFailoverState>>>;
  readonly originSessionId?: string;
  readonly transcriptSessionId: string;
  readonly activePlanVersion: number | null;
  readonly archivedAt?: string;
  readonly syncOriginDeviceId?: string;
  readonly syncOriginDeviceName?: string;
  readonly syncRemoteCode?: string;
  readonly orcVersion?: string;
  readonly orcCommit?: string;
  readonly lastOrcVersion?: string;
  readonly lastOrcCommit?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Layer 3 entity: unified SessionTask (progressively grows from lightweight checklist to
 * DAG-scheduled executable worker task).
 */
export type SessionTaskScopeType = 'work_session' | 'main';

export const SESSION_TASK_ORIGINS = [
  'preset',
  'planned',
  'dynamic',
  'worker_proposed',
] as const;
export type SessionTaskOrigin = (typeof SESSION_TASK_ORIGINS)[number];

export function isSessionTaskOrigin(value: unknown): value is SessionTaskOrigin {
  return (
    typeof value === 'string' && (SESSION_TASK_ORIGINS as readonly string[]).includes(value)
  );
}

export function normalizeSessionTaskOrigin(raw: unknown): SessionTaskOrigin | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return isSessionTaskOrigin(cleaned) ? cleaned : undefined;
}

export const SESSION_TASK_KINDS = [
  'task',
  'subtask',
  'remediation',
  'verification',
  'proposal',
  'delivery',
  'design_review',
] as const;
export type SessionTaskKind = (typeof SESSION_TASK_KINDS)[number];

export function isSessionTaskKind(value: unknown): value is SessionTaskKind {
  return typeof value === 'string' && (SESSION_TASK_KINDS as readonly string[]).includes(value);
}

export function normalizeSessionTaskKind(raw: unknown): SessionTaskKind | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return isSessionTaskKind(cleaned) ? cleaned : undefined;
}

export const SESSION_TASK_STATUSES = [
  'pending',
  'in_progress',
  'waiting_approval',
  'done',
  'failed',
  'blocked',
  'cancelled',
  'skipped',
] as const;
export type SessionTaskStatus = (typeof SESSION_TASK_STATUSES)[number];

export function isSessionTaskStatus(value: unknown): value is SessionTaskStatus {
  return (
    typeof value === 'string' && (SESSION_TASK_STATUSES as readonly string[]).includes(value)
  );
}

export function normalizeSessionTaskStatus(raw: unknown): SessionTaskStatus {
  if (typeof raw !== 'string') return 'pending';
  const cleaned = raw.trim().toLowerCase();
  if (isSessionTaskStatus(cleaned)) return cleaned;
  if (cleaned === 'ready') return 'pending';
  if (cleaned === 'running') return 'in_progress';
  if (cleaned === 'completed') return 'done';
  return 'pending';
}

export type TaskAcceptanceKind =
  | 'design_review'
  | 'implementation'
  | 'remediation'
  | 'review'
  | 'verification'
  | 'general';

export type AcceptanceCheckTemplateId =
  | 'tsc_noemit'
  | 'vitest_run'
  | 'git_readonly_inspect'
  | 'eslint_readonly'
  | 'go_test_vet'
  | 'node_check_syntax'
  | 'secret_scan'
  | 'git_delivery_audit'
  | 'build_check';

export interface AcceptanceCheckSpec {
  readonly id: string;
  readonly templateId: AcceptanceCheckTemplateId;
  readonly args?: readonly string[];
  readonly relativeCwd?: string;
  readonly inputFiles?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly forceFullVerify?: boolean;
  readonly isFinalVerification?: boolean;
}

export interface TaskAcceptanceSpec {
  readonly version: 1;
  readonly specVersion?: number;
  readonly kind: TaskAcceptanceKind;
  /** Optional task-level workspace/worktree root (absolute or relative to WorkSession cwd) for checks & preflight. */
  readonly cwd?: string;
  readonly designReviewKey?: string;
  readonly caseIds?: readonly string[];
  readonly targetKeys?: readonly string[];
  /** Finding IDs (full findingId or localId) that this remediation task addresses. */
  readonly remediationForFindingIds?: readonly string[];
  /** Finding IDs (full findingId or localId) explicitly verified by this re-review task. */
  readonly verifiesFindingIds?: readonly string[];
  readonly checks?: readonly AcceptanceCheckSpec[];
  readonly nonAutomatedReview?: {
    readonly reviewerRoleId?: SpecialistRoleId;
    readonly artifacts?: readonly string[];
    readonly rationale?: string;
  };
  readonly enforced?: boolean;
}

export type TaskAcceptanceResultKind =
  | 'worker_outcome'
  | 'standard_check'
  | 'review_verdict'
  | 'final_verification';

export interface TaskAcceptanceResultRecord {
  readonly taskId: string;
  readonly attempt: number;
  readonly resultKind: TaskAcceptanceResultKind;
  readonly checkId: string;
  readonly workSessionId: string;
  readonly runRef?: string;
  readonly specVersion: number;
  readonly workspaceSnapshot?: string;
  readonly status: string;
  readonly verdict?: 'PASS' | 'FAIL' | 'WARN';
  readonly errorKind?: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ReviewFindingSeverity = 'P0' | 'P1' | 'P2';
export type ReviewFindingStatus = 'open' | 'fixed_pending_review' | 'verified' | 'waived';

export interface ReviewFindingRecord {
  readonly workSessionId: string;
  readonly findingId: string;
  readonly sourceTaskId: string;
  readonly sourceAttempt: number;
  readonly localId: string;
  readonly severity: ReviewFindingSeverity;
  readonly status: ReviewFindingStatus;
  readonly summary: string;
  readonly targetKeys: readonly string[];
  readonly caseIds: readonly string[];
  readonly remediationTaskId?: string;
  readonly reviewTaskId?: string;
  readonly evidenceRef?: string;
  readonly rowVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TaskPermissionDenialReason =
  | 'user_denied'
  | 'policy_denied'
  | 'non_interactive';

export interface TaskPermissionDenial {
  readonly tool: string;
  readonly command?: string;
  readonly reason: TaskPermissionDenialReason;
  readonly rawReason?: string;
  readonly requestId?: string;
}

export interface SessionTask {
  readonly id: string;
  readonly scopeType: SessionTaskScopeType;
  readonly scopeId: string;
  readonly key?: string;
  readonly parentId?: string;
  readonly position: number;
  readonly stepId?: string;
  readonly origin?: SessionTaskOrigin;
  readonly taskKind?: SessionTaskKind;
  readonly priority?: number;
  readonly proposedByTaskId?: string;
  readonly title: string;
  readonly objective: string;
  readonly acceptance: string;
  readonly acceptanceSpec?: TaskAcceptanceSpec;
  readonly dependsOn: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly reuseWorkerFromTaskKey?: string;
  readonly reuseWorkerOptOut?: boolean;
  readonly status: SessionTaskStatus;
  readonly workerSessionId?: string;
  readonly note?: string;
  readonly summary?: string;
  readonly artifacts: readonly string[];
  readonly error?: string;
  readonly permissionDenials?: readonly TaskPermissionDenial[];
  readonly attempts: number;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionTaskTreeNode extends SessionTask {
  readonly depth: number;
  readonly children: readonly SessionTaskTreeNode[];
  readonly isContainer?: boolean;
  readonly effectiveStatus?: SessionTaskStatus;
}

export interface SessionTaskTreeInput {
  readonly id?: string;
  readonly key?: string;
  readonly stepId?: string;
  readonly origin?: SessionTaskOrigin;
  readonly taskKind?: SessionTaskKind;
  readonly priority?: number;
  readonly proposedByTaskId?: string;
  readonly title: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly acceptanceSpec?: TaskAcceptanceSpec;
  readonly dependsOn?: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly reuseWorkerFromTaskKey?: string;
  readonly reuseWorkerOptOut?: boolean;
  readonly status?: SessionTaskStatus;
  readonly note?: string;
  readonly children?: readonly SessionTaskTreeInput[];
}

export interface SessionTaskSummary {
  readonly total: number;
  readonly pending: number;
  readonly inProgress: number;
  readonly waitingApproval: number;
  readonly done: number;
  readonly blocked: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly skipped: number;
}

export interface RunRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly workSessionId?: string;
  readonly sessionTaskId?: string;
  readonly harnessKind: HarnessKind;
  readonly agentRef: string;
  readonly model?: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly usage?: StoredUsage;
  readonly error?: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

export interface RunEventRecord {
  readonly id: number;
  readonly runId: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface SessionCheckpoint {
  readonly id: string;
  readonly workSessionId: string;
  readonly version: number;
  readonly stage: WorkSessionStatus;
  readonly confirmedIntent?: string;
  readonly criterion?: string;
  readonly decisions: readonly string[];
  readonly blockers: readonly string[];
  readonly nextAction: string;
  readonly contextSummary: string;
  readonly activeTaskKeys: readonly string[];
  readonly createdAt: string;
}

export const SESSION_HANDOFF_OUTCOMES = ['awaiting_action', 'done', 'failed', 'blocked'] as const;
export type SessionHandoffOutcome = (typeof SESSION_HANDOFF_OUTCOMES)[number];

export const HANDOFF_INTERRUPT_LEVELS = ['L0', 'L1', 'L2'] as const;
export type HandoffInterruptLevel = (typeof HANDOFF_INTERRUPT_LEVELS)[number];

export const SESSION_HANDOFF_SUMMARY_SOURCES = ['llm', 'heuristic'] as const;
export type SessionHandoffSummarySource = (typeof SESSION_HANDOFF_SUMMARY_SOURCES)[number];

export const SESSION_HANDOFF_DELIVERY_STATES = [
  'pending',
  'digested',
  'dismissed',
  'superseded',
] as const;
export type SessionHandoffDeliveryState = (typeof SESSION_HANDOFF_DELIVERY_STATES)[number];

export const SESSION_HANDOFF_DISPOSITION_KINDS = [
  'reply',
  'approve_plan',
  'complete',
  'archive',
  'resume',
  'dismiss',
  'digest',
  'cancel',
  'post_completion',
  'superseded',
] as const;
export type SessionHandoffDispositionKind = (typeof SESSION_HANDOFF_DISPOSITION_KINDS)[number];

export function isSessionHandoffDispositionKind(
  value: unknown,
): value is SessionHandoffDispositionKind {
  return (
    typeof value === 'string' &&
    (SESSION_HANDOFF_DISPOSITION_KINDS as readonly string[]).includes(value)
  );
}

export interface SessionHandoffDispositionInput {
  readonly kind?: SessionHandoffDispositionKind;
  readonly label?: string;
  readonly detail?: string;
  readonly disposedAt?: string;
}

export const SESSION_QUICK_ACTION_KINDS = [
  'reply',
  'local_delivery',
  'approve_plan',
  'complete',
  'archive',
  'resume',
  'inspect',
  'dismiss',
  'cancel',
  'wrap',
  'memory',
  'better',
] as const;
export type SessionQuickActionKind = (typeof SESSION_QUICK_ACTION_KINDS)[number];

export const QUICK_ACTION_TURN_GRANTS = ['git_push', 'github_issue'] as const;
export type QuickActionTurnGrant = (typeof QUICK_ACTION_TURN_GRANTS)[number];

export const QUICK_ACTION_SOURCES = [
  'structured_block',
  'llm',
  'git_delivery',
  'system',
] as const;
export type SessionQuickActionSource = (typeof QUICK_ACTION_SOURCES)[number];

export interface SessionQuickActionDirectDelivery {
  readonly repoPaths?: readonly string[];
  readonly push?: boolean;
  readonly secretScan?: boolean;
  readonly completeSession?: boolean;
  readonly autoWrap?: boolean;
}

export interface SessionQuickAction {
  readonly id: string;
  readonly label: string;
  readonly kind: SessionQuickActionKind;
  readonly prompt?: string;
  readonly description?: string;
  readonly recommended?: boolean;
  readonly turnGrants?: readonly QuickActionTurnGrant[];
  readonly autoWrap?: boolean;
  readonly source?: SessionQuickActionSource;
  readonly contextual?: boolean;
  readonly directDelivery?: SessionQuickActionDirectDelivery;
}

export interface StructuredHandoffDeliverable {
  readonly label: string;
  readonly url: string;
  readonly kind?: 'mr' | 'pr' | 'issue' | 'preview' | 'doc' | 'link';
  readonly detail?: string;
}

export interface StructuredHandoffDisposition {
  readonly target?: string;
  readonly tag?: string;
  readonly action: string;
  readonly reason?: string;
}

export interface StructuredHandoffSummary {
  readonly conclusion: string;
  readonly deliverables?: readonly StructuredHandoffDeliverable[];
  readonly dispositions?: readonly StructuredHandoffDisposition[];
  readonly usage?: readonly string[];
  readonly outputs?: readonly string[];
  readonly nextStep?: string;
}

export interface SessionHandoff {
  readonly id: string;
  readonly domainId: string;
  readonly workSessionId: string;
  readonly originSessionId?: string;
  readonly workSessionStatus: WorkSessionStatus;
  readonly outcome: SessionHandoffOutcome;
  readonly headline: string;
  readonly summaryMarkdown: string;
  readonly structuredSummary?: StructuredHandoffSummary;
  readonly distillFailureReason?: string;
  readonly artifacts: readonly string[];
  readonly followUpHint?: string;
  readonly quickActions?: readonly SessionQuickAction[];
  readonly summarySource: SessionHandoffSummarySource;
  readonly deliveryState: SessionHandoffDeliveryState;
  readonly digestedSessionId?: string;
  readonly digestedMessageId?: string;
  readonly dispositionKind?: SessionHandoffDispositionKind;
  readonly dispositionLabel?: string;
  readonly dispositionDetail?: string;
  readonly disposedAt?: string;
  readonly durationMs: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionHandoffView extends SessionHandoff {
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly currentSessionStatus: WorkSessionStatus;
  readonly sessionPolicy?: WorkSessionPolicy;
  readonly activePlanVersion?: number;
  readonly activePlanStatus?: SessionPlanStatus;
  readonly userTurnCount?: number;
  readonly assistantTurnCount?: number;
}

export const WRAPUP_FOLLOWUP_CATEGORIES = ['gap', 'followup', 'debt', 'risk'] as const;
export type WrapupFollowUpCategory = (typeof WRAPUP_FOLLOWUP_CATEGORIES)[number];

export const WRAPUP_FOLLOWUP_STATUSES = ['open', 'tracked', 'resolved'] as const;
export type WrapupFollowUpStatus = (typeof WRAPUP_FOLLOWUP_STATUSES)[number];

export const WRAPUP_FOLLOWUP_PRIORITIES = ['low', 'medium', 'high'] as const;
export type WrapupFollowUpPriority = (typeof WRAPUP_FOLLOWUP_PRIORITIES)[number];

export interface SessionWrapupFollowUp {
  readonly id: string;
  readonly title: string;
  readonly category: WrapupFollowUpCategory;
  readonly priority?: WrapupFollowUpPriority;
  readonly status: WrapupFollowUpStatus;
  readonly linkedSessionCode?: string;
  readonly note?: string;
}

export interface SessionWrapupRecord {
  readonly id: string;
  readonly workSessionId: string;
  readonly sessionCode?: string;
  readonly sessionTitle?: string;
  readonly domainId: string;
  readonly deliverySummary: string;
  readonly knowledgeAdded: readonly string[];
  readonly knowledgeCorrected: readonly string[];
  readonly lessonsLearned: readonly string[];
  readonly followUps: readonly SessionWrapupFollowUp[];
  readonly externalSyncNotes: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertSessionWrapupInput {
  readonly workSessionId: string;
  readonly domainId: string;
  readonly deliverySummary?: string;
  readonly knowledgeAdded?: readonly string[];
  readonly knowledgeCorrected?: readonly string[];
  readonly lessonsLearned?: readonly string[];
  readonly followUps?: readonly Partial<SessionWrapupFollowUp>[];
  readonly replaceFollowUps?: boolean;
  readonly externalSyncNotes?: readonly string[];
}

export interface WorkerEntry {
  readonly id: string;
  readonly role: 'session' | 'task' | 'delegation';
  readonly specialistRole?: RoleId;
  readonly delegationId?: string;
  readonly delegationMode?: RoleDelegationMode;
  readonly domainId: string;
  readonly workSessionId?: string;
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly sessionStatus: WorkSessionStatus;
  readonly taskId?: string;
  readonly taskKey?: string;
  readonly taskTitle?: string;
  readonly status: SessionTaskStatus | WorkSessionStatus | RoleDelegationStatus;
  readonly dependsOn: readonly string[];
  readonly binding?: AgentBinding;
  readonly effectiveAgentLabel: string;
  readonly attempts: number;
  readonly error?: string;
  readonly summary?: string;
  readonly lastRun?: RunRecord;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface OrcSettingsBundle {
  readonly harnix: HarnixSettings;
}

export function parseBindingSpec(
  spec: string,
  options?: { readonly model?: string; readonly permissionMode?: PermissionMode },
): AgentBinding {
  const trimmed = spec.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) {
    throw new Error(
      `Invalid agent spec '${spec}'. Expected '<native|pi|acp>:<providerOrAgentId>[@model]'`,
    );
  }
  const kindRaw = trimmed.slice(0, colonIdx).trim();
  if (kindRaw !== 'native' && kindRaw !== 'pi' && kindRaw !== 'acp') {
    throw new Error(`Invalid harness kind '${kindRaw}'. Expected 'native', 'pi', or 'acp'.`);
  }
  const rest = trimmed.slice(colonIdx + 1).trim();
  if (!rest) {
    throw new Error(`Missing target agent/provider id in '${spec}'.`);
  }
  const atIdx = rest.indexOf('@');
  const targetId = (atIdx >= 0 ? rest.slice(0, atIdx) : rest).trim();
  const inlineModel = atIdx >= 0 ? rest.slice(atIdx + 1).trim() : undefined;
  const model = options?.model?.trim() || inlineModel || undefined;

  if (!targetId) {
    throw new Error(`Missing target agent/provider id in '${spec}'.`);
  }

  return {
    harnessKind: kindRaw,
    ...(kindRaw === 'acp' ? { acpAgentId: targetId } : { providerId: targetId }),
    ...(model ? { model } : {}),
    ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
  };
}

export function formatBinding(binding?: AgentBinding): string {
  if (!binding) return '(inherited)';
  const target =
    binding.harnessKind === 'acp'
      ? binding.acpAgentId ?? 'default'
      : binding.providerId ?? 'default';
  const modelPart = binding.model ? `@${binding.model}` : '';
  const effortPart = binding.reasoningEffort ? ` · think:${binding.reasoningEffort}` : '';
  const permPart = binding.permissionMode ? ` [${binding.permissionMode}]` : '';
  return `${binding.harnessKind}:${target}${modelPart}${effortPart}${permPart}`;
}

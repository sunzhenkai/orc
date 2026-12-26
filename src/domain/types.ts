import type { HarnixSettings, HarnessKind, HarnessUsage } from 'harnix';
import type { LanguagePreference, Locale } from './i18n.js';
import type { OutputMode } from './output-mode.js';
import type { RoleDelegationMode, RoleDelegationStatus, RoleId, SpecialistRoleId } from './roles.js';
import type {
  TaskExecutionMode,
  TaskExecutionPolicy,
  TaskLifecycleStage,
  TaskPhaseGate,
  TaskPlanMode,
  TaskPreset,
  TaskStatus,
  TaskTier,
  TaskTransitionActor,
  TaskTransitionRecord,
  TaskVerificationMode,
  TaskWorkflow,
} from './task-state-machine.js';
import type { TaskWorktreeInfo } from './worktree.js';

export type { OutputMode } from './output-mode.js';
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
  canTransitionTask,
  checkpointStageToTaskStatus,
  DEFAULT_TASK_TIER,
  evaluateTaskTransition,
  formatTaskPolicyCompact,
  getAllowedNextStatuses,
  inferTierFromPolicy,
  isTaskExecutionMode,
  isTaskPhaseGate,
  isTaskPlanMode,
  isTaskPreset,
  isTaskStatus,
  isTaskTier,
  isTaskVerificationMode,
  isTaskWorkflow,
  isTaskWorkspaceWriteGated,
  normalizeStoredTaskPolicy,
  normalizeTaskTier,
  parseExecutionModeStrict,
  parsePlanModeStrict,
  parseTaskPhaseGateStrict,
  parseTaskPresetStrict,
  parseTaskStatusStrict,
  parseTaskTierStrict,
  parseTaskWorkflowStrict,
  parseVerificationModeStrict,
  resolveEffectivePhaseGate,
  resolveTaskPolicy,
  TASK_EXECUTION_MODES,
  TASK_PHASE_GATES,
  TASK_PLAN_MODES,
  TASK_PRESETS,
  TASK_STATUSES,
  TASK_TIER_PRESETS,
  TASK_TIERS,
  TASK_VERIFICATION_MODES,
  TASK_WORKFLOWS,
  taskStatusToCheckpointStage,
  VALID_TASK_TRANSITIONS,
  type DynamicStageNode,
  type TaskExecutionMode,
  type TaskExecutionPolicy,
  type TaskExecutionPolicyPatch,
  type TaskLifecycleStage,
  type TaskPhaseGate,
  type TaskPlanMode,
  type TaskPreset,
  type TaskStatus,
  type TaskTier,
  type TaskTransitionActor,
  type TaskTransitionContext,
  type TaskTransitionEvaluation,
  type TaskTransitionRecord,
  type TaskVerificationMode,
  type TaskWorkflow,
} from './task-state-machine.js';
export {
  buildAcpTurnPhaseGateDirective,
  buildDangerousActionGuardLines,
  buildDeliveryWrapupProtocolLines,
  buildNonInteractiveCliDisciplineLines,
  buildTaskPresetSystemDirective,
  formatTaskPresetBadge,
  getLocalizedTaskPresetDescription,
  getLocalizedTaskPresetRouteReason,
  getTaskLaunchPreset,
  isTaskLaunchPresetCommand,
  parsePresetLaunchArgs,
  resolvePresetLaunchConfig,
  TASK_LAUNCH_PRESET_MAP,
  TASK_LAUNCH_PRESETS,
  type ParsedPresetLaunchArgs,
  type ResolvedPresetLaunchConfig,
  type TaskLaunchPresetSpec,
} from './task-presets.js';
export {
  extractShellCommandFromRequest,
  isSafeReadOnlyShellCommand,
} from './readonly-shell.js';
export {
  assessDangerousAction,
  DANGEROUS_ACTION_CATEGORIES,
  DANGEROUS_INFERRED_KIND_PREFIX,
  formatDangerousInferredKind,
  isDangerousInferredKind,
  parseDangerousCategoryFromKind,
  type DangerousActionAssessment,
  type DangerousActionCategory,
} from './dangerous-actions.js';
export {
  buildTaskWorktreeNames,
  buildWorktreePolicyLines,
  formatWorktreeShortBadge,
  isTaskWorktreeStatus,
  normalizeStoredTaskWorktree,
  parseWorktreeEnvFlag,
  sanitizeCustomBranchName,
  shouldAutoProvisionWorktree,
  slugifyWorktreeSegment,
  TASK_WORKTREE_STATUSES,
  type TaskWorktreeInfo,
  type TaskWorktreeNamePair,
  type TaskWorktreeStatus,
  type WorktreeDirectiveOptions,
} from './worktree.js';
export {
  assessInTurnEscalation,
  assessOrchestratorInput,
  extractSuggestedTaskTitle,
  type InTurnEscalationObservation,
  type TaskIntakeAssessment,
  type TaskIntakeClassification,
  type TaskIntakeConfidence,
} from './task-intake.js';
export {
  resolveTaskQueryFromList,
  scoreTaskCandidate,
  searchTaskCandidates,
  type TaskQueryResolution,
  type TaskSearchCandidate,
  type TaskSearchMatch,
} from './task-search.js';

export {
  DEFAULT_AGENT_PRESETS_CONFIG,
  doesBindingMatchPreset,
  findMatchingAgentPreset,
  formatAgentPresetSpec,
  getNextAgentPreset,
  isReasoningEffort,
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
} from './agent-presets.js';

export type {
  CouncilConfig,
  CouncilRunPayload,
  CouncilSeat,
  CouncilSeatResult,
  RoleBindingProfile,
  RoleDelegationMode,
  RoleDelegationRecord,
  RoleDelegationStatus,
  RoleId,
  RolePermissionPolicy,
  RoleProfilesConfig,
  RoleSpec,
  SingleBindingRoleId,
  SpecialistRoleId,
} from './roles.js';

export const PERMISSION_MODES = ['readonly', 'ask', 'auto'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export type ProviderKind = 'openai-compatible' | 'anthropic';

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
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high';
export const CONVERSATION_MODES = ['chat', 'orchestrator', 'sage'] as const;
export type ConversationMode = (typeof CONVERSATION_MODES)[number];
export type WorkMode = ConversationMode | 'board';

export function isConversationMode(value: unknown): value is ConversationMode {
  return typeof value === 'string' && (CONVERSATION_MODES as readonly string[]).includes(value);
}

export function normalizeConversationMode(raw: unknown): ConversationMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === '智者') return 'sage';
  return isConversationMode(cleaned) ? cleaned : undefined;
}

export function parseConversationModeStrict(raw: string): ConversationMode {
  const normalized = normalizeConversationMode(raw);
  if (!normalized) {
    throw new Error(
      `Invalid workMode '${raw}'. Expected one of: ${CONVERSATION_MODES.join(', ')}.`,
    );
  }
  return normalized;
}
export type BoardTab = 'tasks' | 'todos' | 'workers' | 'archive';
export type TaskArchiveFilter = 'exclude' | 'only' | 'all';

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
}

export interface UiPreferences {
  readonly reasoningEffort: ReasoningEffort;
  readonly permissionMode: PermissionMode;
  readonly dangerGuard: boolean;
  readonly useWorktree: boolean;
  readonly outputMode: OutputMode;
  readonly language: LanguagePreference;
  readonly injectWorkspaceContext: boolean;
  readonly expandDetails: boolean;
  readonly activeProviderId?: string;
  readonly llmHarnessKind: LlmHarnessKind;
  readonly workMode: ConversationMode;
  readonly lastBoardTab?: BoardTab;
  readonly autoTrackOrchestratorTasks: boolean;
  readonly showTaskSidebar: boolean;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  reasoningEffort: 'medium',
  permissionMode: 'ask',
  dangerGuard: true,
  useWorktree: true,
  outputMode: 'standard',
  language: 'auto',
  injectWorkspaceContext: true,
  expandDetails: false,
  llmHarnessKind: 'native',
  workMode: 'orchestrator',
  lastBoardTab: 'tasks',
  autoTrackOrchestratorTasks: false,
  showTaskSidebar: true,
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
}

export interface UpdateDomainInput {
  readonly name?: string;
  readonly description?: string;
  readonly defaultCwd?: string | null;
  readonly systemPrompt?: string | null;
  readonly defaultBinding?: AgentBinding | null;
  readonly allowedProviders?: readonly string[] | null;
  readonly envPassthrough?: readonly string[] | null;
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

export type SessionKind = 'chat' | 'orchestrator' | 'sage' | 'task_orchestrator' | 'subtask';

export interface Session {
  readonly id: string;
  readonly domainId: string;
  readonly kind: SessionKind;
  readonly taskId?: string;
  readonly subtaskId?: string;
  readonly title: string;
  readonly binding?: AgentBinding;
  readonly acpSessionId?: string;
  readonly cwd: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface StoredMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly role: MessageRole;
  readonly content: string;
  readonly thinking?: string;
  readonly toolCalls?: readonly unknown[];
  readonly usage?: HarnessUsage;
  readonly createdAt: string;
}

export interface PlanSections {
  readonly analysis: string;
  readonly steps: string;
  readonly risks: string;
  readonly acceptance: string;
}

export type TaskPlanStatus = 'draft' | 'approved' | 'superseded';

export interface TaskPlan {
  readonly id: string;
  readonly taskId: string;
  readonly version: number;
  readonly markdown: string;
  readonly sections: PlanSections;
  readonly status: TaskPlanStatus;
  readonly createdAt: string;
}

export interface Task {
  readonly id: string;
  readonly domainId: string;
  readonly code: string;
  readonly title: string;
  readonly problem: string;
  readonly status: TaskStatus;
  readonly tier: TaskTier;
  readonly policy: TaskExecutionPolicy;
  readonly permissionMode?: PermissionMode;
  readonly autoCreated: boolean;
  readonly routeReason?: string;
  readonly verificationSummary?: string;
  readonly cwd: string;
  readonly worktree?: TaskWorktreeInfo;
  readonly originSessionId?: string;
  readonly orchestratorSessionId: string;
  readonly activePlanVersion: number | null;
  readonly archivedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type SubtaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface Subtask {
  readonly id: string;
  readonly taskId: string;
  readonly key: string;
  readonly title: string;
  readonly objective: string;
  readonly acceptance: string;
  readonly dependsOn: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly status: SubtaskStatus;
  readonly sessionId: string;
  readonly summary?: string;
  readonly artifacts: readonly string[];
  readonly error?: string;
  readonly attempts: number;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RunRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly subtaskId?: string;
  readonly harnessKind: HarnessKind;
  readonly agentRef: string;
  readonly model?: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly usage?: HarnessUsage;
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

export type TodoScopeType = 'task' | 'session';
export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'blocked' | 'cancelled';

export interface TodoItem {
  readonly id: string;
  readonly scopeType: TodoScopeType;
  readonly scopeId: string;
  readonly parentId?: string;
  readonly position: number;
  readonly title: string;
  readonly status: TodoStatus;
  readonly note?: string;
  readonly ownerSubtaskKey?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TodoTreeNode extends TodoItem {
  readonly depth: number;
  readonly children: readonly TodoTreeNode[];
}

export interface TodoTreeInput {
  readonly id?: string;
  readonly title: string;
  readonly status?: TodoStatus;
  readonly note?: string;
  readonly ownerSubtaskKey?: string;
  readonly children?: readonly TodoTreeInput[];
}

export interface TodoSummary {
  readonly total: number;
  readonly pending: number;
  readonly inProgress: number;
  readonly completed: number;
  readonly blocked: number;
  readonly cancelled: number;
}

export interface TaskCheckpoint {
  readonly id: string;
  readonly taskId: string;
  readonly version: number;
  readonly stage: TaskLifecycleStage;
  readonly confirmedIntent?: string;
  readonly criterion?: string;
  readonly decisions: readonly string[];
  readonly blockers: readonly string[];
  readonly nextAction: string;
  readonly contextSummary: string;
  readonly activeSubtaskKeys: readonly string[];
  readonly createdAt: string;
}

export const TASK_HANDOFF_OUTCOMES = ['awaiting_action', 'completed', 'failed', 'blocked'] as const;
export type TaskHandoffOutcome = (typeof TASK_HANDOFF_OUTCOMES)[number];

export const TASK_HANDOFF_SUMMARY_SOURCES = ['llm', 'heuristic'] as const;
export type TaskHandoffSummarySource = (typeof TASK_HANDOFF_SUMMARY_SOURCES)[number];

export const TASK_HANDOFF_DELIVERY_STATES = [
  'pending',
  'digested',
  'dismissed',
  'superseded',
] as const;
export type TaskHandoffDeliveryState = (typeof TASK_HANDOFF_DELIVERY_STATES)[number];

export const TASK_QUICK_ACTION_KINDS = [
  'reply',
  'complete',
  'archive',
  'resume',
  'inspect',
  'dismiss',
  'cancel',
] as const;
export type TaskQuickActionKind = (typeof TASK_QUICK_ACTION_KINDS)[number];

export interface TaskQuickAction {
  readonly id: string;
  readonly label: string;
  readonly kind: TaskQuickActionKind;
  readonly prompt?: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface TaskHandoff {
  readonly id: string;
  readonly domainId: string;
  readonly taskId: string;
  readonly originSessionId?: string;
  readonly taskStatus: TaskStatus;
  readonly outcome: TaskHandoffOutcome;
  readonly headline: string;
  readonly summaryMarkdown: string;
  readonly artifacts: readonly string[];
  readonly followUpHint?: string;
  readonly quickActions?: readonly TaskQuickAction[];
  readonly summarySource: TaskHandoffSummarySource;
  readonly deliveryState: TaskHandoffDeliveryState;
  readonly digestedSessionId?: string;
  readonly digestedMessageId?: string;
  readonly durationMs: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskHandoffView extends TaskHandoff {
  readonly taskCode: string;
  readonly taskTitle: string;
  readonly taskTier: TaskTier;
  readonly currentTaskStatus: TaskStatus;
  readonly taskPolicy?: TaskExecutionPolicy;
}

export const WRAPUP_FOLLOWUP_CATEGORIES = ['gap', 'followup', 'debt', 'risk'] as const;
export type WrapupFollowUpCategory = (typeof WRAPUP_FOLLOWUP_CATEGORIES)[number];

export const WRAPUP_FOLLOWUP_STATUSES = ['open', 'tracked', 'resolved'] as const;
export type WrapupFollowUpStatus = (typeof WRAPUP_FOLLOWUP_STATUSES)[number];

export const WRAPUP_FOLLOWUP_PRIORITIES = ['low', 'medium', 'high'] as const;
export type WrapupFollowUpPriority = (typeof WRAPUP_FOLLOWUP_PRIORITIES)[number];

export interface TaskWrapupFollowUp {
  readonly id: string;
  readonly title: string;
  readonly category: WrapupFollowUpCategory;
  readonly priority?: WrapupFollowUpPriority;
  readonly status: WrapupFollowUpStatus;
  readonly linkedTaskCode?: string;
  readonly note?: string;
}

export interface TaskWrapupRecord {
  readonly id: string;
  readonly taskId: string;
  readonly taskCode?: string;
  readonly taskTitle?: string;
  readonly domainId: string;
  readonly deliverySummary: string;
  readonly knowledgeAdded: readonly string[];
  readonly knowledgeCorrected: readonly string[];
  readonly lessonsLearned: readonly string[];
  readonly followUps: readonly TaskWrapupFollowUp[];
  readonly externalSyncNotes: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertTaskWrapupInput {
  readonly taskId: string;
  readonly domainId: string;
  readonly deliverySummary?: string;
  readonly knowledgeAdded?: readonly string[];
  readonly knowledgeCorrected?: readonly string[];
  readonly lessonsLearned?: readonly string[];
  readonly followUps?: readonly Partial<TaskWrapupFollowUp>[];
  readonly replaceFollowUps?: boolean;
  readonly externalSyncNotes?: readonly string[];
}

export interface WorkerEntry {
  readonly id: string;
  readonly role: 'orchestrator' | 'subtask' | 'delegation';
  readonly specialistRole?: RoleId;
  readonly delegationId?: string;
  readonly delegationMode?: RoleDelegationMode;
  readonly domainId: string;
  readonly taskId: string;
  readonly taskCode: string;
  readonly taskTitle: string;
  readonly taskStatus: TaskStatus;
  readonly subtaskId?: string;
  readonly subtaskKey?: string;
  readonly subtaskTitle?: string;
  readonly status: SubtaskStatus | TaskStatus | RoleDelegationStatus;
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

/**
 * Parses compact agent binding spec such as:
 * - "acp:opencode"
 * - "acp:opencode@claude-sonnet-4"
 * - "native:openai@gpt-4o"
 * - "pi:anthropic@claude-3-7-sonnet"
 */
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

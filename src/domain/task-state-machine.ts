import type { Subtask, Task, TaskPlan } from './types.js';

export const TASK_TIERS = ['simple', 'medium', 'complex'] as const;
export type TaskTier = (typeof TASK_TIERS)[number];

export const TASK_PLAN_MODES = ['none', 'light', 'formal'] as const;
export type TaskPlanMode = (typeof TASK_PLAN_MODES)[number];

export const TASK_EXECUTION_MODES = ['direct', 'dag'] as const;
export type TaskExecutionMode = (typeof TASK_EXECUTION_MODES)[number];

export const TASK_VERIFICATION_MODES = ['quick', 'strict'] as const;
export type TaskVerificationMode = (typeof TASK_VERIFICATION_MODES)[number];

export const TASK_PRESETS = ['ship', 'shape', 'fix', 'epic', 'research'] as const;
export type TaskPreset = (typeof TASK_PRESETS)[number];

export const TASK_WORKFLOWS = ['orchestrator', 'sage'] as const;
export type TaskWorkflow = (typeof TASK_WORKFLOWS)[number];

export const TASK_PHASE_GATES = [
  'none',
  'plan_approval',
  'readonly_only',
] as const;
export type TaskPhaseGate = (typeof TASK_PHASE_GATES)[number];

export const TASK_STATUSES = [
  'draft',
  'exploring',
  'planning',
  'plan_ready',
  'approved',
  'running',
  'verifying',
  'paused',
  'blocked',
  'completed',
  'failed',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export type TaskLifecycleStage =
  | 'intent'
  | 'exploring'
  | 'planning'
  | 'plan_review'
  | 'splitting'
  | 'executing'
  | 'verifying'
  | 'paused'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskTransitionActor = 'user' | 'orchestrator' | 'auto_tracker' | 'system';

export interface TaskExecutionPolicy {
  readonly planMode: TaskPlanMode;
  readonly executionMode: TaskExecutionMode;
  readonly verificationMode: TaskVerificationMode;
  readonly requireExplore?: boolean;
  readonly preset?: TaskPreset;
  readonly workflow?: TaskWorkflow;
  readonly phaseGate?: TaskPhaseGate;
  readonly noWorktree?: boolean;
}

export interface TaskExecutionPolicyPatch {
  readonly tier?: TaskTier;
  readonly preset?: TaskPreset | null;
  readonly workflow?: TaskWorkflow | null;
  readonly planMode?: TaskPlanMode;
  readonly executionMode?: TaskExecutionMode;
  readonly verificationMode?: TaskVerificationMode;
  readonly requireExplore?: boolean;
  readonly phaseGate?: TaskPhaseGate;
  readonly noWorktree?: boolean;
}

export interface TaskTransitionRecord {
  readonly id: number;
  readonly taskId: string;
  readonly fromStatus: TaskStatus;
  readonly toStatus: TaskStatus;
  readonly fromTier: TaskTier;
  readonly toTier: TaskTier;
  readonly reason?: string;
  readonly actor: TaskTransitionActor;
  readonly createdAt: string;
}

export const TASK_TIER_PRESETS: Readonly<Record<TaskTier, TaskExecutionPolicy>> = {
  simple: {
    planMode: 'none',
    executionMode: 'direct',
    verificationMode: 'quick',
  },
  medium: {
    planMode: 'light',
    executionMode: 'direct',
    verificationMode: 'strict',
  },
  complex: {
    planMode: 'formal',
    executionMode: 'dag',
    verificationMode: 'strict',
    requireExplore: true,
  },
};

export const DEFAULT_TASK_TIER: TaskTier = 'medium';

export function isTaskTier(value: unknown): value is TaskTier {
  return typeof value === 'string' && (TASK_TIERS as readonly string[]).includes(value);
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTaskPlanMode(value: unknown): value is TaskPlanMode {
  return typeof value === 'string' && (TASK_PLAN_MODES as readonly string[]).includes(value);
}

export function isTaskExecutionMode(value: unknown): value is TaskExecutionMode {
  return typeof value === 'string' && (TASK_EXECUTION_MODES as readonly string[]).includes(value);
}

export function isTaskVerificationMode(value: unknown): value is TaskVerificationMode {
  return (
    typeof value === 'string' && (TASK_VERIFICATION_MODES as readonly string[]).includes(value)
  );
}

export function isTaskPreset(value: unknown): value is TaskPreset {
  return typeof value === 'string' && (TASK_PRESETS as readonly string[]).includes(value);
}

export function isTaskWorkflow(value: unknown): value is TaskWorkflow {
  return typeof value === 'string' && (TASK_WORKFLOWS as readonly string[]).includes(value);
}

export function isTaskPhaseGate(value: unknown): value is TaskPhaseGate {
  return typeof value === 'string' && (TASK_PHASE_GATES as readonly string[]).includes(value);
}

export function normalizeTaskTier(raw: unknown, fallback: TaskTier = DEFAULT_TASK_TIER): TaskTier {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().toLowerCase();
  return isTaskTier(cleaned) ? cleaned : fallback;
}

export function parseTaskTierStrict(raw: string): TaskTier {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskTier(cleaned)) {
    throw new Error(`Invalid task tier '${raw}'. Expected one of: ${TASK_TIERS.join(', ')}.`);
  }
  return cleaned;
}

export function parseTaskStatusStrict(raw: string): TaskStatus {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskStatus(cleaned)) {
    throw new Error(
      `Invalid task status '${raw}'. Expected one of: ${TASK_STATUSES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function parsePlanModeStrict(raw: string): TaskPlanMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskPlanMode(cleaned)) {
    throw new Error(
      `Invalid planMode '${raw}'. Expected one of: ${TASK_PLAN_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function parseExecutionModeStrict(raw: string): TaskExecutionMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskExecutionMode(cleaned)) {
    throw new Error(
      `Invalid executionMode '${raw}'. Expected one of: ${TASK_EXECUTION_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function parseVerificationModeStrict(raw: string): TaskVerificationMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskVerificationMode(cleaned)) {
    throw new Error(
      `Invalid verificationMode '${raw}'. Expected one of: ${TASK_VERIFICATION_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function parseTaskPresetStrict(raw: string): TaskPreset {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskPreset(cleaned)) {
    throw new Error(
      `Invalid task preset '${raw}'. Expected one of: ${TASK_PRESETS.join(', ')}.`,
    );
  }
  return cleaned;
}

export function parseTaskWorkflowStrict(raw: string): TaskWorkflow {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskWorkflow(cleaned)) {
    throw new Error(
      `Invalid task workflow '${raw}'. Expected one of: ${TASK_WORKFLOWS.join(', ')}.`,
    );
  }
  return cleaned;
}

export function parseTaskPhaseGateStrict(raw: string): TaskPhaseGate {
  const cleaned = raw.trim().toLowerCase();
  if (!isTaskPhaseGate(cleaned)) {
    throw new Error(
      `Invalid phaseGate '${raw}'. Expected one of: ${TASK_PHASE_GATES.join(', ')}.`,
    );
  }
  return cleaned;
}

/**
 * Resolves a complete TaskExecutionPolicy from a base tier preset plus optional per-dimension overrides.
 */
export function resolveTaskPolicy(
  tier: TaskTier = DEFAULT_TASK_TIER,
  overrides?: Partial<TaskExecutionPolicy>,
): TaskExecutionPolicy {
  const base = TASK_TIER_PRESETS[tier];
  const planMode = overrides?.planMode ?? base.planMode;
  const executionMode = overrides?.executionMode ?? base.executionMode;
  const verificationMode = overrides?.verificationMode ?? base.verificationMode;
  const requireExplore = overrides?.requireExplore ?? base.requireExplore;
  const preset = overrides?.preset ?? base.preset;
  const workflow = overrides?.workflow ?? base.workflow;
  const phaseGate = overrides?.phaseGate ?? base.phaseGate;
  const noWorktree = overrides?.noWorktree ?? base.noWorktree;
  return {
    planMode,
    executionMode,
    verificationMode,
    ...(requireExplore ? { requireExplore: true } : {}),
    ...(preset ? { preset } : {}),
    ...(workflow && workflow !== 'orchestrator' ? { workflow } : {}),
    ...(phaseGate && phaseGate !== 'none' ? { phaseGate } : {}),
    ...(noWorktree ? { noWorktree: true } : {}),
  };
}

export function normalizeStoredTaskPolicy(
  raw: unknown,
  tier: TaskTier = DEFAULT_TASK_TIER,
): TaskExecutionPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return resolveTaskPolicy(tier);
  }
  const obj = raw as Record<string, unknown>;
  const rawPhaseGate = isTaskPhaseGate(obj['phaseGate']) ? obj['phaseGate'] : undefined;
  const rawWorkflow = isTaskWorkflow(obj['workflow']) ? obj['workflow'] : undefined;
  return resolveTaskPolicy(tier, {
    ...(isTaskPlanMode(obj['planMode']) ? { planMode: obj['planMode'] } : {}),
    ...(isTaskExecutionMode(obj['executionMode']) ? { executionMode: obj['executionMode'] } : {}),
    ...(isTaskVerificationMode(obj['verificationMode'])
      ? { verificationMode: obj['verificationMode'] }
      : {}),
    ...(typeof obj['requireExplore'] === 'boolean' ? { requireExplore: obj['requireExplore'] } : {}),
    ...(isTaskPreset(obj['preset']) ? { preset: obj['preset'] } : {}),
    ...(rawWorkflow && rawWorkflow !== 'orchestrator' ? { workflow: rawWorkflow } : {}),
    ...(rawPhaseGate && rawPhaseGate !== 'none' ? { phaseGate: rawPhaseGate } : {}),
    ...(typeof obj['noWorktree'] === 'boolean' ? { noWorktree: obj['noWorktree'] } : {}),
  });
}

export function resolveEffectivePhaseGate(
  task: Pick<Task, 'status' | 'policy'>,
  ctx?: { readonly hasApprovedPlan?: boolean },
): TaskPhaseGate {
  const gate = task.policy.phaseGate ?? 'none';
  if (gate === 'readonly_only') return 'readonly_only';
  if (gate === 'plan_approval') {
    if (
      ctx?.hasApprovedPlan ||
      task.status === 'approved' ||
      task.status === 'running' ||
      task.status === 'verifying' ||
      task.status === 'completed'
    ) {
      return 'none';
    }
    return 'plan_approval';
  }
  return 'none';
}

export function isTaskWorkspaceWriteGated(
  task: Pick<Task, 'status' | 'policy'>,
  ctx?: { readonly hasApprovedPlan?: boolean },
): boolean {
  return resolveEffectivePhaseGate(task, ctx) !== 'none';
}

/**
 * Infers the closest display tier label when policy dimensions are adjusted dynamically
 * without specifying an explicit tier.
 */
export function inferTierFromPolicy(policy: TaskExecutionPolicy): TaskTier {
  if (policy.planMode === 'formal' || (policy.executionMode === 'dag' && policy.verificationMode === 'strict')) {
    return 'complex';
  }
  if (
    policy.planMode === 'none' &&
    policy.executionMode === 'direct' &&
    policy.verificationMode === 'quick'
  ) {
    return 'simple';
  }
  return 'medium';
}

export function formatTaskPolicyCompact(policy?: Partial<TaskExecutionPolicy>): string {
  const normalized = normalizeStoredTaskPolicy(policy, DEFAULT_TASK_TIER);
  const explore = normalized.requireExplore ? '+explore' : '';
  const gate =
    normalized.phaseGate === 'plan_approval'
      ? '+plan-gate'
      : normalized.phaseGate === 'readonly_only'
        ? '+ro'
        : '';
  return `${normalized.planMode}/${normalized.executionMode}/${normalized.verificationMode}${explore}${gate}`;
}

/**
 * Maps authoritative TaskStatus <-> checkpoint TaskLifecycleStage cleanly.
 */
export function taskStatusToCheckpointStage(status: TaskStatus): TaskLifecycleStage {
  switch (status) {
    case 'draft':
      return 'intent';
    case 'exploring':
      return 'exploring';
    case 'planning':
      return 'planning';
    case 'plan_ready':
      return 'plan_review';
    case 'approved':
      return 'splitting';
    case 'running':
      return 'executing';
    case 'verifying':
      return 'verifying';
    case 'paused':
      return 'paused';
    case 'blocked':
      return 'blocked';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

export function checkpointStageToTaskStatus(stage: TaskLifecycleStage): TaskStatus {
  switch (stage) {
    case 'intent':
      return 'draft';
    case 'exploring':
      return 'exploring';
    case 'planning':
      return 'planning';
    case 'plan_review':
      return 'plan_ready';
    case 'splitting':
      return 'approved';
    case 'executing':
      return 'running';
    case 'verifying':
      return 'verifying';
    case 'paused':
      return 'paused';
    case 'blocked':
      return 'blocked';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

/**
 * Unified structural state machine topology.
 * Supports fast-track direct execution (`draft -> running -> completed`),
 * mid-flight exploration/replanning, verification, blocking/pausing, and full DAG orchestration.
 */
export const VALID_TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  draft: ['exploring', 'planning', 'running', 'paused', 'blocked', 'cancelled'],
  exploring: ['planning', 'running', 'verifying', 'completed', 'paused', 'blocked', 'failed', 'cancelled'],
  planning: ['exploring', 'plan_ready', 'approved', 'running', 'paused', 'blocked', 'failed', 'cancelled'],
  plan_ready: ['exploring', 'planning', 'approved', 'paused', 'blocked', 'cancelled'],
  approved: ['exploring', 'planning', 'running', 'paused', 'blocked', 'cancelled'],
  running: ['exploring', 'planning', 'verifying', 'completed', 'paused', 'blocked', 'failed', 'cancelled'],
  verifying: ['exploring', 'planning', 'running', 'completed', 'paused', 'blocked', 'failed', 'cancelled'],
  paused: ['exploring', 'planning', 'plan_ready', 'approved', 'running', 'verifying', 'blocked', 'cancelled'],
  blocked: ['exploring', 'planning', 'plan_ready', 'approved', 'running', 'verifying', 'paused', 'cancelled'],
  failed: ['exploring', 'planning', 'running', 'paused', 'blocked', 'cancelled'],
  completed: ['exploring', 'planning', 'running'],
  cancelled: ['draft', 'exploring', 'planning'],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  if (from === to) return true;
  return VALID_TASK_TRANSITIONS[from].includes(to);
}

/**
 * Returns true when an error or AbortSignal indicates caller-initiated cancellation/abort
 * rather than a genuine execution failure.
 */
export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown; message?: unknown };
  if (rec.name === 'AbortError' || rec.code === 'CANCELLED') return true;
  if (typeof rec.message === 'string' && /\b(aborted|cancelled by caller)\b/iu.test(rec.message)) {
    return true;
  }
  return false;
}

export interface EmptyOrInterruptedTurnInput {
  readonly stopReason?: string;
  readonly replyContent: string;
  readonly deniedPermissions?: readonly {
    readonly toolName?: string;
    readonly toolTitle?: string;
    readonly reason?: string;
  }[];
  readonly hasProgress?: boolean;
}

/**
 * Detects agent turns that ended interrupted (cancelled/error stopReason) or produced empty
 * content without verifiable progress, preventing false-positive task/subtask completions.
 */
export function detectEmptyOrInterruptedTurn(
  input: EmptyOrInterruptedTurnInput,
): { readonly reason: string } | null {
  const stop = input.stopReason?.trim().toLowerCase();
  if (stop === 'cancelled') {
    return { reason: 'Execution turn stopped early (stopReason=cancelled).' };
  }
  if (stop === 'error') {
    return { reason: 'Execution turn ended with error (stopReason=error).' };
  }
  if (!input.replyContent.trim() && !input.hasProgress) {
    const denied = input.deniedPermissions ?? [];
    if (denied.length > 0) {
      const summary = denied
        .slice(0, 3)
        .map((d) => d.toolTitle || d.toolName || d.reason || 'permission_denied')
        .join(', ');
      return {
        reason: `Execution turn returned empty output after permission denial (${summary}).`,
      };
    }
    return {
      reason: 'Execution turn returned empty output without producing a verifiable result.',
    };
  }
  return null;
}

export interface TaskTransitionContext {
  readonly hasApprovedPlan?: boolean;
  readonly hasPendingDraftPlan?: boolean;
  readonly subtaskCount?: number;
  readonly hasVerificationEvidence?: boolean;
  readonly allowAutoVerifyStep?: boolean;
}

export interface TaskTransitionEvaluation {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly suggestion?: string;
  readonly impliedIntermediateStatus?: TaskStatus;
}

/**
 * Evaluates a candidate transition against both the unified structural topology
 * AND policy-driven hard gates (formal approval gate, strict verification gate).
 */
export function evaluateTaskTransition(
  task: Pick<Task, 'status' | 'tier' | 'policy' | 'verificationSummary'>,
  to: TaskStatus,
  ctx: TaskTransitionContext = {},
): TaskTransitionEvaluation {
  if (task.status === to) {
    return { allowed: true };
  }

  if (!canTransitionTask(task.status, to)) {
    return {
      allowed: false,
      reason: `Transition '${task.status}' -> '${to}' is not permitted by the task state machine.`,
      suggestion: `Valid structural targets from '${task.status}': ${VALID_TASK_TRANSITIONS[task.status].join(', ')}.`,
    };
  }

  // Gate 1: Entering 'running' requires active phase gates to be cleared (readonly_only /
  // formal plan approval), and blocks bypassing a pending draft plan.
  if (to === 'running') {
    if (task.policy.phaseGate === 'readonly_only') {
      return {
        allowed: false,
        reason:
          "Policy enforces read-only research mode (phaseGate=readonly_only); cannot enter 'running'.",
        suggestion:
          "Complete research from 'exploring'/'verifying', or unlock execution via orch_update_task_policy (phaseGate='none').",
      };
    }
    if (task.policy.planMode === 'formal' && !ctx.hasApprovedPlan) {
      return {
        allowed: false,
        reason: `Policy requires a formal approved 4-section plan (planMode=formal) before entering 'running'.`,
        suggestion:
          "Generate/save and approve a plan first, or adjust policy via orch_update_task_policy (e.g. planMode='light' or 'none').",
      };
    }
    if (task.status === 'plan_ready' && ctx.hasPendingDraftPlan && !ctx.hasApprovedPlan) {
      return {
        allowed: false,
        reason: `Draft plan is waiting in 'plan_ready' and must be approved before entering 'running'.`,
        suggestion: 'Approve the active plan, revise it, or downgrade planMode.',
      };
    }
  }

  // Gate 2: Entering 'approved' requires an actual saved plan or moving from plan_ready/planning.
  if (to === 'approved' && task.status === 'planning' && !ctx.hasApprovedPlan && !ctx.hasPendingDraftPlan) {
    return {
      allowed: false,
      reason: "Cannot enter 'approved' without a saved plan.",
      suggestion: 'Save a 4-section plan first, or move directly to running under light/none planMode.',
    };
  }

  // Gate 3: Strict verification gate on entering 'completed'.
  if (to === 'completed') {
    const hasEvidence = Boolean(
      ctx.hasVerificationEvidence || (task.verificationSummary && task.verificationSummary.trim().length > 0),
    );
    if (task.policy.verificationMode === 'strict') {
      if (task.status === 'running' || task.status === 'exploring') {
        if (ctx.allowAutoVerifyStep && hasEvidence) {
          return { allowed: true, impliedIntermediateStatus: 'verifying' };
        }
        return {
          allowed: false,
          reason:
            "Policy requires strict verification (verificationMode=strict): transition through 'verifying' or complete via completeTask with verification evidence.",
          suggestion:
            "Transition to 'verifying' first, or call orch_complete_task with a concrete verificationSummary.",
        };
      }
      if (task.status === 'verifying' && !hasEvidence) {
        return {
          allowed: false,
          reason:
            "Policy requires concrete verification evidence (verificationSummary) before completing from 'verifying'.",
          suggestion: 'Provide a non-empty verificationSummary describing what was checked/tested.',
        };
      }
    }
  }

  return { allowed: true };
}

export function getAllowedNextStatuses(
  task: Pick<Task, 'status' | 'tier' | 'policy' | 'verificationSummary'>,
  ctx: TaskTransitionContext = {},
): readonly TaskStatus[] {
  return VALID_TASK_TRANSITIONS[task.status].filter(
    (candidate) => evaluateTaskTransition(task, candidate, ctx).allowed,
  );
}

export interface DynamicStageNode {
  readonly id: 'draft' | 'explore' | 'plan' | 'approve' | 'run' | 'verify' | 'done';
  readonly label: string;
  readonly state: 'completed' | 'active' | 'pending' | 'blocked' | 'failed';
}

/**
 * Computes a policy-aware visual stage rail for TUI MissionStrip / CLI output
 * so simple tasks show a crisp 3-step track while complex tasks show full milestones.
 */
export function buildDynamicStageRail(
  task: Pick<Task, 'status' | 'policy'>,
  plan: TaskPlan | undefined,
  subtasks: readonly Subtask[],
): readonly DynamicStageNode[] {
  const doneSubs = subtasks.filter((s) => s.status === 'completed' || s.status === 'skipped').length;
  const isReadonlyResearch = task.policy.phaseGate === 'readonly_only';
  const includeExplore = Boolean(task.policy.requireExplore || task.status === 'exploring');
  const includePlan = Boolean(
    task.policy.planMode !== 'none' ||
      plan ||
      task.status === 'planning' ||
      task.status === 'plan_ready' ||
      task.status === 'approved',
  );
  const includeApprove = Boolean(
    task.policy.planMode === 'formal' ||
      plan?.status === 'approved' ||
      task.status === 'plan_ready' ||
      task.status === 'approved',
  );
  const includeRun = !isReadonlyResearch || subtasks.length > 0 || task.status === 'running';
  const includeVerify = Boolean(
    task.policy.verificationMode === 'strict' || task.status === 'verifying',
  );

  const nodes: Array<{ readonly id: DynamicStageNode['id']; readonly label: string }> = [
    { id: 'draft', label: 'Draft' },
  ];
  if (includeExplore) {
    const exploreLabel =
      task.policy.preset === 'shape' || task.policy.workflow === 'sage' ? 'Align' : 'Explore';
    nodes.push({ id: 'explore', label: exploreLabel });
  }
  if (includePlan) {
    const planLabel = plan
      ? `Plan v${plan.version}`
      : task.policy.planMode === 'light'
        ? 'Steps'
        : 'Plan';
    nodes.push({ id: 'plan', label: planLabel });
  }
  if (includeApprove) {
    nodes.push({ id: 'approve', label: 'Approved' });
  }
  if (includeRun) {
    const runLabel =
      subtasks.length > 0
        ? `DAG ${doneSubs}/${subtasks.length}`
        : task.policy.executionMode === 'dag'
          ? 'Split/Run'
          : 'Run';
    nodes.push({ id: 'run', label: runLabel });
  }
  if (includeVerify) {
    nodes.push({ id: 'verify', label: 'Verify' });
  }
  nodes.push({ id: 'done', label: 'Done' });

  const activeId: DynamicStageNode['id'] = (() => {
    switch (task.status) {
      case 'completed':
        return 'done';
      case 'verifying':
        return includeVerify ? 'verify' : includeRun ? 'run' : includeExplore ? 'explore' : 'draft';
      case 'running':
      case 'paused':
      case 'failed':
      case 'blocked':
        return includeRun && (subtasks.length > 0 || task.status === 'running' || task.status === 'failed')
          ? 'run'
          : plan && plan.status !== 'approved'
            ? 'plan'
            : includeRun
              ? 'run'
              : includeExplore
                ? 'explore'
                : 'draft';
      case 'approved':
        return includeApprove ? 'approve' : includeRun ? 'run' : 'draft';
      case 'plan_ready':
      case 'planning':
        return includePlan ? 'plan' : 'draft';
      case 'exploring':
        return includeExplore ? 'explore' : 'draft';
      default:
        return 'draft';
    }
  })();

  const activeIdx = Math.max(
    0,
    nodes.findIndex((n) => n.id === activeId),
  );

  return nodes.map((node, idx) => {
    if (task.status === 'completed') {
      return { ...node, state: idx === nodes.length - 1 ? 'active' : 'completed' };
    }
    if (idx < activeIdx) {
      return { ...node, state: 'completed' };
    }
    if (idx === activeIdx) {
      const state =
        task.status === 'failed'
          ? 'failed'
          : task.status === 'blocked'
            ? 'blocked'
            : 'active';
      return { ...node, state };
    }
    return { ...node, state: 'pending' };
  });
}

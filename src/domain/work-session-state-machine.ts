import type { SpecialistRoleId } from './roles.js';
import { isMutatingDeniedPermission } from './task-outcome-evaluator.js';

export const SESSION_STYLES = ['sage', 'orchestrator'] as const;
export type SessionStyle = (typeof SESSION_STYLES)[number];

export const TASK_COMPLEXITIES = ['simple', 'medium', 'complex'] as const;
export type TaskComplexity = (typeof TASK_COMPLEXITIES)[number];

export const WORKFLOW_STEP_STATUSES = [
  'pending',
  'in_progress',
  'waiting',
  'done',
  'skipped',
] as const;
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number];

export const WORKFLOW_STEP_GATES = [
  'none',
  'readonly',
  'user_confirm',
  'plan_approval',
  'verify_evidence',
] as const;
export type WorkflowStepGate = (typeof WORKFLOW_STEP_GATES)[number];

export interface WorkflowStep {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly gate: WorkflowStepGate;
  readonly required: boolean;
  readonly allowDirectExecution: boolean;
  readonly recommendedRoles?: readonly SpecialistRoleId[];
  readonly status: WorkflowStepStatus;
  readonly summary?: string;
  readonly evidence?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  /** Phase 5 Q2: deterministic task-scope + code-version fingerprint recorded when verification passed. */
  readonly verifiedScopeFingerprint?: string;
  /** Phase 5 Q2: Git HEAD SHA captured when verification passed (omitted in non-Git workspaces). */
  readonly verifiedGitHeadSha?: string;
  /** Content-only workspace digest captured when verification passed (invariant across pure git commit). */
  readonly verifiedContentDigest?: string;
  /** Phase 5 Q2: task keys covered by this verification pass. */
  readonly verifiedTaskKeys?: readonly string[];
  /** Phase 5 Q2: ISO timestamp of this verification pass. */
  readonly verifiedAt?: string;
}

export const WORK_SESSION_PRESETS = ['ship', 'shape', 'fix', 'epic', 'research', 'quick'] as const;
export type WorkSessionPreset = (typeof WORK_SESSION_PRESETS)[number];

export const WORK_SESSION_PHASE_GATES = ['none', 'plan_approval', 'readonly_only'] as const;
export type WorkSessionPhaseGate = (typeof WORK_SESSION_PHASE_GATES)[number];

export const WORK_SESSION_VERIFICATION_MODES = ['quick', 'strict'] as const;
export type WorkSessionVerificationMode = (typeof WORK_SESSION_VERIFICATION_MODES)[number];

export const WORK_SESSION_STATUSES = [
  'active',
  'waiting',
  'paused',
  'blocked',
  'done',
  'failed',
  'cancelled',
] as const;
export type WorkSessionStatus = (typeof WORK_SESSION_STATUSES)[number];

export type WorkSessionTransitionActor = 'user' | 'agent' | 'main_guard' | 'system';

export interface WorkSessionPolicy {
  readonly style: SessionStyle;
  readonly preset?: WorkSessionPreset;
  readonly complexity?: TaskComplexity;
  readonly phaseGate: WorkSessionPhaseGate;
  readonly verificationMode: WorkSessionVerificationMode;
  readonly noWorktree?: boolean;
}

export interface WorkSessionPolicyPatch {
  readonly style?: SessionStyle;
  readonly preset?: WorkSessionPreset | null;
  readonly complexity?: TaskComplexity | null;
  readonly phaseGate?: WorkSessionPhaseGate;
  readonly verificationMode?: WorkSessionVerificationMode;
  readonly noWorktree?: boolean;
}

export interface WorkSessionTransitionRecord {
  readonly id: number;
  readonly workSessionId: string;
  readonly fromStatus: WorkSessionStatus;
  readonly toStatus: WorkSessionStatus;
  readonly reason?: string;
  readonly actor: WorkSessionTransitionActor;
  readonly createdAt: string;
}

export const DEFAULT_SESSION_STYLE: SessionStyle = 'sage';

export const DEFAULT_WORK_SESSION_POLICY: WorkSessionPolicy = {
  style: DEFAULT_SESSION_STYLE,
  phaseGate: 'none',
  verificationMode: 'quick',
};

export function isSessionStyle(value: unknown): value is SessionStyle {
  return typeof value === 'string' && (SESSION_STYLES as readonly string[]).includes(value);
}

export function normalizeSessionStyle(raw: unknown): SessionStyle | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === '智者') return 'sage';
  if (cleaned === 'orch' || cleaned === '编排') return 'orchestrator';
  return isSessionStyle(cleaned) ? cleaned : undefined;
}

export function parseSessionStyleStrict(raw: string): SessionStyle {
  const normalized = normalizeSessionStyle(raw);
  if (!normalized) {
    throw new Error(
      `Invalid session style '${raw}'. Expected one of: ${SESSION_STYLES.join(', ')}.`,
    );
  }
  return normalized;
}

export function isTaskComplexity(value: unknown): value is TaskComplexity {
  return (
    typeof value === 'string' && (TASK_COMPLEXITIES as readonly string[]).includes(value)
  );
}

export function normalizeTaskComplexity(raw: unknown): TaskComplexity | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === '简单' || cleaned === 'low' || cleaned === 'light') return 'simple';
  if (cleaned === '中等' || cleaned === 'mid' || cleaned === 'normal') return 'medium';
  if (cleaned === '复杂' || cleaned === 'high' || cleaned === 'heavy') return 'complex';
  return isTaskComplexity(cleaned) ? cleaned : undefined;
}

export function parseTaskComplexityStrict(raw: string): TaskComplexity {
  const normalized = normalizeTaskComplexity(raw);
  if (!normalized) {
    throw new Error(
      `Invalid task complexity '${raw}'. Expected one of: ${TASK_COMPLEXITIES.join(', ')}.`,
    );
  }
  return normalized;
}

export function inferDefaultComplexityForPreset(
  preset?: WorkSessionPreset,
): TaskComplexity {
  switch (preset) {
    case 'epic':
      return 'complex';
    case 'fix':
    case 'shape':
      return 'medium';
    case 'ship':
    case 'research':
    case 'quick':
    default:
      return 'simple';
  }
}

export function resolveEffectiveComplexity(
  policy?: Partial<WorkSessionPolicy>,
): TaskComplexity {
  if (policy?.complexity && isTaskComplexity(policy.complexity)) {
    return policy.complexity;
  }
  return inferDefaultComplexityForPreset(policy?.preset);
}

export function isWorkflowStepStatus(value: unknown): value is WorkflowStepStatus {
  return (
    typeof value === 'string' && (WORKFLOW_STEP_STATUSES as readonly string[]).includes(value)
  );
}

export function isWorkflowStepGate(value: unknown): value is WorkflowStepGate {
  return (
    typeof value === 'string' && (WORKFLOW_STEP_GATES as readonly string[]).includes(value)
  );
}

export function normalizeStoredWorkflowSteps(raw: unknown): WorkflowStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: WorkflowStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
    if (!id || !title) continue;
    const kind =
      typeof rec['kind'] === 'string' && rec['kind'].trim() ? rec['kind'].trim() : id;
    const gate: WorkflowStepGate = isWorkflowStepGate(rec['gate']) ? rec['gate'] : 'none';
    const status: WorkflowStepStatus = isWorkflowStepStatus(rec['status'])
      ? rec['status']
      : 'pending';
    const recommendedRoles = Array.isArray(rec['recommendedRoles'])
      ? (rec['recommendedRoles'].filter(
          (r): r is SpecialistRoleId => typeof r === 'string' && r.trim().length > 0,
        ) as SpecialistRoleId[])
      : undefined;
    steps.push({
      id,
      title,
      kind,
      gate,
      required: rec['required'] !== false,
      allowDirectExecution: rec['allowDirectExecution'] !== false,
      ...(recommendedRoles && recommendedRoles.length > 0 ? { recommendedRoles } : {}),
      status,
      ...(typeof rec['summary'] === 'string' && rec['summary'].trim()
        ? { summary: rec['summary'].trim() }
        : {}),
      ...(typeof rec['evidence'] === 'string' && rec['evidence'].trim()
        ? { evidence: rec['evidence'].trim() }
        : {}),
      ...(typeof rec['startedAt'] === 'string' && rec['startedAt'].trim()
        ? { startedAt: rec['startedAt'].trim() }
        : {}),
      ...(typeof rec['finishedAt'] === 'string' && rec['finishedAt'].trim()
        ? { finishedAt: rec['finishedAt'].trim() }
        : {}),
      ...(typeof rec['verifiedScopeFingerprint'] === 'string' &&
      rec['verifiedScopeFingerprint'].trim()
        ? { verifiedScopeFingerprint: rec['verifiedScopeFingerprint'].trim() }
        : {}),
      ...(typeof rec['verifiedGitHeadSha'] === 'string' && rec['verifiedGitHeadSha'].trim()
        ? { verifiedGitHeadSha: rec['verifiedGitHeadSha'].trim() }
        : {}),
      ...(typeof rec['verifiedContentDigest'] === 'string' && rec['verifiedContentDigest'].trim()
        ? { verifiedContentDigest: rec['verifiedContentDigest'].trim() }
        : {}),
      ...(Array.isArray(rec['verifiedTaskKeys'])
        ? {
            verifiedTaskKeys: rec['verifiedTaskKeys'].filter(
              (k): k is string => typeof k === 'string' && k.trim().length > 0,
            ),
          }
        : {}),
      ...(typeof rec['verifiedAt'] === 'string' && rec['verifiedAt'].trim()
        ? { verifiedAt: rec['verifiedAt'].trim() }
        : {}),
    });
  }
  return steps.length > 0 ? steps : undefined;
}

export function isWorkSessionPreset(value: unknown): value is WorkSessionPreset {
  return typeof value === 'string' && (WORK_SESSION_PRESETS as readonly string[]).includes(value);
}

export function parseWorkSessionPresetStrict(raw: string): WorkSessionPreset {
  const cleaned = raw.trim().toLowerCase();
  if (!isWorkSessionPreset(cleaned)) {
    throw new Error(
      `Invalid session preset '${raw}'. Expected one of: ${WORK_SESSION_PRESETS.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isWorkSessionPhaseGate(value: unknown): value is WorkSessionPhaseGate {
  return (
    typeof value === 'string' && (WORK_SESSION_PHASE_GATES as readonly string[]).includes(value)
  );
}

export function parseWorkSessionPhaseGateStrict(raw: string): WorkSessionPhaseGate {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'off' || cleaned === 'clear') return 'none';
  if (!isWorkSessionPhaseGate(cleaned)) {
    throw new Error(
      `Invalid phaseGate '${raw}'. Expected one of: ${WORK_SESSION_PHASE_GATES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isWorkSessionVerificationMode(
  value: unknown,
): value is WorkSessionVerificationMode {
  return (
    typeof value === 'string' &&
    (WORK_SESSION_VERIFICATION_MODES as readonly string[]).includes(value)
  );
}

export function parseWorkSessionVerificationModeStrict(
  raw: string,
): WorkSessionVerificationMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isWorkSessionVerificationMode(cleaned)) {
    throw new Error(
      `Invalid verificationMode '${raw}'. Expected one of: ${WORK_SESSION_VERIFICATION_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isWorkSessionStatus(value: unknown): value is WorkSessionStatus {
  return typeof value === 'string' && (WORK_SESSION_STATUSES as readonly string[]).includes(value);
}

export function mapLegacyTaskStatusToWorkSessionStatus(raw: unknown): WorkSessionStatus {
  if (typeof raw !== 'string') return 'active';
  const cleaned = raw.trim().toLowerCase();
  if (isWorkSessionStatus(cleaned)) return cleaned;
  switch (cleaned) {
    case 'draft':
    case 'intent':
    case 'exploring':
    case 'planning':
    case 'approved':
    case 'splitting':
    case 'running':
    case 'executing':
      return 'active';
    case 'plan_ready':
    case 'plan_review':
    case 'verifying':
      return 'waiting';
    case 'completed':
      return 'done';
    default:
      return 'active';
  }
}

export function parseWorkSessionStatusStrict(raw: string): WorkSessionStatus {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'completed') return 'done';
  if (cleaned === 'running') return 'active';
  if (cleaned === 'verifying') return 'waiting';
  if (!isWorkSessionStatus(cleaned)) {
    throw new Error(
      `Invalid work session status '${raw}'. Expected one of: ${WORK_SESSION_STATUSES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isClosedWorkSessionStatus(status: WorkSessionStatus): boolean {
  return status === 'done' || status === 'cancelled';
}

export function resolveWorkSessionPolicy(
  base: Partial<WorkSessionPolicy> = DEFAULT_WORK_SESSION_POLICY,
  patch?: WorkSessionPolicyPatch,
): WorkSessionPolicy {
  const style: SessionStyle = patch?.style ?? base.style ?? DEFAULT_SESSION_STYLE;
  const preset: WorkSessionPreset | undefined =
    patch?.preset === null ? undefined : (patch?.preset ?? base.preset);
  const complexity: TaskComplexity | undefined =
    patch?.complexity === null ? undefined : (patch?.complexity ?? base.complexity);
  const phaseGate: WorkSessionPhaseGate = patch?.phaseGate ?? base.phaseGate ?? 'none';
  const verificationMode: WorkSessionVerificationMode =
    patch?.verificationMode ?? base.verificationMode ?? 'quick';
  const noWorktree: boolean | undefined =
    patch?.noWorktree === false
      ? undefined
      : patch?.noWorktree !== undefined
        ? patch.noWorktree
        : base.noWorktree;

  return {
    style,
    ...(preset ? { preset } : {}),
    ...(complexity ? { complexity } : {}),
    phaseGate,
    verificationMode,
    ...(noWorktree ? { noWorktree: true } : {}),
  };
}

/**
 * Normalizes both v12 `WorkSessionPolicy` and legacy v11 `TaskExecutionPolicy` JSON payloads.
 */
export function normalizeStoredWorkSessionPolicy(raw: unknown): WorkSessionPolicy {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_WORK_SESSION_POLICY };
  }
  const obj = raw as Record<string, unknown>;
  const style =
    normalizeSessionStyle(obj['style']) ??
    normalizeSessionStyle(obj['workflow']) ??
    normalizeSessionStyle(obj['workflowMode']) ??
    DEFAULT_SESSION_STYLE;
  const preset = isWorkSessionPreset(obj['preset']) ? obj['preset'] : undefined;
  const complexity = normalizeTaskComplexity(obj['complexity']);
  const legacyPlanGate = typeof obj['planGate'] === 'string' ? obj['planGate'].toLowerCase() : '';
  const phaseGate: WorkSessionPhaseGate = isWorkSessionPhaseGate(obj['phaseGate'])
    ? obj['phaseGate']
    : legacyPlanGate === 'required' || preset === 'epic'
      ? 'plan_approval'
      : preset === 'research'
        ? 'readonly_only'
        : 'none';
  const legacyVerifyGate =
    typeof obj['verifyGate'] === 'string' ? obj['verifyGate'].toLowerCase() : '';
  const verificationMode: WorkSessionVerificationMode = isWorkSessionVerificationMode(
    obj['verificationMode'],
  )
    ? obj['verificationMode']
    : legacyVerifyGate === 'strict' || preset === 'fix' || preset === 'shape' || preset === 'epic'
      ? 'strict'
      : 'quick';
  const noWorktree = obj['noWorktree'] === true || preset === 'research';

  return {
    style,
    ...(preset ? { preset } : {}),
    ...(complexity ? { complexity } : {}),
    phaseGate,
    verificationMode,
    ...(noWorktree ? { noWorktree: true } : {}),
  };
}

export type WorkSessionConfirmationStage = 'none' | 'intent_align' | 'plan_approval';

export interface WorkSessionGateContext {
  readonly hasApprovedPlan?: boolean;
  readonly hasPendingDraftPlan?: boolean;
  /** True while `$shape` is still in its Turn 1 alignment phase (mechanical first-turn readonly guardrail). */
  readonly isShapeFirstTurn?: boolean;
  /** True while `$shape` has completed Turn 1 alignment and is awaiting user confirmation before Turn 2. */
  readonly isShapeAwaitingConfirm?: boolean;
}

export function resolveEffectivePhaseGate(
  session: { readonly status: WorkSessionStatus; readonly policy: WorkSessionPolicy },
  ctx?: { readonly hasApprovedPlan?: boolean },
): WorkSessionPhaseGate {
  const gate = session.policy.phaseGate ?? 'none';
  if (gate === 'none') return 'none';
  if (gate === 'readonly_only') return 'readonly_only';
  if (ctx?.hasApprovedPlan || session.status === 'done') {
    return 'none';
  }
  return 'plan_approval';
}

export function resolveWorkSessionConfirmationStage(
  session: { readonly status: WorkSessionStatus; readonly policy: WorkSessionPolicy },
  ctx?: WorkSessionGateContext,
): WorkSessionConfirmationStage {
  if (isClosedWorkSessionStatus(session.status)) return 'none';
  if (session.policy.phaseGate === 'plan_approval' && !ctx?.hasApprovedPlan) {
    return 'plan_approval';
  }
  if (ctx?.hasPendingDraftPlan && !ctx?.hasApprovedPlan) {
    return 'plan_approval';
  }
  if (
    session.policy.preset === 'shape' &&
    (ctx?.isShapeFirstTurn || ctx?.isShapeAwaitingConfirm)
  ) {
    return 'intent_align';
  }
  return 'none';
}

export function isWorkSessionWorkspaceWriteGated(
  session: { readonly status: WorkSessionStatus; readonly policy: WorkSessionPolicy },
  ctx?: WorkSessionGateContext,
): boolean {
  if (resolveEffectivePhaseGate(session, ctx) !== 'none') return true;
  if (
    session.policy.preset === 'shape' &&
    Boolean(ctx?.isShapeFirstTurn) &&
    !isClosedWorkSessionStatus(session.status)
  ) {
    return true;
  }
  return false;
}

export function formatWorkSessionPolicyCompact(policy: WorkSessionPolicy): string {
  const parts: string[] = [policy.style];
  if (policy.preset) parts.push(`$${policy.preset}`);
  const inferred = inferDefaultComplexityForPreset(policy.preset);
  if (policy.complexity && policy.complexity !== inferred) {
    parts.push(policy.complexity);
  }
  if (policy.verificationMode === 'strict') parts.push('strict');
  if (policy.phaseGate === 'plan_approval') parts.push('plan-gate');
  if (policy.phaseGate === 'readonly_only') parts.push('ro-gate');
  if (policy.noWorktree) parts.push('no-wt');
  return parts.join('·');
}

/**
 * Clean 7-state WorkSession transition topology.
 */
export const VALID_WORK_SESSION_TRANSITIONS: Readonly<
  Record<WorkSessionStatus, readonly WorkSessionStatus[]>
> = {
  active: ['waiting', 'paused', 'blocked', 'done', 'failed', 'cancelled'],
  waiting: ['active', 'paused', 'blocked', 'done', 'failed', 'cancelled'],
  paused: ['active', 'waiting', 'blocked', 'done', 'cancelled'],
  blocked: ['active', 'waiting', 'paused', 'done', 'failed', 'cancelled'],
  failed: ['active', 'waiting', 'paused', 'blocked', 'cancelled'],
  done: ['active'],
  cancelled: ['active'],
};

export function canTransitionWorkSession(
  from: WorkSessionStatus,
  to: WorkSessionStatus,
): boolean {
  if (from === to) return true;
  return VALID_WORK_SESSION_TRANSITIONS[from].includes(to);
}

export interface WorkSessionTransitionContext {
  readonly hasApprovedPlan: boolean;
  readonly hasPendingDraftPlan?: boolean;
  readonly verificationSummary?: string;
  readonly actor?: WorkSessionTransitionActor;
}

export interface WorkSessionTransitionEvaluation {
  readonly allowed: boolean;
  readonly reason?: string;
}

export function evaluateWorkSessionTransition(
  session: { readonly status: WorkSessionStatus; readonly policy: WorkSessionPolicy },
  to: WorkSessionStatus,
  ctx: WorkSessionTransitionContext,
): WorkSessionTransitionEvaluation {
  if (session.status === to) return { allowed: true };

  if (!canTransitionWorkSession(session.status, to)) {
    return {
      allowed: false,
      reason: `Cannot transition work session from '${session.status}' to '${to}'. Allowed next states: ${VALID_WORK_SESSION_TRANSITIONS[session.status].join(', ')}.`,
    };
  }

  if (to === 'done' && session.policy.verificationMode === 'strict' && ctx.actor !== 'user') {
    const hasEvidence = Boolean(ctx.verificationSummary?.trim());
    if (!hasEvidence) {
      return {
        allowed: false,
        reason:
          'Strict verification requires concrete verificationSummary evidence before marking session done.',
      };
    }
  }

  return { allowed: true };
}

export function getAllowedNextWorkSessionStatuses(
  session: { readonly status: WorkSessionStatus; readonly policy: WorkSessionPolicy },
  ctx: WorkSessionTransitionContext,
): WorkSessionStatus[] {
  return VALID_WORK_SESSION_TRANSITIONS[session.status].filter(
    (candidate) => evaluateWorkSessionTransition(session, candidate, ctx).allowed,
  );
}

export interface DynamicStageNode {
  readonly id: string;
  readonly label: string;
  readonly state: 'done' | 'current' | 'upcoming' | 'warn' | 'error';
}

export function buildWorkflowStepRail(
  session: {
    readonly status: WorkSessionStatus;
    readonly workflowSteps?: readonly WorkflowStep[];
  },
): DynamicStageNode[] | undefined {
  const steps = session.workflowSteps;
  if (!steps || steps.length <= 1) return undefined;
  const isWarnStatus = session.status === 'paused' || session.status === 'blocked';
  const isErrorStatus = session.status === 'failed' || session.status === 'cancelled';

  let currentFound = false;
  return steps.map((step) => {
    if (session.status === 'done' || step.status === 'done' || step.status === 'skipped') {
      return { id: step.id, label: step.id, state: 'done' as const };
    }
    if (step.status === 'in_progress' || step.status === 'waiting' || !currentFound) {
      currentFound = true;
      return {
        id: step.id,
        label:
          isWarnStatus || isErrorStatus
            ? `${step.id}(${session.status})`
            : step.status === 'waiting'
              ? `${step.id}(wait)`
              : step.id,
        state: isErrorStatus
          ? ('error' as const)
          : isWarnStatus || step.status === 'waiting'
            ? ('warn' as const)
            : ('current' as const),
      };
    }
    return { id: step.id, label: step.id, state: 'upcoming' as const };
  });
}

export function buildDynamicStageRail(
  session: { readonly status: WorkSessionStatus; readonly policy: WorkSessionPolicy },
  ctx?: WorkSessionGateContext & { readonly isLiveRunning?: boolean },
): DynamicStageNode[] {
  const needsPlanGate =
    session.policy.phaseGate === 'plan_approval' ||
    Boolean(ctx?.hasPendingDraftPlan && !ctx?.hasApprovedPlan);
  const approved = Boolean(ctx?.hasApprovedPlan);
  const hasShapeContext =
    session.policy.preset === 'shape' &&
    (ctx?.isShapeFirstTurn !== undefined || ctx?.isShapeAwaitingConfirm !== undefined);
  const needsAlignStage = !needsPlanGate && hasShapeContext;
  const shapeAlignPending = Boolean(ctx?.isShapeFirstTurn || ctx?.isShapeAwaitingConfirm);

  const stages: Array<{ id: string; label: string }> = [
    ...(needsPlanGate ? [{ id: 'plan', label: 'plan' }] : []),
    ...(needsAlignStage ? [{ id: 'align', label: 'align' }] : []),
    { id: 'active', label: 'active' },
    { id: 'waiting', label: 'review' },
    { id: 'done', label: 'done' },
  ];

  const activeIdx = (() => {
    if (session.status === 'done') return stages.length - 1;
    if (needsPlanGate && !approved) return 0;
    if (needsAlignStage && shapeAlignPending) return 0;
    if (session.status === 'waiting') {
      return stages.findIndex((s) => s.id === 'waiting');
    }
    return stages.findIndex((s) => s.id === 'active');
  })();

  const isWarnStatus = session.status === 'paused' || session.status === 'blocked';
  const isErrorStatus = session.status === 'failed' || session.status === 'cancelled';

  return stages.map((st, idx) => {
    if (session.status === 'done') {
      return { id: st.id, label: st.label, state: 'done' };
    }
    if (idx < activeIdx) {
      return { id: st.id, label: st.label, state: 'done' };
    }
    if (idx === activeIdx) {
      return {
        id: st.id,
        label: isWarnStatus || isErrorStatus ? `${st.label}(${session.status})` : st.label,
        state: isErrorStatus ? 'error' : isWarnStatus ? 'warn' : 'current',
      };
    }
    return { id: st.id, label: st.label, state: 'upcoming' };
  });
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
    readonly commandSummary?: string;
    readonly reason?: string;
    readonly denyDetail?: string;
  }[];
  readonly hasProgress?: boolean;
}

const NON_BENIGN_PERMISSION_DENIAL_REASONS = new Set([
  'approval_wait_timeout',
  'non_interactive_ask_denied',
]);

const WRITE_TOOL_NAMES_FOR_DENIAL = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'patch_file',
  'apply_patch',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

const MUTATING_SHELL_DENIAL_RE =
  /(?:\b(?:git\s+(?:push|commit|merge|rebase|reset|checkout|cherry-pick|tag|clean)\b|rm\s+|mv\s+|cp\s+|chmod\s+|chown\s+|sudo\s+|sed\s+(?:[^\n]*\s)?(?:-[^\s]*i|--in-place\b)|tee\b|sqlite3\b|docker\s+(?:push|compose\s+up|rm)\b|kubectl\s+(?:apply|delete|rollout)\b|pnpm\s+publish\b|npm\s+publish\b))/iu;

/**
 * Returns true when a permission denial record represents a benign read-only gate denial
 * (e.g. `readonly_shell_denied` on a non-mutating inspection attempt), rather than a user denial
 * or an attempted write/mutating action.
 */
export function isBenignReadOnlyShellDenial(denial: {
  readonly toolName?: string;
  readonly title?: string;
  readonly toolTitle?: string;
  readonly commandSummary?: string;
  readonly reason?: string;
}): boolean {
  const reason = denial.reason?.trim().toLowerCase();
  if (!reason) return false;
  if (reason.startsWith('user_denied') || NON_BENIGN_PERMISSION_DENIAL_REASONS.has(reason)) {
    return false;
  }
  const toolLower = denial.toolName?.trim().toLowerCase() ?? '';
  if (toolLower && WRITE_TOOL_NAMES_FOR_DENIAL.has(toolLower)) {
    return false;
  }
  const effectiveTitle = denial.toolTitle ?? denial.title;
  if (
    isMutatingDeniedPermission({
      toolName: denial.toolName,
      title: effectiveTitle,
      commandSummary: denial.commandSummary,
      reason: denial.reason,
    })
  ) {
    return false;
  }
  const cmdText = `${denial.commandSummary ?? ''} ${denial.toolTitle ?? ''} ${denial.title ?? ''}`.trim();
  if (cmdText && MUTATING_SHELL_DENIAL_RE.test(cmdText)) {
    return false;
  }
  return (
    reason === 'readonly_shell_denied' ||
    reason === 'work_session_orchestration_only' ||
    reason === 'workspace_readonly_phase_gate'
  );
}

/**
 * Returns true when `deniedPermissions` is non-empty and EVERY entry is a benign read-only gate denial.
 */
export function isOnlyBenignReadOnlyShellDenials(
  deniedPermissions?: readonly {
    readonly toolName?: string;
    readonly title?: string;
    readonly toolTitle?: string;
    readonly commandSummary?: string;
    readonly reason?: string;
  }[],
): boolean {
  if (!deniedPermissions || deniedPermissions.length === 0) return false;
  return deniedPermissions.every((d) => isBenignReadOnlyShellDenial(d));
}

export function detectEmptyOrInterruptedTurn(
  input: EmptyOrInterruptedTurnInput,
): {
  readonly reason: string;
  readonly code?: 'empty_output_after_permission_denial' | 'empty_output' | 'interrupted';
  readonly benignReadOnlyShellOnly?: boolean;
} | null {
  const stop = input.stopReason?.trim().toLowerCase();
  if (stop === 'cancelled') {
    return { code: 'interrupted', reason: 'Execution turn stopped early (stopReason=cancelled).' };
  }
  if (stop === 'error') {
    return { code: 'interrupted', reason: 'Execution turn ended with error (stopReason=error).' };
  }
  if (!input.replyContent.trim() && !input.hasProgress) {
    const denied = input.deniedPermissions ?? [];
    if (denied.length > 0) {
      const summary = denied
        .slice(0, 3)
        .map((d) => d.commandSummary || d.toolTitle || d.toolName || d.reason || 'permission_denied')
        .join(', ');
      return {
        code: 'empty_output_after_permission_denial',
        reason: `Execution turn returned empty output after permission denial (${summary}).`,
        benignReadOnlyShellOnly: isOnlyBenignReadOnlyShellDenials(denied),
      };
    }
    return {
      code: 'empty_output',
      reason: '本轮执行未产生正文输出（empty output with no recorded progress）。',
    };
  }
  return null;
}

import crypto from 'node:crypto';
import { buildSessionTaskTree, isPendingWorkerProposal } from './session-task-tree.js';
import {
  extractReviewVerdictAndFindings,
  type ReviewVerdict,
} from './task-outcome-evaluator.js';
import type {
  ReviewFindingRecord,
  RunRecord,
  SessionTask,
  StoredMessage,
  TaskAcceptanceResultRecord,
  WorkflowStep,
  WorkflowStepStatus,
  WorkSession,
} from './types.js';

export type VerificationGateTargetKind =
  | 'verify_step'
  | 'mark_remaining_steps'
  | 'session_complete';

export type VerificationBlockerKind =
  | 'unfinished_task'
  | 'waiting_approval_task'
  | 'failed_task'
  | 'blocked_task'
  | 'pending_proposal'
  | 'active_worker_run'
  | 'unresolved_review_findings'
  | 'stale_verification_evidence'
  | 'concurrent_state_changed'
  | 'missing_verification_evidence';

export interface VerificationBlocker {
  readonly kind: VerificationBlockerKind;
  readonly key: string;
  readonly title?: string;
  readonly status?: string;
  readonly reason: string;
  readonly nextAction: string;
}

export interface VerificationScopeReceipt {
  readonly fingerprint: string;
  readonly gitHeadSha?: string;
  readonly contentDigest?: string;
  readonly taskKeys: readonly string[];
  readonly taskCount: number;
  readonly verifiedAt: string;
  readonly maxTaskUpdatedAt?: string;
}

export interface VerificationGateTaskOutcomeHint {
  readonly reviewVerdict?: ReviewVerdict;
  readonly blockingFindings?: readonly string[];
  readonly errorCategory?: string;
  readonly rawOutput?: string;
}

export interface EvaluateVerificationGateInput {
  readonly session: WorkSession;
  readonly targetKind: VerificationGateTargetKind;
  readonly targetStep?: WorkflowStep;
  readonly targetStatus?: WorkflowStepStatus;
  readonly tasks: readonly SessionTask[];
  readonly activeWorkerRuns?: readonly RunRecord[];
  readonly taskOutcomes?: ReadonlyMap<string, VerificationGateTaskOutcomeHint>;
  readonly reviewFindings?: readonly ReviewFindingRecord[];
  readonly taskAcceptanceResults?: readonly TaskAcceptanceResultRecord[];
  readonly currentWorkspaceSnapshot?: string;
  readonly currentWorkspaceContentDigest?: string;
  readonly summary?: string;
  readonly evidence?: string;
  readonly gitHeadSha?: string;
  readonly expectedSnapshotFingerprint?: string;
  readonly nowIso?: string;
}

export interface VerificationGateEvaluation {
  readonly allowed: boolean;
  readonly targetKind: VerificationGateTargetKind;
  readonly sessionCode?: string;
  readonly blockingKeys: readonly string[];
  readonly blockers: readonly VerificationBlocker[];
  readonly reason?: string;
  readonly nextAction?: string;
  readonly receipt: VerificationScopeReceipt;
  readonly staleTaskKeys?: readonly string[];
  readonly isReadOnlyZeroTaskPass?: boolean;
}

export class VerificationGateError extends Error {
  readonly code = 'VERIFICATION_GATE_BLOCKED';
  readonly sessionCode?: string;
  readonly evaluation: VerificationGateEvaluation;
  readonly blockingKeys: readonly string[];
  readonly nextAction: string;

  constructor(evaluation: VerificationGateEvaluation) {
    const keysStr =
      evaluation.blockingKeys.length > 0 ? ` [${evaluation.blockingKeys.join(', ')}]` : '';
    const msg =
      evaluation.reason ??
      `Verification gate blocked (${evaluation.targetKind})${keysStr}. ${evaluation.nextAction ?? ''}`.trim();
    super(msg);
    this.name = 'VerificationGateError';
    if (evaluation.sessionCode) {
      this.sessionCode = evaluation.sessionCode;
    }
    this.evaluation = evaluation;
    this.blockingKeys = evaluation.blockingKeys;
    this.nextAction =
      evaluation.nextAction ??
      'Resolve all blocking tasks, approvals, review findings, or stale evidence before verifying/completing.';
  }
}

/**
 * Returns true strictly for workflow steps explicitly marked as verification/acceptance steps.
 */
export function isVerificationWorkflowStep(step: Pick<WorkflowStep, 'id' | 'kind' | 'gate'>): boolean {
  if (step.gate === 'verify_evidence') return true;
  const kind = step.kind.trim().toLowerCase();
  const id = step.id.trim().toLowerCase();
  return kind === 'verify' || id === 'verify' || id === 'execute_and_verify';
}

function getContainerTaskIdSet(tasks: readonly SessionTask[]): Set<string> {
  const roots = buildSessionTaskTree(tasks);
  const containers = new Set<string>();
  const visit = (nodes: readonly (typeof roots)[number][]): void => {
    for (const node of nodes) {
      if (node.isContainer) {
        containers.add(node.id);
      }
      if (node.children.length > 0) visit(node.children);
    }
  };
  visit(roots);
  return containers;
}

const SUPERSEDED_NOTE_RE = /\b(?:superseded_by|replaced_by|waived)\s*[:：]\s*\S+/iu;

function isTaskExplicitlySupersededOrWaived(
  task: SessionTask,
  allTasks: readonly SessionTask[],
): boolean {
  if (task.status === 'skipped' || task.status === 'cancelled') return true;
  if (task.status !== 'failed' && task.status !== 'blocked') return false;
  if (task.note && SUPERSEDED_NOTE_RE.test(task.note)) {
    return true;
  }
  const key = task.key?.trim();
  if (!key) return false;
  const keyLower = key.toLowerCase();
  return allTasks.some((other) => {
    if (other.id === task.id || other.status !== 'done') return false;
    const note = other.note?.trim();
    if (!note) return false;
    const lower = note.toLowerCase();
    return (
      lower.includes(`supersedes:${keyLower}`) ||
      lower.includes(`replaces:${keyLower}`) ||
      lower.includes(`replaces_failed:${keyLower}`)
    );
  });
}

function isReviewerTask(task: SessionTask): boolean {
  return task.roleId === 'reviewer' || task.stepId?.trim().toLowerCase() === 'review';
}

function isVerificationOrReviewTask(task: SessionTask): boolean {
  if (isReviewerTask(task)) return true;
  const step = task.stepId?.trim().toLowerCase();
  if (step === 'verify' || step === 'review') return true;
  const key = task.key?.trim().toLowerCase() ?? '';
  if (key.includes('verify') || key.includes('review')) return true;
  if (task.summary?.trim().startsWith('[standard-check:')) return true;
  return false;
}

const PURE_DELIVERY_TASK_RE =
  /\b(?:commit|merge|ff[- ]?merge|rebase|push|secret[- ]?scan|deliver(?:y)?|ship|publish|cleanup|clean[- ]?worktree|worktree|pr|mr|tag|release)\b|提交|合并|推送|密钥扫描|清理\s*worktree/iu;
const CODE_MUTATION_INTENT_RE =
  /\b(?:implement|fix|patch|refactor|rewrite|add\s+feature|modify|edit|remediat(?:e|ion)|update\s+code)\b|实现|修复|重构|整改|修改代码|补丁/iu;

/**
 * Returns true strictly for completed `@helper` Git-delivery/wrap-up tasks (commit, rebase,
 * merge, secret-scan, push, worktree cleanup) that carry no code-implementation or remediation
 * semantics. Used to distinguish legitimate post-verify delivery steps from late code edits.
 */
function isPurePostVerifyDeliveryTask(task: SessionTask): boolean {
  if (task.status !== 'done') return false;
  if (task.taskKind === 'remediation' || task.taskKind === 'proposal') return false;
  const specKind = task.acceptanceSpec?.kind;
  if (specKind === 'implementation' || specKind === 'remediation') return false;
  // Explicit taskKind === 'delivery' takes precedence without sniffing title strings
  if (task.taskKind === 'delivery') return true;
  if (task.roleId !== 'helper') return false;
  const label = `${task.key ?? ''} ${task.title}`.trim();
  if (!label || !PURE_DELIVERY_TASK_RE.test(label)) return false;
  if (CODE_MUTATION_INTENT_RE.test(label)) return false;
  return true;
}

function isPostReviewCodeMutationTask(task: SessionTask): boolean {
  if (task.taskKind === 'proposal') return false;
  if (isReviewerTask(task) || isPurePostVerifyDeliveryTask(task)) return false;
  if (task.roleId === 'explorer' || task.roleId === 'oracle') return false;
  const specKind = task.acceptanceSpec?.kind;
  if (specKind === 'review' || specKind === 'design_review') return false;
  if (task.summary?.trim().startsWith('[standard-check:')) return false;
  return true;
}

function readContentDigestFromResult(
  row: Pick<TaskAcceptanceResultRecord, 'details'> | undefined,
): string | undefined {
  const raw = row?.details?.['contentDigest'];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

function taskTransitivelyDependsOn(
  startTask: SessionTask,
  targetTask: SessionTask,
  byUpperKey: ReadonlyMap<string, SessionTask>,
  byId: ReadonlyMap<string, SessionTask>,
): boolean {
  const targetId = targetTask.id;
  const targetKeyUpper = targetTask.key?.trim().toUpperCase();
  const visitedIds = new Set<string>([startTask.id]);
  const visitedKeys = new Set<string>();
  const stack: SessionTask[] = [startTask];

  const enqueueRef = (ref: string | undefined): boolean => {
    const cleaned = ref?.trim();
    if (!cleaned) return false;
    if (cleaned === targetId) return true;
    const upper = cleaned.toUpperCase();
    if (targetKeyUpper && upper === targetKeyUpper) return true;
    const nextById = byId.get(cleaned);
    if (nextById) {
      if (nextById.id === targetId) return true;
      if (!visitedIds.has(nextById.id)) {
        visitedIds.add(nextById.id);
        stack.push(nextById);
      }
      return false;
    }
    if (!visitedKeys.has(upper)) {
      visitedKeys.add(upper);
      const nextByKey = byUpperKey.get(upper);
      if (nextByKey) {
        if (nextByKey.id === targetId) return true;
        if (!visitedIds.has(nextByKey.id)) {
          visitedIds.add(nextByKey.id);
          stack.push(nextByKey);
        }
      }
    }
    return false;
  };

  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const dep of cur.dependsOn) {
      if (enqueueRef(dep)) return true;
    }
    if (enqueueRef(cur.proposedByTaskId)) return true;
    if (enqueueRef(cur.parentId)) return true;
  }
  return false;
}

function taskExplicitlyReferencesKey(
  task: SessionTask,
  targetKey: string | undefined,
  rawOutput?: string,
): boolean {
  const cleaned = targetKey?.trim();
  if (!cleaned) return false;
  const escaped = cleaned.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const keyRe = new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?=$|[^A-Za-z0-9_-])`, 'iu');
  const haystack = [task.title, task.objective, task.note ?? '', task.summary ?? '', rawOutput ?? ''].join('\n');
  return keyRe.test(haystack);
}

function taskTimestampMs(task: Pick<SessionTask, 'finishedAt' | 'updatedAt' | 'createdAt'>): number {
  const raw = task.finishedAt ?? task.updatedAt ?? task.createdAt;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Extracts the assistant output belonging strictly to `task` from a (possibly shared) worker
 * session transcript. Prefers slicing between `# Task Execution Brief:` turns, then falls back
 * to non-overlapping task execution time windows when multiple tasks share `workerSessionId`
 * (never blindly leaking a sibling task's assistant reply).
 */
export function sliceScopedTaskAssistantOutput(params: {
  readonly sessionCode: string;
  readonly task: SessionTask;
  readonly allSessionTasks: readonly SessionTask[];
  readonly messages: readonly Pick<StoredMessage, 'role' | 'content' | 'createdAt'>[];
}): string {
  const { sessionCode, task, allSessionTasks, messages } = params;
  if (!task.workerSessionId || messages.length === 0) {
    return task.summary ?? '';
  }

  const BRIEF_PREFIX = '# Task Execution Brief:';
  const briefIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role === 'user' && m.content.trimStart().startsWith(BRIEF_PREFIX)) {
      briefIndices.push(i);
    }
  }

  if (briefIndices.length > 0) {
    const keyPrefix = task.key ? `${BRIEF_PREFIX} ${sessionCode} · ${task.key}` : undefined;
    const titlePrefix = `${BRIEF_PREFIX} ${sessionCode} — ${task.title}`;
    let matchedBriefPos = -1;
    for (let idx = briefIndices.length - 1; idx >= 0; idx -= 1) {
      const msg = messages[briefIndices[idx]!]!;
      const firstLine = msg.content.trimStart().split(/\r?\n/u, 1)[0]?.trim() ?? '';
      const matchesKey =
        keyPrefix !== undefined &&
        (firstLine === keyPrefix ||
          firstLine.startsWith(`${keyPrefix} `) ||
          firstLine.startsWith(`${keyPrefix}—`));
      const matchesTitle = !keyPrefix && firstLine.startsWith(titlePrefix);
      if (matchesKey || matchesTitle) {
        matchedBriefPos = idx;
        break;
      }
    }
    if (matchedBriefPos >= 0) {
      const startIdx = briefIndices[matchedBriefPos]!;
      const endIdx =
        matchedBriefPos + 1 < briefIndices.length ? briefIndices[matchedBriefPos + 1]! : messages.length;
      const sliced = messages
        .slice(startIdx + 1, endIdx)
        .filter((m) => m.role === 'assistant')
        .map((m) => m.content.trim())
        .filter(Boolean);
      if (sliced.length > 0) {
        return sliced.join('\n\n');
      }
    }
  }

  const siblings = allSessionTasks.filter((t) => t.workerSessionId === task.workerSessionId);
  if (siblings.length <= 1) {
    const allAssistant = messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.content.trim())
      .filter(Boolean);
    if (allAssistant.length > 0) {
      return allAssistant.join('\n\n');
    }
    return task.summary ?? '';
  }

  const parseTime = (iso?: string): number | undefined => {
    if (!iso) return undefined;
    const ts = Date.parse(iso);
    return Number.isFinite(ts) ? ts : undefined;
  };
  const taskStart = parseTime(task.startedAt);
  const taskEnd = parseTime(task.finishedAt);
  let windowStart = taskStart !== undefined ? taskStart - 2_000 : -Infinity;
  let windowEnd = taskEnd !== undefined ? taskEnd + 2_000 : Infinity;

  for (const sib of siblings) {
    if (sib.id === task.id) continue;
    const sibStart = parseTime(sib.startedAt);
    const sibEnd = parseTime(sib.finishedAt);
    if (taskStart !== undefined && sibEnd !== undefined && sibEnd <= taskStart) {
      windowStart = Math.max(windowStart, sibEnd);
    }
    if (taskStart !== undefined && sibStart !== undefined && sibStart > taskStart) {
      windowEnd = Math.min(windowEnd, sibStart - 1);
    }
  }

  const windowed = messages
    .filter((m) => {
      if (m.role !== 'assistant') return false;
      const ts = parseTime(m.createdAt);
      if (ts === undefined) return false;
      return ts >= windowStart && ts <= windowEnd;
    })
    .map((m) => m.content.trim())
    .filter(Boolean);
  if (windowed.length > 0) {
    return windowed.join('\n\n');
  }

  return task.summary ?? '';
}

export interface UnresolvedReviewerFailure {
  readonly task: SessionTask;
  readonly verdict?: ReviewVerdict;
  readonly blockingFindings: readonly string[];
}

/**
 * Q2 lineage-scoped unresolved reviewer failure resolver shared across verification gates
 * and C2 milestone recovery packets.
 */
export function findUnresolvedReviewerFailures(params: {
  readonly allTasks: readonly SessionTask[];
  readonly scopedTasks: readonly SessionTask[];
  readonly taskOutcomes?: ReadonlyMap<string, VerificationGateTaskOutcomeHint>;
}): readonly UnresolvedReviewerFailure[] {
  const containerIds = getContainerTaskIdSet(params.allTasks);
  const executableTasks = params.allTasks.filter(
    (t) => !isPendingWorkerProposal(t) && !containerIds.has(t.id),
  );
  const taskByUpperKey = new Map<string, SessionTask>();
  const taskById = new Map<string, SessionTask>();
  for (const t of params.allTasks) {
    taskById.set(t.id, t);
  }
  for (const t of executableTasks) {
    if (t.key?.trim()) taskByUpperKey.set(t.key.trim().toUpperCase(), t);
  }

  const doneReviewerTasks = params.scopedTasks
    .filter((t) => !isPendingWorkerProposal(t) && !containerIds.has(t.id) && t.status === 'done' && isReviewerTask(t))
    .map((task) => {
      const hint = params.taskOutcomes?.get(task.id);
      const fallbackText = [hint?.rawOutput ?? '', task.summary ?? ''].filter(Boolean).join('\n');
      const parsed =
        hint?.reviewVerdict !== undefined || (hint?.blockingFindings && hint.blockingFindings.length > 0)
          ? {
              reviewVerdict: hint.reviewVerdict,
              blockingFindings: hint.blockingFindings ?? [],
            }
          : extractReviewVerdictAndFindings(fallbackText);
      return {
        task,
        verdict: parsed.reviewVerdict,
        blockingFindings: parsed.blockingFindings,
        rawOutput: hint?.rawOutput,
        tsMs: taskTimestampMs(task),
      };
    });

  const passingReviews = doneReviewerTasks.filter(
    (r) => r.verdict === 'PASS' && r.blockingFindings.length === 0,
  );
  const doneNonReviewerTasks = executableTasks.filter(
    (t) => t.status === 'done' && !isReviewerTask(t),
  );

  const unresolved: UnresolvedReviewerFailure[] = [];
  for (const rev of doneReviewerTasks) {
    if (rev.verdict !== 'FAIL' && rev.blockingFindings.length === 0) continue;
    const clearedByLaterPass = passingReviews.some((pass) => {
      if (pass.task.id === rev.task.id || pass.tsMs < rev.tsMs) return false;
      if (taskTransitivelyDependsOn(pass.task, rev.task, taskByUpperKey, taskById)) {
        return true;
      }
      if (taskExplicitlyReferencesKey(pass.task, rev.task.key, pass.rawOutput)) {
        const hasInterveningFix = doneNonReviewerTasks.some((t) => {
          const tMs = taskTimestampMs(t);
          return tMs >= rev.tsMs && tMs <= pass.tsMs;
        });
        if (hasInterveningFix) return true;
      }
      return false;
    });
    if (clearedByLaterPass) continue;
    unresolved.push({
      task: rev.task,
      ...(rev.verdict ? { verdict: rev.verdict } : {}),
      blockingFindings: rev.blockingFindings,
    });
  }

  return unresolved;
}

/**
 * Computes a deterministic verification scope receipt binding the current effective tasks
 * (`key`, `status`, `attempts`, `updatedAt`, `finishedAt`, `summary`, `error`) and optional
 * Git HEAD SHA. Any post-verify task addition, retry, status change, or HEAD shift changes
 * the fingerprint.
 */
export function computeVerificationScopeReceipt(
  tasks: readonly SessionTask[],
  options?: {
    readonly gitHeadSha?: string;
    readonly contentDigest?: string;
    readonly verifiedAt?: string;
  },
): VerificationScopeReceipt {
  const containers = getContainerTaskIdSet(tasks);
  const effective = tasks
    .filter((t) => !containers.has(t.id) && t.taskKind !== 'proposal')
    .sort((a, b) => a.id.localeCompare(b.id));

  const hash = crypto.createHash('sha256');
  hash.update(`git:${options?.gitHeadSha?.trim() || 'no-git'}\n`);

  const taskKeys: string[] = [];
  let maxUpdatedAt: string | undefined;
  let maxUpdatedMs = -1;

  for (const t of effective) {
    const key = t.key ?? t.id;
    taskKeys.push(key);
    const updatedMs = Date.parse(t.updatedAt);
    if (Number.isFinite(updatedMs) && updatedMs > maxUpdatedMs) {
      maxUpdatedMs = updatedMs;
      maxUpdatedAt = t.updatedAt;
    }
    hash.update(
      [
        t.id,
        key,
        t.status,
        String(t.attempts),
        t.taskKind ?? 'task',
        t.stepId ?? '',
        t.updatedAt,
        t.finishedAt ?? '',
        t.error ?? '',
        t.summary ?? '',
        t.note ?? '',
      ].join('\0'),
    );
    hash.update('\n');
  }

  return {
    fingerprint: hash.digest('hex').slice(0, 24),
    ...(options?.gitHeadSha?.trim() ? { gitHeadSha: options.gitHeadSha.trim() } : {}),
    ...(options?.contentDigest?.trim() ? { contentDigest: options.contentDigest.trim() } : {}),
    taskKeys,
    taskCount: effective.length,
    verifiedAt: options?.verifiedAt ?? new Date().toISOString(),
    ...(maxUpdatedAt ? { maxTaskUpdatedAt: maxUpdatedAt } : {}),
  };
}

/**
 * Single unified verification & completion gate shared across:
 * - `WorkSessionService.advanceWorkflowStep` (for verification steps)
 * - `WorkSessionService.markRemainingWorkflowStepsDone`
 * - `WorkSessionService.completeWorkSession` & `transitionWorkSession(..., 'done')`
 * - `SessionHandoffService.completeSessionFromMain`
 * - `SessionTaskService` direct / DAG / retry-reconcile completion paths
 */
export function evaluateSessionVerificationGate(
  input: EvaluateVerificationGateInput,
): VerificationGateEvaluation {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const sessionCode = input.session.code;
  const receipt = computeVerificationScopeReceipt(input.tasks, {
    ...(input.gitHeadSha ? { gitHeadSha: input.gitHeadSha } : {}),
    ...(input.currentWorkspaceContentDigest
      ? { contentDigest: input.currentWorkspaceContentDigest }
      : {}),
    verifiedAt: nowIso,
  });

  // 1) Only enforce on explicit verification steps (not non-verify steps like reproduce/fix/plan)
  if (input.targetKind === 'verify_step') {
    if (!input.targetStep || !isVerificationWorkflowStep(input.targetStep)) {
      return {
        allowed: true,
        targetKind: input.targetKind,
        sessionCode,
        blockingKeys: [],
        blockers: [],
        receipt,
      };
    }
    const targetStatus = input.targetStatus ?? 'done';
    if (targetStatus !== 'done' && targetStatus !== 'skipped') {
      return {
        allowed: true,
        targetKind: input.targetKind,
        sessionCode,
        blockingKeys: [],
        blockers: [],
        receipt,
      };
    }
  }

  const containers = getContainerTaskIdSet(input.tasks);
  const allNonContainerTasks = input.tasks.filter((t) => !containers.has(t.id));
  const pendingProposals = allNonContainerTasks.filter((t) => isPendingWorkerProposal(t));
  const executableTasks = allNonContainerTasks.filter((t) => t.taskKind !== 'proposal');
  const activeWorkerRuns = (input.activeWorkerRuns ?? []).filter((r) => r.status === 'running');

  // 2) Simple read-only Q&A / direct answers with zero tasks & zero active worker runs pass unimpeded
  if (executableTasks.length === 0 && pendingProposals.length === 0 && activeWorkerRuns.length === 0) {
    if (
      input.expectedSnapshotFingerprint &&
      input.expectedSnapshotFingerprint !== receipt.fingerprint
    ) {
      const blocker: VerificationBlocker = {
        kind: 'concurrent_state_changed',
        key: input.session.code,
        reason: 'Session task state changed between verification check and final write.',
        nextAction: 'Re-read session tasks and re-verify before completing.',
      };
      return {
        allowed: false,
        targetKind: input.targetKind,
        sessionCode,
        blockingKeys: [blocker.key],
        blockers: [blocker],
        reason: blocker.reason,
        nextAction: blocker.nextAction,
        receipt,
      };
    }
    return {
      allowed: true,
      targetKind: input.targetKind,
      sessionCode,
      blockingKeys: [],
      blockers: [],
      receipt,
      isReadOnlyZeroTaskPass: true,
    };
  }

  // Determine task scope: prioritize stepId + dependencies, NEVER ignore tasks with missing stepId
  const steps = input.session.workflowSteps ?? [];
  const stepIndexById = new Map<string, number>();
  steps.forEach((s, idx) => stepIndexById.set(s.id.toLowerCase(), idx));
  const targetStepIdx =
    input.targetKind === 'verify_step' && input.targetStep
      ? (stepIndexById.get(input.targetStep.id.toLowerCase()) ?? -1)
      : -1;

  const scopedTasks =
    input.targetKind === 'verify_step' && targetStepIdx >= 0
      ? executableTasks.filter((t) => {
          if (!t.stepId?.trim()) return true; // Tasks without stepId MUST NEVER be ignored
          const idx = stepIndexById.get(t.stepId.trim().toLowerCase());
          if (idx === undefined) return true;
          return idx <= targetStepIdx;
        })
      : executableTasks;

  const blockers: VerificationBlocker[] = [];
  const staleTaskKeys: string[] = [];

  // 3) Concurrent TOCTOU state-change guard
  if (
    input.expectedSnapshotFingerprint &&
    input.expectedSnapshotFingerprint !== receipt.fingerprint
  ) {
    blockers.push({
      kind: 'concurrent_state_changed',
      key: input.session.code,
      reason: `Task or code version changed between pre-check (${input.expectedSnapshotFingerprint}) and write (${receipt.fingerprint}).`,
      nextAction: 'Re-run verification on the updated scope before completing.',
    });
  }

  // 4) Pending worker proposals (must be adopted or rejected with justification)
  for (const prop of pendingProposals) {
    const key = prop.key ?? prop.id;
    blockers.push({
      kind: 'pending_proposal',
      key,
      title: prop.title,
      status: prop.status,
      reason: `Pending proposal '${key}' (${prop.title}) has not been adopted or rejected.`,
      nextAction: `Review proposal '${key}' via task_adopt_proposal (adopt or reject with concrete reason/evidence).`,
    });
  }

  // 5) Effective task status checks (unfinished, waiting_approval, failed, blocked)
  for (const task of scopedTasks) {
    if (isTaskExplicitlySupersededOrWaived(task, executableTasks)) {
      continue;
    }
    const key = task.key ?? task.id;
    if (task.status === 'waiting_approval') {
      blockers.push({
        kind: 'waiting_approval_task',
        key,
        title: task.title,
        status: task.status,
        reason: `Task '${key}' (${task.title}) is still waiting_approval.`,
        nextAction: `Resolve pending approval for '${key}' and wait for its terminal verification result.`,
      });
    } else if (task.status === 'failed') {
      blockers.push({
        kind: 'failed_task',
        key,
        title: task.title,
        status: task.status,
        reason: `Task '${key}' (${task.title}) failed${task.error ? `: ${task.error.slice(0, 160)}` : ''}.`,
        nextAction: `Diagnose and resolve failed task '${key}' (task_retry, remediation task, or justified skip).`,
      });
    } else if (task.status === 'blocked') {
      blockers.push({
        kind: 'blocked_task',
        key,
        title: task.title,
        status: task.status,
        reason: `Task '${key}' (${task.title}) is blocked${task.error ? `: ${task.error.slice(0, 160)}` : ''}.`,
        nextAction: `Inspect '${key}' via task_get_output, verify artifacts/remote state, and resolve the block.`,
      });
    } else if (task.status === 'pending' || task.status === 'in_progress') {
      blockers.push({
        kind: 'unfinished_task',
        key,
        title: task.title,
        status: task.status,
        reason: `Task '${key}' (${task.title}) is still ${task.status}.`,
        nextAction: `Finish executing '${key}' (or explicitly skip if unnecessary) before verification/completion.`,
      });
    }
  }

  // 6) Actual active worker runs in SQLite
  if (activeWorkerRuns.length > 0) {
    const taskByWorkerSessionId = new Map<string, SessionTask>();
    for (const t of executableTasks) {
      if (t.workerSessionId) taskByWorkerSessionId.set(t.workerSessionId, t);
    }
    for (const run of activeWorkerRuns) {
      const linkedTask = taskByWorkerSessionId.get(run.sessionId);
      const key = linkedTask?.key ?? linkedTask?.id ?? run.id;
      if (blockers.some((b) => b.key === key && (b.kind === 'unfinished_task' || b.kind === 'waiting_approval_task'))) {
        continue;
      }
      blockers.push({
        kind: 'active_worker_run',
        key,
        ...(linkedTask ? { title: linkedTask.title } : {}),
        status: 'running',
        reason: `Worker run '${run.id}' for '${key}' is still running.`,
        nextAction: `Wait for active worker run '${run.id}' to settle before verifying/completing.`,
      });
    }
  }

  // 7) Unresolved reviewer FAIL / blocking findings (D2 persisted finding-level + legacy lineage fallback)
  const persistedFindings = input.reviewFindings ?? [];
  const acceptanceResults = input.taskAcceptanceResults ?? [];
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const isWorktreeCleaned = input.session.worktree?.status === 'cleaned';
  const persistedBlockingBySourceTask = new Map<string, ReviewFindingRecord[]>();
  const staleVerifiedFindingIds = new Set<string>();
  const sourceTasksWithPersistedBlocking = new Set<string>();
  for (const f of persistedFindings) {
    if (f.severity !== 'P0' && f.severity !== 'P1') continue;
    sourceTasksWithPersistedBlocking.add(f.sourceTaskId);
    if (f.status !== 'verified' && f.status !== 'waived') {
      const list = persistedBlockingBySourceTask.get(f.sourceTaskId) ?? [];
      list.push(f);
      persistedBlockingBySourceTask.set(f.sourceTaskId, list);
      continue;
    }
    // P2-5 (D2/A3): Re-check verified finding's re-review workspace evidence against current state.
    // - When worktree is still active (or session runs without a worktree): compare content-only digest
    //   when available (invariant across pure `git add`/`git commit` of the identical tree, still catching
    //   any 1-byte file mutation), falling back to full `workspaceSnapshot` for legacy DB rows.
    // - When the session's dedicated worktree has already been cleanly merged & removed (`status === 'cleaned'`):
    //   do NOT compare against the shared main repo's live snapshot (which advances with concurrent sessions or
    //   rebase/merge). Instead, fail closed if any post-review code-mutating task updated after the review passed.
    if (f.status === 'verified' && f.reviewTaskId) {
      const matchingReviews = acceptanceResults.filter(
        (r) =>
          r.taskId === f.reviewTaskId &&
          (r.resultKind === 'review_verdict' || r.resultKind === 'worker_outcome'),
      );
      const reviewRow =
        (f.evidenceRef
          ? matchingReviews.find((r) => r.runRef === f.evidenceRef && r.workspaceSnapshot)
          : undefined) ?? matchingReviews.find((r) => Boolean(r.workspaceSnapshot));
      const reviewContentDigest = readContentDigestFromResult(reviewRow);
      let isStale = false;
      if (isWorktreeCleaned) {
        const reviewTimeMs = Date.parse(reviewRow?.createdAt ?? f.updatedAt);
        if (Number.isFinite(reviewTimeMs)) {
          const postReviewMutatingTask = executableTasks.some((t) => {
            if (t.id === f.reviewTaskId || t.id === f.sourceTaskId) return false;
            if (!isPostReviewCodeMutationTask(t)) return false;
            const taskTimeMs = Date.parse(t.finishedAt ?? t.updatedAt);
            return Number.isFinite(taskTimeMs) && taskTimeMs > reviewTimeMs;
          });
          if (postReviewMutatingTask) {
            isStale = true;
          }
        }
      } else if (reviewContentDigest && input.currentWorkspaceContentDigest) {
        isStale = reviewContentDigest !== input.currentWorkspaceContentDigest;
      } else if (
        input.currentWorkspaceSnapshot &&
        reviewRow?.workspaceSnapshot &&
        reviewRow.workspaceSnapshot !== input.currentWorkspaceSnapshot
      ) {
        isStale = true;
      }
      if (isStale) {
        staleVerifiedFindingIds.add(f.findingId);
        const list = persistedBlockingBySourceTask.get(f.sourceTaskId) ?? [];
        list.push(f);
        persistedBlockingBySourceTask.set(f.sourceTaskId, list);
      }
    }
  }
  const scopedTaskIds = new Set(scopedTasks.map((t) => t.id));
  for (const [sourceTaskId, openFindings] of persistedBlockingBySourceTask.entries()) {
    const srcTask = taskById.get(sourceTaskId);
    // If sourceTask exists in session_tasks but is outside current verify_step scope, skip only for verify_step
    if (srcTask && input.targetKind === 'verify_step' && !scopedTaskIds.has(srcTask.id)) {
      continue;
    }
    const key = srcTask?.key ?? srcTask?.id ?? openFindings[0]!.findingId;
    const idsStr = openFindings
      .map((f) => `${f.findingId}(${staleVerifiedFindingIds.has(f.findingId) ? 'stale_verified' : f.status})`)
      .join(', ');
    const sampleSummary = openFindings[0]?.summary ? `: ${openFindings[0].summary.slice(0, 140)}` : '';
    blockers.push({
      kind: 'unresolved_review_findings',
      key,
      ...(srcTask ? { title: srcTask.title } : {}),
      status: srcTask?.status ?? 'open',
      reason: `Unresolved P0/P1 review finding(s) [${idsStr}] from '${key}'${sampleSummary} (requires remediation and same-version passing re-review covering each finding).`,
      nextAction: `Remediate unresolved finding(s) [${openFindings.map((f) => f.findingId).join(', ')}] and run a same-version passing re-review covering them.`,
    });
  }

  const unresolvedReviewerFailures = findUnresolvedReviewerFailures({
    allTasks: input.tasks,
    scopedTasks,
    ...(input.taskOutcomes ? { taskOutcomes: input.taskOutcomes } : {}),
  });
  for (const rev of unresolvedReviewerFailures) {
    // If this review task has persisted P0/P1 findings, finding-level status above is authoritative
    // (already blocked if any remain open/fixed_pending_review, or cleared if all verified/waived).
    if (sourceTasksWithPersistedBlocking.has(rev.task.id)) continue;
    const key = rev.task.key ?? rev.task.id;
    const sampleFinding = rev.blockingFindings[0]
      ? `: ${rev.blockingFindings[0].slice(0, 140)}`
      : '';
    blockers.push({
      kind: 'unresolved_review_findings',
      key,
      title: rev.task.title,
      status: 'done',
      reason: `Reviewer task '${key}' reported FAIL (${rev.blockingFindings.length} blocking finding(s))${sampleFinding} without a lineage-linked passing re-review.`,
      nextAction: `Remediate blocking findings from '${key}' and run a follow-up reviewer verification depending on the remediation/original review that returns PASS.`,
    });
  }

  // 8) Required verify-step skip / missing verification evidence check (P1-3)
  const tasksWithPersistedEvidence = new Set(acceptanceResults.map((r) => r.taskId));
  const hasDoneVerifyTask = scopedTasks.some(
    (t) =>
      t.status === 'done' &&
      isVerificationOrReviewTask(t) &&
      (t.attempts > 0 || tasksWithPersistedEvidence.has(t.id)),
  );
  if (input.targetKind === 'verify_step' && input.targetStep) {
    const targetStatus = input.targetStatus ?? 'done';
    if (targetStatus === 'skipped' && input.targetStep.required) {
      blockers.push({
        kind: 'missing_verification_evidence',
        key: input.targetStep.id,
        title: input.targetStep.title,
        status: input.targetStep.status,
        reason: `Cannot skip required verification step '${input.targetStep.id}' while session has ${scopedTasks.length} active/completed task(s).`,
        nextAction: `Run verification and advance '${input.targetStep.id}' to 'done' with concrete evidence.`,
      });
    } else if (targetStatus === 'done') {
      const hasEvidenceText = Boolean(input.evidence?.trim() || input.summary?.trim());
      if (!hasEvidenceText && !hasDoneVerifyTask) {
        blockers.push({
          kind: 'missing_verification_evidence',
          key: input.targetStep.id,
          title: input.targetStep.title,
          status: input.targetStep.status,
          reason: `Verification step '${input.targetStep.id}' requires concrete verification summary/evidence or a completed verification task.`,
          nextAction: `Provide concrete verification evidence when advancing '${input.targetStep.id}' to 'done'.`,
        });
      }
    }
  } else if (
    (input.targetKind === 'mark_remaining_steps' || input.targetKind === 'session_complete') &&
    executableTasks.length > 0
  ) {
    // Non-zero-task session MUST NOT auto-mark an unexecuted required `verify` workflow step done
    // solely via a hand-typed `verificationSummary` string without an actual completed verify/review/standard-check task.
    const incompleteRequiredVerifySteps = steps.filter(
      (s) =>
        s.required &&
        isVerificationWorkflowStep(s) &&
        s.status !== 'done' &&
        s.status !== 'skipped',
    );
    if (incompleteRequiredVerifySteps.length > 0 && !hasDoneVerifyTask) {
      for (const step of incompleteRequiredVerifySteps) {
        blockers.push({
          kind: 'missing_verification_evidence',
          key: step.id,
          title: step.title,
          status: step.status,
          reason: `Required verification step '${step.id}' is still '${step.status}' with no completed verification/review/standard-check task; a non-empty summary alone cannot bypass verification.`,
          nextAction: `Run a verification/review task or standard check, then advance '${step.id}' to 'done' with evidence before completing.`,
        });
      }
    }
  }

  // 8.5) Fail closed when workspace candidate snapshot proof is incomplete (unreadable, over bounds, conflict, concurrent mutation, timeout)
  if (input.gitHeadSha?.startsWith('proof_incomplete:')) {
    const rest = input.gitHeadSha.slice('proof_incomplete:'.length);
    const sepIdx = rest.indexOf(':');
    const reasonCode = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest || 'unknown';
    const detail = sepIdx >= 0 ? rest.slice(sepIdx + 1).trim() : 'Workspace snapshot incomplete.';
    staleTaskKeys.push('proof_incomplete');
    blockers.push({
      kind: 'stale_verification_evidence',
      key: 'proof_incomplete',
      reason: `Workspace snapshot proof incomplete (${reasonCode}): ${detail}`,
      nextAction:
        'Resolve workspace scan issue (conflicts, unreadable files, limits, or concurrent edits) and re-run verification.',
    });
  }

  // 9) Post-verification staleness check on `session_complete`:
  //    If a verify step was previously verified with a scope fingerprint / git HEAD / timestamp,
  //    reject completion if new implementation tasks, retries, or code version changes happened since.
  if (input.targetKind === 'session_complete' && blockers.length === 0) {
    const verifiedSteps = steps.filter(
      (s) =>
        isVerificationWorkflowStep(s) &&
        s.status === 'done' &&
        Boolean(s.verifiedScopeFingerprint || s.verifiedGitHeadSha || s.verifiedAt),
    );
    const latestVerifyStep = verifiedSteps[verifiedSteps.length - 1];
    if (latestVerifyStep) {
      const verifiedAtMs = latestVerifyStep.verifiedAt
        ? Date.parse(latestVerifyStep.verifiedAt)
        : latestVerifyStep.finishedAt
          ? Date.parse(latestVerifyStep.finishedAt)
          : NaN;
      const verifiedKeySet = new Set(latestVerifyStep.verifiedTaskKeys ?? []);

      // Check Git HEAD drift when Git HEAD was captured at verification time.
      // Pure `git add` / `git commit` without modifying any file keeps `contentDigest` identical
      // and must not falsely invalidate verification evidence; any real file change still blocks.
      const contentDigestUnchanged = Boolean(
        latestVerifyStep.verifiedContentDigest &&
          input.currentWorkspaceContentDigest &&
          latestVerifyStep.verifiedContentDigest === input.currentWorkspaceContentDigest,
      );
      let hasBlockingGitDrift = false;
      if (
        !isWorktreeCleaned &&
        latestVerifyStep.verifiedGitHeadSha &&
        input.gitHeadSha &&
        latestVerifyStep.verifiedGitHeadSha !== input.gitHeadSha &&
        !contentDigestUnchanged
      ) {
        hasBlockingGitDrift = true;
        staleTaskKeys.push('git_head_changed');
        blockers.push({
          kind: 'stale_verification_evidence',
          key: 'git_head_changed',
          reason: `Code version changed after verification (verified=${latestVerifyStep.verifiedGitHeadSha.slice(0, 10)}, current=${input.gitHeadSha.slice(0, 10)}).`,
          nextAction: `Re-verify the affected scope on ${input.gitHeadSha.slice(0, 10)} and re-advance '${latestVerifyStep.id}' before completing.`,
        });
      }

      // Check task additions, retries, or updates after verification.
      // Ignore pure post-verify `@helper` Git delivery tasks (commit/rebase/merge/push/secret-scan)
      // when no code-mutating task changed and no blocking Git content drift occurred.
      if (
        latestVerifyStep.verifiedScopeFingerprint &&
        latestVerifyStep.verifiedScopeFingerprint !== receipt.fingerprint
      ) {
        const currentKeySet = new Set(executableTasks.map((t) => t.key ?? t.id));
        const missingVerifiedKeys = [...verifiedKeySet].filter((k) => !currentKeySet.has(k));
        const changedTasks = executableTasks.filter((t) => {
          const key = t.key ?? t.id;
          if (!verifiedKeySet.has(key)) return true;
          const updatedMs = Date.parse(t.updatedAt);
          if (Number.isFinite(verifiedAtMs) && Number.isFinite(updatedMs) && updatedMs > verifiedAtMs) {
            return true;
          }
          return false;
        });
        const nonDeliveryChangedTasks = changedTasks.filter((t) => !isPurePostVerifyDeliveryTask(t));
        const isBenignDeliveryOnlyDrift =
          !hasBlockingGitDrift &&
          missingVerifiedKeys.length === 0 &&
          nonDeliveryChangedTasks.length === 0 &&
          (isWorktreeCleaned ||
            contentDigestUnchanged ||
            !latestVerifyStep.verifiedGitHeadSha ||
            !input.gitHeadSha ||
            latestVerifyStep.verifiedGitHeadSha === input.gitHeadSha);
        if (!isBenignDeliveryOnlyDrift) {
          const keys =
            nonDeliveryChangedTasks.length > 0
              ? nonDeliveryChangedTasks.map((t) => t.key ?? t.id)
              : missingVerifiedKeys.length > 0
                ? missingVerifiedKeys
                : changedTasks.length > 0
                  ? changedTasks.map((t) => t.key ?? t.id)
                  : [latestVerifyStep.id];
          for (const k of keys) {
            if (!staleTaskKeys.includes(k)) staleTaskKeys.push(k);
          }
          blockers.push({
            kind: 'stale_verification_evidence',
            key: keys[0]!,
            reason: `Verification evidence on '${latestVerifyStep.id}' is stale: task scope or attempts changed after verification (${keys.join(', ')}).`,
            nextAction: `Re-verify affected task(s) [${keys.join(', ')}] and re-advance '${latestVerifyStep.id}' to refresh evidence before completing.`,
          });
        }
      }
    }
  }

  if (blockers.length === 0) {
    return {
      allowed: true,
      targetKind: input.targetKind,
      sessionCode,
      blockingKeys: [],
      blockers: [],
      receipt,
    };
  }

  const blockingKeys = Array.from(new Set(blockers.map((b) => b.key)));
  const summaryReasons = blockers.map((b) => b.reason).join(' | ');
  const nextAction = blockers[0]!.nextAction;

  return {
    allowed: false,
    targetKind: input.targetKind,
    sessionCode,
    blockingKeys,
    blockers,
    reason: `Verification gate blocked (${input.targetKind}): ${summaryReasons}`,
    nextAction,
    receipt,
    ...(staleTaskKeys.length > 0 ? { staleTaskKeys } : {}),
  };
}

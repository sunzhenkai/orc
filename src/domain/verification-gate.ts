import crypto from 'node:crypto';
import { buildSessionTaskTree, isPendingWorkerProposal } from './session-task-tree.js';
import { isReviewerRoleOrStep, type ReviewVerdict } from './task-outcome-evaluator.js';
import type {
  ReviewFindingRecord,
  RunRecord,
  SessionTask,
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
  return isReviewerRoleOrStep(task);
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

function isDeliveryTask(task: SessionTask): boolean {
  if (task.taskKind === 'remediation' || task.taskKind === 'proposal') return false;
  const specKind = task.acceptanceSpec?.kind;
  if (specKind === 'implementation' || specKind === 'remediation') return false;
  return task.taskKind === 'delivery';
}

function isHelperDeliveryCandidate(task: SessionTask): boolean {
  if (task.status !== 'done') return false;
  if (isDeliveryTask(task)) return true;
  if (task.taskKind === 'remediation' || task.taskKind === 'proposal') return false;
  const specKind = task.acceptanceSpec?.kind;
  if (specKind === 'implementation' || specKind === 'remediation') return false;
  return task.roleId === 'helper';
}

export function isPostReviewCodeMutationTask(task: SessionTask): boolean {
  if (task.taskKind === 'proposal') return false;
  if (isReviewerTask(task) || isDeliveryTask(task)) return false;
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

/**
 * Computes a deterministic verification scope receipt binding only stable fields:
 * `contentDigest` plus each non-delivery effective task's (`key`, `status`, `attempts`,
 * `taskKind`, `stepId`). Volatile metadata (`updatedAt`, `summary`, `note`, `error`,
 * `gitHeadSha`) is intentionally excluded so pure commits or summary edits never invalidate
 * verification evidence.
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
    .filter(
      (t) =>
        !containers.has(t.id) &&
        t.taskKind !== 'proposal' &&
        !isDeliveryTask(t),
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  const hash = crypto.createHash('sha256');
  hash.update(`content:${options?.contentDigest?.trim() || 'no-digest'}\n`);

  const taskKeys: string[] = [];

  for (const t of effective) {
    const key = t.key ?? t.id;
    taskKeys.push(key);
    hash.update(
      [
        key,
        t.status,
        String(t.attempts),
        t.taskKind ?? 'task',
        t.stepId ?? '',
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
    if (input.targetKind === 'verify_step' && isDeliveryTask(task)) {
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
        const reviewTask = taskById.get(f.reviewTaskId);
        const reviewTimeMs = Date.parse(
          reviewTask?.startedAt ?? reviewRow?.createdAt ?? f.updatedAt,
        );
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

  // 7.1) Persisted blocking review_verdict / worker_outcome rows with no finding-level rows:
  //      enforce deterministically using transitive dependency lineage only (no prose scraping).
  const taskByUpperKey = new Map<string, SessionTask>();
  for (const t of executableTasks) {
    if (t.key?.trim()) taskByUpperKey.set(t.key.trim().toUpperCase(), t);
  }
  const latestReviewRowByTask = new Map<string, TaskAcceptanceResultRecord>();
  for (const r of acceptanceResults) {
    if (r.resultKind !== 'review_verdict' && r.resultKind !== 'worker_outcome') continue;
    const prev = latestReviewRowByTask.get(r.taskId);
    if (
      !prev ||
      r.attempt > prev.attempt ||
      (r.attempt === prev.attempt &&
        r.resultKind === 'review_verdict' &&
        prev.resultKind !== 'review_verdict')
    ) {
      latestReviewRowByTask.set(r.taskId, r);
    }
  }
  const extractBlockingFindingsFromRow = (row: TaskAcceptanceResultRecord | undefined): string[] => {
    const details = row?.details as Record<string, unknown> | undefined;
    return Array.isArray(details?.['blockingFindings'])
      ? (details['blockingFindings'] as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : [];
  };
  const persistedReviewerEntries = scopedTasks
    .filter((t) => !isPendingWorkerProposal(t) && !containers.has(t.id) && t.status === 'done' && isReviewerTask(t))
    .map((task) => {
      const hint = input.taskOutcomes?.get(task.id);
      const row = latestReviewRowByTask.get(task.id);
      const rowBlocking = extractBlockingFindingsFromRow(row);
      const hintBlocking = hint?.blockingFindings ?? [];
      const verdict = row?.verdict ?? hint?.reviewVerdict;
      const blockingFindings = rowBlocking.length > 0 ? rowBlocking : hintBlocking;
      const rawMs = Date.parse(task.finishedAt ?? task.updatedAt ?? task.createdAt);
      return {
        task,
        verdict,
        blockingFindings,
        tsMs: Number.isFinite(rawMs) ? rawMs : 0,
        hasPersistedRow: Boolean(row) || Boolean(hint?.reviewVerdict || hintBlocking.length > 0),
      };
    });
  const persistedPassingReviews = persistedReviewerEntries.filter(
    (r) => r.hasPersistedRow && r.verdict === 'PASS' && r.blockingFindings.length === 0,
  );
  for (const rev of persistedReviewerEntries) {
    if (sourceTasksWithPersistedBlocking.has(rev.task.id)) continue;
    if (!rev.hasPersistedRow) continue;
    if (rev.verdict !== 'FAIL' && rev.blockingFindings.length === 0) continue;
    const clearedByLaterPass = persistedPassingReviews.some(
      (pass) =>
        pass.task.id !== rev.task.id &&
        pass.tsMs >= rev.tsMs &&
        taskTransitivelyDependsOn(pass.task, rev.task, taskByUpperKey, taskById),
    );
    if (clearedByLaterPass) continue;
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
      const verifiedKeySet = new Set(latestVerifyStep.verifiedTaskKeys ?? []);

      // Check workspace content drift (pure `git add` / `git commit` keeps `contentDigest`
      // identical and never triggers drift). Fall back to `gitHeadSha` only when legacy verify
      // records lack `contentDigest`.
      const hasContentDigestPair = Boolean(
        latestVerifyStep.verifiedContentDigest && input.currentWorkspaceContentDigest,
      );
      const contentDigestUnchanged =
        hasContentDigestPair &&
        latestVerifyStep.verifiedContentDigest === input.currentWorkspaceContentDigest;
      const contentDigestChanged =
        hasContentDigestPair &&
        latestVerifyStep.verifiedContentDigest !== input.currentWorkspaceContentDigest;
      const legacyGitHeadChanged =
        !hasContentDigestPair &&
        Boolean(latestVerifyStep.verifiedGitHeadSha && input.gitHeadSha) &&
        latestVerifyStep.verifiedGitHeadSha !== input.gitHeadSha;

      if (!isWorktreeCleaned && (contentDigestChanged || legacyGitHeadChanged)) {
        const verifiedLabel =
          latestVerifyStep.verifiedGitHeadSha?.slice(0, 10) ??
          latestVerifyStep.verifiedContentDigest?.slice(0, 10) ??
          'unknown';
        const currentLabel =
          input.gitHeadSha?.slice(0, 10) ??
          input.currentWorkspaceContentDigest?.slice(0, 10) ??
          'unknown';
        staleTaskKeys.push('git_head_changed');
        blockers.push({
          kind: 'stale_verification_evidence',
          key: 'git_head_changed',
          reason: `Code version changed after verification (verified=${verifiedLabel}, current=${currentLabel}).`,
          nextAction: `Re-verify the affected scope on ${currentLabel} and re-advance '${latestVerifyStep.id}' before completing.`,
        });
      }

      // Check deterministic task-scope drift (additions, removals, status/attempt/step changes).
      // Hold `contentDigest` fixed when already checked/exempted (cleaned worktree or reported above)
      // so content drift is not double-reported as task-scope drift.
      if (latestVerifyStep.verifiedScopeFingerprint) {
        const expectedReceiptFingerprint =
          isWorktreeCleaned || contentDigestChanged
            ? computeVerificationScopeReceipt(input.tasks, {
                ...(latestVerifyStep.verifiedContentDigest
                  ? { contentDigest: latestVerifyStep.verifiedContentDigest }
                  : {}),
              }).fingerprint
            : receipt.fingerprint;
        if (latestVerifyStep.verifiedScopeFingerprint !== expectedReceiptFingerprint) {
          const currentEffectiveTasks = executableTasks.filter((t) => !isDeliveryTask(t));
          const currentKeySet = new Set(currentEffectiveTasks.map((t) => t.key ?? t.id));
          const missingVerifiedKeys = [...verifiedKeySet].filter((k) => {
            if (currentKeySet.has(k)) return false;
            const task = executableTasks.find((t) => (t.key ?? t.id) === k);
            return !(task && isDeliveryTask(task));
          });
          const addedTasks = currentEffectiveTasks.filter(
            (t) => !verifiedKeySet.has(t.key ?? t.id),
          );
          const nonDeliveryAddedTasks = addedTasks.filter((t) => !isHelperDeliveryCandidate(t));
          const isUnchangedContentHelperOnlyDrift =
            contentDigestUnchanged &&
            missingVerifiedKeys.length === 0 &&
            addedTasks.length > 0 &&
            nonDeliveryAddedTasks.length === 0;
          if (!isUnchangedContentHelperOnlyDrift) {
            const addedKeys = (
              contentDigestUnchanged ? nonDeliveryAddedTasks : addedTasks
            ).map((t) => t.key ?? t.id);
            const keys =
              addedKeys.length > 0
                ? addedKeys
                : missingVerifiedKeys.length > 0
                  ? missingVerifiedKeys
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

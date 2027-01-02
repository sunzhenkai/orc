import { isReadOnlyRole } from './roles.js';
import { isReviewerRoleOrStep } from './task-outcome-evaluator.js';
import type { ReviewFindingRecord, SessionTask } from './types.js';

const DESIGN_REVIEW_KEY_RE = /(?:^|[-_])DESIGN[-_]?REVIEW(?:[-_]|$)/iu;
const DESIGN_REVIEW_TITLE_RE = /(?:design\s+review|设计评审|架构评审)/iu;
const DELIVERY_STEP_RE = /^(?:deliver|ship|release)$/iu;
const STANDARD_CHECK_DIRECTIVE_RE = /^standard_check\s*:/iu;
const STANDARD_CHECK_FENCE_RE = /```standard-check\s*\n[\s\S]*?\n```/u;
const STANDARD_CHECK_SHELL_METACHAR_RE = /[;&|<>`$\r\n]/u;
const STANDARD_CHECK_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;
const REMEDIATION_HINT_RE =
  /\b(?:fix(?:es|ed|ing)?|rem|remediat(?:e|ed|es|ing|ion))\b|整改|修复/iu;

export function isVerificationOrReviewTask(
  task: Pick<SessionTask, 'taskKind' | 'roleId' | 'stepId' | 'acceptanceSpec'>,
): boolean {
  return (
    task.taskKind === 'verification' ||
    isReviewerRoleOrStep(task) ||
    task.stepId?.trim().toLowerCase() === 'verify' ||
    task.acceptanceSpec?.kind === 'review' ||
    task.acceptanceSpec?.kind === 'verification'
  );
}

function isStandardCheckTask(task: Pick<SessionTask, 'objective' | 'title'>): boolean {
  const rawObj = task.objective.trim();
  const rawTitle = task.title.trim();
  if (
    STANDARD_CHECK_DIRECTIVE_RE.test(rawObj) ||
    STANDARD_CHECK_DIRECTIVE_RE.test(rawTitle) ||
    STANDARD_CHECK_FENCE_RE.test(rawObj)
  ) {
    return true;
  }
  if (
    rawObj &&
    !rawObj.includes('\n') &&
    !STANDARD_CHECK_SHELL_METACHAR_RE.test(rawObj) &&
    !STANDARD_CHECK_CONTROL_CHAR_RE.test(rawObj)
  ) {
    const tokens = rawObj.split(/\s+/u).filter(Boolean);
    const head = tokens[0]?.toLowerCase() ?? '';
    if (head === 'tsc' && tokens.includes('--noEmit')) return true;
    if (head === 'vitest' && tokens[1] === 'run') return true;
    if (
      head === 'git' &&
      (tokens[1] === 'status' || tokens[1] === 'diff' || tokens[1] === 'rev-parse')
    ) {
      return true;
    }
    if (head === 'node' && tokens[1] === '--check' && tokens.length === 3) return true;
  }
  return false;
}

function isRemediationTask(
  candidate: SessionTask,
  remediationTaskIds: ReadonlySet<string>,
  matchingFindings: readonly ReviewFindingRecord[],
  options?: { readonly includeTitleHint?: boolean },
): boolean {
  if (
    candidate.taskKind === 'remediation' ||
    candidate.acceptanceSpec?.kind === 'remediation' ||
    remediationTaskIds.has(candidate.id)
  ) {
    return true;
  }
  const remRefs = candidate.acceptanceSpec?.remediationForFindingIds ?? [];
  if (
    remRefs.length > 0 &&
    remRefs.some((ref) => matchingFindings.some((f) => findingMatchesRef(f, ref)))
  ) {
    return true;
  }
  if (options?.includeTitleHint) {
    return REMEDIATION_HINT_RE.test(`${candidate.key ?? ''} ${candidate.title}`);
  }
  return false;
}

function isPostRemediationVerificationTask(
  task: SessionTask,
  transitiveDepKeys: ReadonlySet<string>,
  byUpperKey: ReadonlyMap<string, SessionTask>,
  allTasks: readonly SessionTask[],
  matchingFindings: readonly ReviewFindingRecord[],
): boolean {
  if (task.taskKind !== 'verification' && !isStandardCheckTask(task)) {
    return false;
  }

  const remediationTaskIds = new Set(
    matchingFindings
      .map((f) => f.remediationTaskId)
      .filter((id): id is string => Boolean(id)),
  );

  let hasRemediationLineage = false;
  for (const depKey of transitiveDepKeys) {
    const dep = byUpperKey.get(depKey);
    if (!dep) continue;
    if (isRemediationTask(dep, remediationTaskIds, matchingFindings, { includeTitleHint: true })) {
      hasRemediationLineage = true;
      break;
    }
  }
  if (!hasRemediationLineage) {
    return false;
  }

  // Block post-remediation verification while any remediation task for the finding/session is still active
  const hasActiveRemediation = allTasks.some(
    (t) =>
      t.id !== task.id &&
      t.taskKind !== 'proposal' &&
      (t.status === 'pending' ||
        t.status === 'in_progress' ||
        t.status === 'waiting_approval') &&
      isRemediationTask(t, remediationTaskIds, matchingFindings),
  );
  return !hasActiveRemediation;
}

export function isDeliveryTask(
  task: Pick<SessionTask, 'taskKind' | 'stepId' | 'acceptanceSpec'>,
): boolean {
  if (task.taskKind === 'remediation' || task.taskKind === 'proposal') return false;
  const specKind = task.acceptanceSpec?.kind;
  if (specKind === 'implementation' || specKind === 'remediation') return false;
  if (task.taskKind === 'delivery') return true;
  return Boolean(task.stepId && DELIVERY_STEP_RE.test(task.stepId.trim()));
}

export function isDesignReviewTask(
  task: Pick<SessionTask, 'key' | 'title' | 'roleId' | 'acceptanceSpec'> & {
    readonly taskKind?: SessionTask['taskKind'];
  },
): boolean {
  if (task.taskKind === 'design_review' || task.acceptanceSpec?.kind === 'design_review') {
    return true;
  }
  if (task.roleId !== 'reviewer') return false;
  return Boolean(
    (task.key && DESIGN_REVIEW_KEY_RE.test(task.key.trim())) ||
      DESIGN_REVIEW_TITLE_RE.test(task.title),
  );
}

export function isProtectedImplementationTask(
  task: Pick<SessionTask, 'roleId' | 'taskKind' | 'acceptanceSpec'>,
): boolean {
  const kind = task.acceptanceSpec?.kind;
  if (kind === 'design_review' || kind === 'review') return false;
  if (kind === 'implementation' || kind === 'remediation') return true;
  if (task.roleId && isReadOnlyRole(task.roleId)) return false;
  if (task.roleId === 'fixer' || task.roleId === 'designer') return true;
  return Boolean(task.acceptanceSpec?.enforced || task.acceptanceSpec?.designReviewKey);
}

export function findingMatchesRef(finding: ReviewFindingRecord, rawRef: string): boolean {
  const ref = rawRef.trim().toLowerCase();
  if (!ref) return false;
  return (
    finding.findingId.toLowerCase() === ref ||
    finding.localId.toLowerCase() === ref ||
    finding.findingId.toLowerCase().endsWith(`:${ref}`)
  );
}

function collectTransitiveDependencies(
  startTask: SessionTask,
  byUpperKey: ReadonlyMap<string, SessionTask>,
): Set<string> {
  const visited = new Set<string>();
  const stack = [...startTask.dependsOn.map((d) => d.trim().toUpperCase())];
  while (stack.length > 0) {
    const k = stack.pop()!;
    if (!k || visited.has(k)) continue;
    visited.add(k);
    const dep = byUpperKey.get(k);
    if (dep) {
      for (const up of dep.dependsOn) {
        stack.push(up.trim().toUpperCase());
      }
    }
  }
  return visited;
}

export function isRemediationOrReviewTaskForFindings(
  task: SessionTask,
  targetFindings: readonly ReviewFindingRecord[],
  allTasks: readonly SessionTask[],
): boolean {
  if (targetFindings.length === 0) return false;
  const remRefs = task.acceptanceSpec?.remediationForFindingIds ?? [];
  const verRefs = task.acceptanceSpec?.verifiesFindingIds ?? [];
  if (
    remRefs.some((ref) => targetFindings.some((f) => findingMatchesRef(f, ref))) ||
    verRefs.some((ref) => targetFindings.some((f) => findingMatchesRef(f, ref)))
  ) {
    return true;
  }

  // Also allow lineage-linked remediation / re-review tasks explicitly depending on the failing review task
  const byUpperKey = new Map<string, SessionTask>();
  const byId = new Map<string, SessionTask>();
  for (const t of allTasks) {
    byId.set(t.id, t);
    if (t.key) byUpperKey.set(t.key.trim().toUpperCase(), t);
  }
  const sourceReviewKeys = new Set<string>();
  for (const f of targetFindings) {
    const src = byId.get(f.sourceTaskId);
    if (src?.key) sourceReviewKeys.add(src.key.trim().toUpperCase());
  }
  const isRemOrRevKind =
    task.taskKind === 'remediation' ||
    task.acceptanceSpec?.kind === 'remediation' ||
    task.acceptanceSpec?.kind === 'review' ||
    task.roleId === 'reviewer' ||
    (task.taskKind !== 'verification' &&
      !isStandardCheckTask(task) &&
      /\b(?:fix(?:es|ed|ing)?|rem|remediat(?:e|ed|es|ing|ion)|re-?review(?:ed|ing|s)?)\b|整改|修复|复审/iu.test(
        `${task.key ?? ''} ${task.title}`,
      ));
  if (!isRemOrRevKind) return false;

  const transitive = collectTransitiveDependencies(task, byUpperKey);
  for (const srcKey of sourceReviewKeys) {
    if (transitive.has(srcKey)) return true;
  }
  return false;
}

export interface TaskDispatchGovernanceDecision {
  readonly runnable: boolean;
  readonly blockCode?:
    | 'design_review_pending'
    | 'design_review_blocking_findings'
    | 'unresolved_review_findings'
    | 'verification_pending'
    | 'finding_remediation_stalled';
  readonly reason?: string;
  readonly blockingFindingIds?: readonly string[];
  readonly blockingTaskKeys?: readonly string[];
}

/**
 * Evaluates whether a DAG-ready task may actually be dispatched / claimed under D1, D2 & D3 rules:
 * - D1: Protected implementation tasks cannot launch before an active/pending design review completes
 *   and its P0/P1 blocking findings are resolved (read-only baseline tasks remain runnable in parallel).
 * - D2: When unresolved P0/P1 review findings exist, remediation & re-review tasks targeting those
 *   findings ARE allowed to run, while ordinary downstream successors and delivery tasks are blocked.
 * - D3: Delivery tasks cannot start while any non-proposal verification or reviewer task (excluding
 *   design reviews handled by D1) in the same session is still `pending`, `in_progress`, or
 *   `waiting_approval` — even if `dependsOn` was omitted.
 */
export function evaluateTaskDispatchGovernance(params: {
  readonly task: SessionTask;
  readonly allTasks: readonly SessionTask[];
  readonly findings: readonly ReviewFindingRecord[];
}): TaskDispatchGovernanceDecision {
  const { task, allTasks, findings } = params;
  const byUpperKey = new Map<string, SessionTask>();
  const byId = new Map<string, SessionTask>();
  for (const t of allTasks) {
    byId.set(t.id, t);
    if (t.key) byUpperKey.set(t.key.trim().toUpperCase(), t);
  }

  const taskUpperKey = task.key?.trim().toUpperCase();
  const isReadOnly = Boolean(task.roleId && isReadOnlyRole(task.roleId));

  // 1) D1 Design Review Gate
  const explicitDesignKey = task.acceptanceSpec?.designReviewKey?.trim().toUpperCase();
  const designReviews: SessionTask[] = explicitDesignKey
    ? ([byUpperKey.get(explicitDesignKey)].filter((t): t is SessionTask => Boolean(t)))
    : allTasks.filter((t) => t.taskKind !== 'proposal' && isDesignReviewTask(t));

  if (explicitDesignKey && designReviews.length === 0) {
    return {
      runnable: false,
      blockCode: 'design_review_pending',
      reason: `Task '${task.key ?? task.id}' declares designReviewKey '${explicitDesignKey}', which does not exist in this session.`,
      blockingTaskKeys: [explicitDesignKey],
    };
  }

  if (designReviews.length > 0 && (Boolean(explicitDesignKey) || isProtectedImplementationTask(task))) {
    for (const dr of designReviews) {
      if (dr.id === task.id) continue;
      // If `task` is itself a transitive prerequisite OF the design review (e.g. baseline prep), never self-block!
      if (taskUpperKey) {
        const drDeps = collectTransitiveDependencies(dr, byUpperKey);
        if (drDeps.has(taskUpperKey)) continue;
      }

      const drOpenBlocking = findings.filter(
        (f) =>
          f.sourceTaskId === dr.id &&
          (f.severity === 'P0' || f.severity === 'P1') &&
          f.status !== 'verified' &&
          f.status !== 'waived',
      );
      if (isRemediationOrReviewTaskForFindings(task, drOpenBlocking, allTasks)) {
        continue;
      }

      if (dr.status !== 'done') {
        return {
          runnable: false,
          blockCode: 'design_review_pending',
          reason: `Protected implementation task '${task.key ?? task.id}' cannot start before design review '${dr.key ?? dr.id}' completes (status=${dr.status}).`,
          blockingTaskKeys: [dr.key ?? dr.id],
        };
      }

      if (drOpenBlocking.length > 0) {
        return {
          runnable: false,
          blockCode: 'design_review_blocking_findings',
          reason: `Protected implementation task '${task.key ?? task.id}' is blocked by ${drOpenBlocking.length} unresolved P0/P1 finding(s) from design review '${dr.key ?? dr.id}'.`,
          blockingTaskKeys: [dr.key ?? dr.id],
          blockingFindingIds: drOpenBlocking.map((f) => f.findingId),
        };
      }
    }
  }

  const deliveryTask = isDeliveryTask(task);

  // 2) D2 Unresolved Review Findings Gate
  const unresolvedBlockingFindings = findings.filter(
    (f) =>
      (f.severity === 'P0' || f.severity === 'P1') &&
      f.status !== 'verified' &&
      f.status !== 'waived',
  );
  if (unresolvedBlockingFindings.length > 0 && (!isReadOnly || deliveryTask)) {
    // Allow remediation / evidence / re-review tasks explicitly targeting the unresolved findings
    if (
      !deliveryTask &&
      isRemediationOrReviewTaskForFindings(task, unresolvedBlockingFindings, allTasks)
    ) {
      return { runnable: true };
    }
    // Block ordinary downstream successors of a failing review (or tasks whose key is targeted by an open finding, or verify/delivery steps, or any delivery task)
    const transitive = collectTransitiveDependencies(task, byUpperKey);
    const matchingFindings = unresolvedBlockingFindings.filter((f) => {
      if (deliveryTask) return true;
      const src = byId.get(f.sourceTaskId);
      const srcKey = src?.key?.trim().toUpperCase();
      if (srcKey && transitive.has(srcKey)) return true;
      if (taskUpperKey && f.targetKeys.some((tk) => tk.toUpperCase() === taskUpperKey)) return true;
      // Also check if task depends on any task targeted by the finding or shares a verify/deliver step
      if (task.stepId && /^(?:verify|deliver|ship|release)$/iu.test(task.stepId.trim())) return true;
      return false;
    });
    if (matchingFindings.length > 0) {
      const allFixedPendingReview = matchingFindings.every(
        (f) => f.status === 'fixed_pending_review',
      );
      if (
        !deliveryTask &&
        allFixedPendingReview &&
        isPostRemediationVerificationTask(task, transitive, byUpperKey, allTasks, matchingFindings)
      ) {
        return { runnable: true };
      }
      return {
        runnable: false,
        blockCode: 'unresolved_review_findings',
        reason: `Ordinary successor task '${task.key ?? task.id}' is blocked by ${matchingFindings.length} unresolved P0/P1 review finding(s) [${matchingFindings.map((f) => f.findingId).join(', ')}]; only remediation/re-review tasks targeting these findings may run.`,
        blockingFindingIds: matchingFindings.map((f) => f.findingId),
      };
    }
  }

  // 3) D3 Pre-Delivery Verification Pending Gate
  if (deliveryTask) {
    const pendingVerificationTasks = allTasks.filter(
      (t) =>
        t.id !== task.id &&
        t.taskKind !== 'proposal' &&
        !isDesignReviewTask(t) &&
        isVerificationOrReviewTask(t) &&
        (t.status === 'pending' ||
          t.status === 'in_progress' ||
          t.status === 'waiting_approval'),
    );
    if (pendingVerificationTasks.length > 0) {
      const blockingTaskKeys = pendingVerificationTasks.map((t) => t.key ?? t.id);
      return {
        runnable: false,
        blockCode: 'verification_pending',
        reason: `Delivery task '${task.key ?? task.id}' cannot start while verification/review task(s) [${blockingTaskKeys.join(', ')}] are still active or pending.`,
        blockingTaskKeys,
      };
    }
  }

  return { runnable: true };
}

export interface RepeatedFindingStallStatus {
  readonly stalled: boolean;
  readonly repeatedFindingSummaries: readonly string[];
  readonly findingIds: readonly string[];
  readonly reason?: string;
}

/**
 * D2 two-round same-cause stall detector: if the same unresolved P0/P1 finding cause appears
 * across >= 2 distinct review tasks/attempts without reaching `verified`, pause automatic
 * remediation expansion and escalate back to design/test cases (preserving retry budgets).
 */
export function detectRepeatedUnresolvedFindingStall(
  findings: readonly ReviewFindingRecord[],
): RepeatedFindingStallStatus {
  const unresolved = findings.filter(
    (f) =>
      (f.severity === 'P0' || f.severity === 'P1') &&
      f.status !== 'verified' &&
      f.status !== 'waived',
  );
  const roundsByNormalizedCause = new Map<
    string,
    { readonly rounds: Set<string>; readonly findingIds: string[]; readonly sample: string }
  >();

  for (const f of unresolved) {
    // Normalize out local ID prefixes like `[P1]`, `F-1:` to detect same-cause recurrence across review rounds
    const normalized = f.summary
      .replace(/^\[?(?:P[01]|BLOCKER|CRITICAL|RF-\d+|F-\d+)\]?[\s:：—-]*/giu, '')
      .replace(/\s+/gu, ' ')
      .trim()
      .toLowerCase();
    if (!normalized) continue;
    const roundTag = `${f.sourceTaskId}:${f.sourceAttempt}`;
    const bucket = roundsByNormalizedCause.get(normalized) ?? {
      rounds: new Set<string>(),
      findingIds: [],
      sample: f.summary,
    };
    bucket.rounds.add(roundTag);
    bucket.findingIds.push(f.findingId);
    roundsByNormalizedCause.set(normalized, bucket);
  }

  const repeatedSummaries: string[] = [];
  const stalledIds: string[] = [];
  for (const bucket of roundsByNormalizedCause.values()) {
    if (bucket.rounds.size >= 2) {
      repeatedSummaries.push(bucket.sample);
      stalledIds.push(...bucket.findingIds);
    }
  }

  if (repeatedSummaries.length === 0) {
    return { stalled: false, repeatedFindingSummaries: [], findingIds: [] };
  }

  return {
    stalled: true,
    repeatedFindingSummaries: repeatedSummaries,
    findingIds: stalledIds,
    reason: `Same-cause blocking finding unresolved across ${repeatedSummaries.length} recurring theme(s) for 2+ rounds; stop automatic DAG expansion and return to design/test cases: ${repeatedSummaries[0]!.slice(0, 140)}`,
  };
}

export interface MandatoryBriefConstraints {
  readonly lines: readonly string[];
  readonly findingIds: readonly string[];
  readonly sourceTaskKeys: readonly string[];
}

/**
 * Collects mandatory design review guardrails, bound finding IDs, acceptanceSpec checks/caseIds,
 * and evidence references for injection into `buildWorkerBrief` BEFORE collapsible history.
 */
export function collectMandatoryBriefConstraints(params: {
  readonly task: SessionTask;
  readonly allTasks: readonly SessionTask[];
  readonly findings: readonly ReviewFindingRecord[];
}): MandatoryBriefConstraints {
  const { task, allTasks, findings } = params;
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  const byUpperKey = new Map(
    allTasks.filter((t) => t.key).map((t) => [t.key!.trim().toUpperCase(), t]),
  );
  const taskUpperKey = task.key?.trim().toUpperCase();
  const explicitDesignKey = task.acceptanceSpec?.designReviewKey?.trim().toUpperCase();
  const remRefs = task.acceptanceSpec?.remediationForFindingIds ?? [];
  const verRefs = task.acceptanceSpec?.verifiesFindingIds ?? [];
  const taskCaseIds = new Set((task.acceptanceSpec?.caseIds ?? []).map((c) => c.toUpperCase()));

  const relevantFindings: ReviewFindingRecord[] = [];
  const seenIds = new Set<string>();
  const sourceKeys = new Set<string>();

  for (const f of findings) {
    if (f.status === 'verified' || f.status === 'waived') continue;
    const src = byId.get(f.sourceTaskId);
    const srcKey = src?.key?.trim().toUpperCase();
    const isFromExplicitDesign = Boolean(explicitDesignKey && srcKey === explicitDesignKey);
    const isFromAnyDesignReview = Boolean(src && isDesignReviewTask(src));
    const targetsThisTask = Boolean(
      taskUpperKey && f.targetKeys.some((tk) => tk.trim().toUpperCase() === taskUpperKey),
    );
    const referencedByRemOrVer =
      remRefs.some((r) => findingMatchesRef(f, r)) || verRefs.some((r) => findingMatchesRef(f, r));
    const sharesCaseId = f.caseIds.some((c) => taskCaseIds.has(c.toUpperCase()));
    const isUnmappedFromExplicitDesign = isFromExplicitDesign && f.targetKeys.length === 0;

    if (
      targetsThisTask ||
      referencedByRemOrVer ||
      sharesCaseId ||
      isUnmappedFromExplicitDesign ||
      (isFromAnyDesignReview &&
        taskUpperKey &&
        new RegExp(`\\b${taskUpperKey.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'iu').test(
          f.summary,
        ))
    ) {
      if (!seenIds.has(f.findingId)) {
        seenIds.add(f.findingId);
        relevantFindings.push(f);
        if (srcKey) sourceKeys.add(srcKey);
      }
    }
  }

  const lines: string[] = [];
  if (explicitDesignKey) {
    const dr = byUpperKey.get(explicitDesignKey);
    sourceKeys.add(explicitDesignKey);
    lines.push(
      `- Design Review Reference: [${explicitDesignKey}]${dr?.summary ? ` ${dr.summary.slice(0, 180)}` : ''}`,
    );
  }
  if (task.acceptanceSpec?.caseIds && task.acceptanceSpec.caseIds.length > 0) {
    lines.push(`- Required Case IDs: ${task.acceptanceSpec.caseIds.join(', ')}`);
  }
  if (task.acceptanceSpec?.checks && task.acceptanceSpec.checks.length > 0) {
    const chkList = task.acceptanceSpec.checks
      .map((c) => `${c.id}:${c.templateId}${c.args?.length ? `(${c.args.join(' ')})` : ''}`)
      .join(', ');
    lines.push(`- Required Machine Checks: ${chkList}`);
  }
  for (const f of relevantFindings) {
    const src = byId.get(f.sourceTaskId);
    const srcLabel = src?.key ?? f.sourceTaskId;
    const evSuffix = f.evidenceRef ? ` | evidence: ${f.evidenceRef}` : '';
    const caseSuffix = f.caseIds.length > 0 ? ` | cases: ${f.caseIds.join(',')}` : '';
    lines.push(
      `- [${f.findingId}] (${f.severity}, ${f.status}, from ${srcLabel}): ${f.summary}${caseSuffix}${evSuffix}`,
    );
  }

  return {
    lines,
    findingIds: relevantFindings.map((f) => f.findingId),
    sourceTaskKeys: [...sourceKeys],
  };
}

import crypto from 'node:crypto';
import { isPendingWorkerProposal } from './session-task-tree.js';
import type { SessionTask, SessionTaskScopeType } from './types.js';

export const MAX_SESSION_TASK_DEPTH = 8;

export type DynamicDagErrorCode =
  | 'GRAPH_STALE'
  | 'PROTECTED_TASK'
  | 'INVALID_DAG'
  | 'STORAGE_BUSY';

export class DynamicDagError extends Error {
  readonly code: DynamicDagErrorCode;
  readonly currentGraphVersion?: string;
  readonly expectedGraphVersion?: string;
  readonly conflictKeys?: readonly string[];

  constructor(
    code: DynamicDagErrorCode,
    message: string,
    details?: {
      readonly currentGraphVersion?: string;
      readonly expectedGraphVersion?: string;
      readonly conflictKeys?: readonly string[];
    },
  ) {
    super(message);
    this.name = 'DynamicDagError';
    this.code = code;
    if (details?.currentGraphVersion !== undefined) {
      this.currentGraphVersion = details.currentGraphVersion;
    }
    if (details?.expectedGraphVersion !== undefined) {
      this.expectedGraphVersion = details.expectedGraphVersion;
    }
    if (details?.conflictKeys && details.conflictKeys.length > 0) {
      this.conflictKeys = Array.from(new Set(details.conflictKeys));
    }
  }
}

function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(rec[k])}`).join(',')}}`;
}

function normalizeDependsOn(deps: readonly string[] | undefined): string[] {
  if (!deps || deps.length === 0) return [];
  return deps.map((d) => d.trim().toUpperCase()).filter(Boolean);
}

/**
 * Computes a deterministic opaque snapshot version for a scope's task graph.
 * Covers identity, hierarchy, ordering, dependencies, execution inputs/constraints,
 * status, attempts, and execution-affecting notes; excludes pure streaming/log fields
 * (`updatedAt`, `summary`, `artifacts`, `error`, `startedAt`, `finishedAt`).
 */
export function computeSessionTaskGraphVersion(tasks: readonly SessionTask[]): string {
  const sorted = [...tasks].sort((a, b) => a.id.localeCompare(b.id));
  const hash = crypto.createHash('sha256');
  for (const t of sorted) {
    const normalizedDeps = normalizeDependsOn(t.dependsOn);
    hash.update(
      [
        t.id,
        t.scopeType,
        t.scopeId,
        t.key?.trim().toUpperCase() ?? '',
        t.parentId ?? '',
        String(t.position),
        t.stepId?.trim() ?? '',
        t.origin ?? 'planned',
        t.taskKind ?? 'task',
        String(t.priority ?? 0),
        t.proposedByTaskId?.trim() ?? '',
        t.title,
        t.objective,
        t.acceptance,
        canonicalStringify(t.acceptanceSpec ?? null),
        normalizedDeps.join(','),
        t.roleId ?? '',
        canonicalStringify(t.binding ?? null),
        t.reuseWorkerFromTaskKey?.trim().toUpperCase() ?? '',
        t.status,
        t.workerSessionId ?? '',
        t.note ?? '',
        String(t.attempts ?? 0),
      ].join('\0') + '\n',
    );
  }
  return `gv_${hash.digest('hex').slice(0, 16)}`;
}

export interface ContinuousTaskApprovalSnapshot {
  readonly taskId: string;
  readonly taskKey: string;
  readonly executionFingerprint: string;
  readonly transitiveUpstreamFingerprint: string;
}

/**
 * Fingerprints a task's execution identity and conditions (excluding volatile lifecycle fields
 * like `status`, `attempts`, `summary`, `artifacts`, `error`, `updatedAt`).
 */
export function computeTaskExecutionFingerprint(task: SessionTask): string {
  const hash = crypto.createHash('sha256');
  hash.update(
    [
      task.id,
      task.key?.trim().toUpperCase() ?? '',
      task.taskKind ?? 'task',
      task.stepId?.trim() ?? '',
      task.title,
      task.objective,
      task.acceptance,
      canonicalStringify(task.acceptanceSpec ?? null),
      normalizeDependsOn(task.dependsOn).join(','),
      task.roleId ?? '',
      canonicalStringify(task.binding ?? null),
      task.reuseWorkerFromTaskKey?.trim().toUpperCase() ?? '',
      task.note ?? '',
    ].join('\0'),
  );
  return hash.digest('hex').slice(0, 16);
}

/**
 * Fingerprints the transitive upstream dependency identities (`upperKey -> id` and structural
 * `dependsOn` edges) for `task`, ignoring upstream runtime status transitions (`pending ->
 * in_progress -> waiting_approval -> done`) so normal progress never revokes downstream approvals,
 * while inserting, splitting, removing, or spoofing any transitive upstream invalidates approval.
 */
export function computeTransitiveUpstreamFingerprint(
  task: SessionTask,
  allTasks: readonly SessionTask[],
): string {
  const byUpperKey = new Map<string, SessionTask>();
  for (const item of allTasks) {
    if (item.key && item.taskKind !== 'proposal') {
      byUpperKey.set(item.key.trim().toUpperCase(), item);
    }
  }

  const visited = new Set<string>();
  const entries: string[] = [];
  const visit = (rawKey: string): void => {
    const key = rawKey.trim().toUpperCase();
    if (!key || visited.has(key)) return;
    visited.add(key);
    const dep = byUpperKey.get(key);
    if (!dep) {
      entries.push(`${key}=MISSING`);
      return;
    }
    const depEdges = normalizeDependsOn(dep.dependsOn);
    const skippedTag = dep.status === 'skipped' ? 'skipped' : 'active';
    entries.push(`${key}=${dep.id}:${skippedTag}:[${depEdges.join(',')}]`);
    for (const up of depEdges) {
      visit(up);
    }
  };

  for (const dep of normalizeDependsOn(task.dependsOn)) {
    visit(dep);
  }
  entries.sort();

  const hash = crypto.createHash('sha256');
  hash.update(entries.join('\n'));
  return hash.digest('hex').slice(0, 16);
}

export function buildContinuousTaskApprovalSnapshot(
  task: SessionTask,
  allTasks: readonly SessionTask[],
): ContinuousTaskApprovalSnapshot {
  return {
    taskId: task.id,
    taskKey: (task.key ?? task.id).trim().toUpperCase(),
    executionFingerprint: computeTaskExecutionFingerprint(task),
    transitiveUpstreamFingerprint: computeTransitiveUpstreamFingerprint(task, allTasks),
  };
}

export function isApprovalSnapshotStillValid(
  snapshot: ContinuousTaskApprovalSnapshot,
  currentTask: SessionTask | undefined,
  allTasks: readonly SessionTask[],
): boolean {
  if (!currentTask) return false;
  if (currentTask.id !== snapshot.taskId) return false;
  if (!currentTask.key || currentTask.taskKind === 'proposal') return false;
  if (currentTask.status === 'cancelled' || currentTask.status === 'skipped') return false;
  const fresh = buildContinuousTaskApprovalSnapshot(currentTask, allTasks);
  return (
    fresh.executionFingerprint === snapshot.executionFingerprint &&
    fresh.transitiveUpstreamFingerprint === snapshot.transitiveUpstreamFingerprint
  );
}

export interface DagNodeInput {
  readonly key: string;
  readonly dependsOn: readonly string[];
}

export interface DagValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly order: readonly string[];
}

/**
 * Validates session task DAG integrity: unique keys, existing dependency refs, and no cycles.
 * Returns a deterministic topological execution order when valid.
 */
export function validateSessionTaskDag(nodes: readonly DagNodeInput[]): DagValidationResult {
  const errors: string[] = [];
  const keySet = new Set<string>();

  for (const node of nodes) {
    const key = node.key.trim();
    if (!key) {
      errors.push('Task key cannot be empty');
      continue;
    }
    if (keySet.has(key)) {
      errors.push(`Duplicate task key '${key}'`);
    }
    keySet.add(key);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const key of keySet) {
    inDegree.set(key, 0);
    dependents.set(key, []);
  }

  for (const node of nodes) {
    const key = node.key.trim();
    if (!keySet.has(key)) continue;
    const seenDeps = new Set<string>();
    for (const rawDep of node.dependsOn) {
      const dep = rawDep.trim();
      if (!dep) continue;
      if (dep === key) {
        errors.push(`Task '${key}' cannot depend on itself`);
        continue;
      }
      if (!keySet.has(dep)) {
        errors.push(`Task '${key}' depends on unknown task '${dep}'`);
        continue;
      }
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      inDegree.set(key, (inDegree.get(key) ?? 0) + 1);
      dependents.get(dep)?.push(key);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, order: [] };
  }

  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.key) ?? 0) === 0) {
      queue.push(node.key);
    }
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const next of dependents.get(current) ?? []) {
      const remaining = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) {
        queue.push(next);
      }
    }
  }

  if (order.length !== keySet.size) {
    const stuck = [...keySet].filter((k) => !order.includes(k));
    return {
      valid: false,
      errors: [`Cycle detected among tasks: ${stuck.join(', ')}`],
      order: [],
    };
  }

  return { valid: true, errors: [], order };
}

interface DependencySatisfactionChecker {
  isDepSatisfied(depKey: string): boolean;
  isTaskReady(task: SessionTask): boolean;
}

/**
 * Builds a diamond-safe memoized dependency satisfaction checker over non-proposal keyed tasks.
 * - `done` satisfies an edge directly.
 * - `skipped` satisfies an edge ONLY when every transitive upstream dependency is satisfied
 *   (so skipped chains can never bypass incomplete or failed prerequisites).
 * - Diamonds sharing a satisfied upstream via multiple skipped branches are memoized safely
 *   without false cycle rejection.
 */
function createDependencySatisfactionChecker(
  tasks: readonly SessionTask[],
): DependencySatisfactionChecker {
  const byUpperKey = new Map<string, SessionTask>();
  for (const task of tasks) {
    if (task.key && task.taskKind !== 'proposal') {
      byUpperKey.set(task.key.trim().toUpperCase(), task);
    }
  }

  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();

  const isDepSatisfied = (rawDepKey: string): boolean => {
    const depKey = rawDepKey.trim().toUpperCase();
    if (!depKey) return true;
    const cached = memo.get(depKey);
    if (cached !== undefined) return cached;
    if (visiting.has(depKey)) return false;

    const dep = byUpperKey.get(depKey);
    if (!dep) {
      memo.set(depKey, false);
      return false;
    }
    if (dep.status === 'done') {
      memo.set(depKey, true);
      return true;
    }
    if (dep.status === 'skipped') {
      visiting.add(depKey);
      const ok = dep.dependsOn.every((upKey) => isDepSatisfied(upKey));
      visiting.delete(depKey);
      memo.set(depKey, ok);
      return ok;
    }
    memo.set(depKey, false);
    return false;
  };

  return {
    isDepSatisfied,
    isTaskReady(task: SessionTask): boolean {
      if (!task.key || task.status !== 'pending' || task.taskKind === 'proposal') {
        return false;
      }
      return task.dependsOn.every((depKey) => isDepSatisfied(depKey));
    },
  };
}

/**
 * Unified readiness check for a single executable session task within `allTasks`.
 */
export function isSessionTaskReady(
  task: SessionTask,
  allTasks: readonly SessionTask[],
): boolean {
  return createDependencySatisfactionChecker(allTasks).isTaskReady(task);
}

/**
 * Returns executable session tasks that are currently runnable (have a key, status is pending,
 * not an unapproved proposal, and every upstream dependency is done, or skipped with all of its
 * own transitive dependencies satisfied), ordered by priority descending then position ascending.
 */
export function getRunnableSessionTasks(tasks: readonly SessionTask[]): SessionTask[] {
  const checker = createDependencySatisfactionChecker(tasks);
  return tasks
    .filter((task) => checker.isTaskReady(task))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.position - b.position);
}

export interface InsertTaskDagPlan {
  readonly dependsOn: readonly string[];
  readonly downstreamUpdates: readonly {
    readonly taskId: string;
    readonly key: string;
    readonly nextDependsOn: readonly string[];
  }[];
}

/**
 * Computes dependency edges when dynamically inserting `newKey` after `afterTaskKeys`
 * and/or before `beforeTaskKeys`, validating full DAG acyclicity before mutation.
 */
export function computeInsertTaskDependencyUpdates(args: {
  readonly existing: readonly SessionTask[];
  readonly newKey: string;
  readonly afterTaskKeys?: readonly string[];
  readonly beforeTaskKeys?: readonly string[];
}): InsertTaskDagPlan {
  const newKey = args.newKey.trim().toUpperCase();
  const keyed = args.existing.filter((t): t is SessionTask & { readonly key: string } =>
    Boolean(t.key),
  );
  const byKey = new Map(keyed.map((t) => [t.key.toUpperCase(), t]));
  if (byKey.has(newKey)) {
    throw new Error(`Task key '${newKey}' already exists in this session.`);
  }

  const afterSet = new Set(
    (args.afterTaskKeys ?? []).map((k) => k.trim().toUpperCase()).filter(Boolean),
  );
  const beforeSet = new Set(
    (args.beforeTaskKeys ?? []).map((k) => k.trim().toUpperCase()).filter(Boolean),
  );

  for (const dep of afterSet) {
    if (!byKey.has(dep)) throw new Error(`afterTaskKey '${dep}' not found in session tasks.`);
  }
  for (const target of beforeSet) {
    if (!byKey.has(target)) {
      throw new Error(`beforeTaskKey '${target}' not found in session tasks.`);
    }
    if (afterSet.has(target)) {
      throw new Error(`Task '${target}' cannot be in both afterTaskKeys and beforeTaskKeys.`);
    }
  }

  const newDependsOn = [...afterSet];
  const downstreamUpdates: Array<{
    readonly taskId: string;
    readonly key: string;
    readonly nextDependsOn: readonly string[];
  }> = [];

  for (const targetKey of beforeSet) {
    const target = byKey.get(targetKey)!;
    // Replace any direct dependency on `afterSet` with `newKey` so insertion splices cleanly in between
    const retained = target.dependsOn
      .map((d) => d.trim().toUpperCase())
      .filter((d) => d && !afterSet.has(d) && d !== newKey);
    const nextDependsOn = [...new Set([...retained, newKey])];
    downstreamUpdates.push({
      taskId: target.id,
      key: target.key,
      nextDependsOn,
    });
  }

  const updateMap = new Map(downstreamUpdates.map((u) => [u.key.toUpperCase(), u.nextDependsOn]));
  const candidateNodes: DagNodeInput[] = [
    ...keyed.map((t) => ({
      key: t.key.toUpperCase(),
      dependsOn: updateMap.get(t.key.toUpperCase()) ?? t.dependsOn.map((d) => d.toUpperCase()),
    })),
    { key: newKey, dependsOn: newDependsOn },
  ];
  const check = validateSessionTaskDag(candidateNodes);
  if (!check.valid) {
    throw new Error(`Invalid task DAG after insert: ${check.errors.join('; ')}`);
  }

  return { dependsOn: newDependsOn, downstreamUpdates };
}

export interface SplitTaskDagPlan {
  readonly subTasks: readonly {
    readonly key: string;
    readonly dependsOn: readonly string[];
  }[];
  readonly downstreamUpdates: readonly {
    readonly taskId: string;
    readonly key: string;
    readonly nextDependsOn: readonly string[];
  }[];
  readonly terminalKeys: readonly string[];
}

/**
 * Computes dependency rewiring when dynamically splitting a single non-done keyed task
 * into 2+ sub-tasks while preserving all other tasks (especially completed ones).
 */
export function computeSplitTaskDependencyUpdates(args: {
  readonly existing: readonly SessionTask[];
  readonly targetTask: SessionTask;
  readonly subTasks: readonly {
    readonly key: string;
    readonly dependsOn?: readonly string[];
  }[];
  readonly chain?: boolean;
}): SplitTaskDagPlan {
  if (!args.targetTask.key) {
    throw new Error(`Target task '${args.targetTask.id}' must have a key to split in DAG.`);
  }
  if (args.targetTask.status === 'done') {
    throw new Error(`Cannot split completed task '${args.targetTask.key}'.`);
  }
  if (args.subTasks.length < 2) {
    throw new Error('Splitting a task requires at least 2 sub-tasks.');
  }

  const targetKey = args.targetTask.key.toUpperCase();
  const baseDeps = args.targetTask.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean);
  const subKeys = args.subTasks.map((s) => s.key.trim().toUpperCase());
  const subKeySet = new Set(subKeys);
  if (subKeySet.size !== subKeys.length) {
    throw new Error('Split sub-task keys must be unique.');
  }

  const existingOtherKeys = new Set(
    args.existing
      .filter((t) => t.id !== args.targetTask.id && Boolean(t.key))
      .map((t) => t.key!.toUpperCase()),
  );
  for (const sk of subKeys) {
    if (!sk) throw new Error('Sub-task key cannot be empty.');
    if (sk === targetKey || existingOtherKeys.has(sk)) {
      throw new Error(`Sub-task key '${sk}' collides with an existing task key.`);
    }
  }

  const useChain = args.chain !== false;
  const resolvedSubs = args.subTasks.map((s, idx) => {
    const key = s.key.trim().toUpperCase();
    const explicit = (s.dependsOn ?? [])
      .map((d) => d.trim().toUpperCase())
      .filter((d) => d && d !== targetKey);
    if (explicit.length > 0) {
      return { key, dependsOn: [...new Set(explicit)] };
    }
    if (useChain && idx > 0) {
      return { key, dependsOn: [subKeys[idx - 1]!] };
    }
    return { key, dependsOn: [...baseDeps] };
  });

  // Terminal sub-tasks are those not depended upon by any sibling sub-task
  const referencedBySibling = new Set<string>();
  for (const sub of resolvedSubs) {
    for (const d of sub.dependsOn) {
      if (subKeySet.has(d)) referencedBySibling.add(d);
    }
  }
  const terminalKeys = resolvedSubs
    .map((s) => s.key)
    .filter((k) => !referencedBySibling.has(k));
  const finalTerminals = terminalKeys.length > 0 ? terminalKeys : [subKeys[subKeys.length - 1]!];

  const downstreamUpdates: Array<{
    readonly taskId: string;
    readonly key: string;
    readonly nextDependsOn: readonly string[];
  }> = [];
  for (const item of args.existing) {
    if (item.id === args.targetTask.id || !item.key) continue;
    const upperDeps = item.dependsOn.map((d) => d.trim().toUpperCase());
    if (!upperDeps.includes(targetKey)) continue;
    const nextDependsOn = [
      ...new Set(upperDeps.flatMap((d) => (d === targetKey ? finalTerminals : [d]))),
    ];
    downstreamUpdates.push({
      taskId: item.id,
      key: item.key,
      nextDependsOn,
    });
  }

  const updateMap = new Map(downstreamUpdates.map((u) => [u.key.toUpperCase(), u.nextDependsOn]));
  const candidateNodes: DagNodeInput[] = [
    ...args.existing
      .filter((t) => t.id !== args.targetTask.id && Boolean(t.key))
      .map((t) => ({
        key: t.key!.toUpperCase(),
        dependsOn: updateMap.get(t.key!.toUpperCase()) ?? t.dependsOn.map((d) => d.toUpperCase()),
      })),
    ...resolvedSubs,
  ];
  const check = validateSessionTaskDag(candidateNodes);
  if (!check.valid) {
    throw new Error(`Invalid task DAG after split: ${check.errors.join('; ')}`);
  }

  return {
    subTasks: resolvedSubs,
    downstreamUpdates,
    terminalKeys: finalTerminals,
  };
}

export function isSessionTaskBlockedByFailure(
  task: SessionTask,
  allTasks: readonly SessionTask[],
): boolean {
  const byUpperKey = new Map<string, SessionTask>();
  for (const item of allTasks) {
    if (item.key && item.taskKind !== 'proposal') {
      byUpperKey.set(item.key.trim().toUpperCase(), item);
    }
  }
  const visited = new Set<string>();
  const stack = normalizeDependsOn(task.dependsOn);
  while (stack.length > 0) {
    const depKey = stack.pop()!;
    if (visited.has(depKey)) continue;
    visited.add(depKey);
    const dep = byUpperKey.get(depKey);
    if (!dep) return true;
    if (dep.status === 'done') continue;
    if (dep.status === 'failed' || dep.status === 'blocked') return true;
    for (const upstream of normalizeDependsOn(dep.dependsOn)) {
      stack.push(upstream);
    }
  }
  return false;
}

export interface ProtectedTaskCheckOptions {
  readonly claimedTaskIds?: ReadonlySet<string>;
  readonly keepFailed?: boolean;
}

/**
 * Returns true if a task has active, completed, pending-approval, claimed, or kept-failed
 * execution state that must be protected from silent deletion or structural mutation.
 */
export function isDirectlyProtectedTask(
  task: SessionTask,
  options?: ProtectedTaskCheckOptions,
): boolean {
  if (isPendingWorkerProposal(task)) return true;
  if (
    task.status === 'done' ||
    task.status === 'in_progress' ||
    task.status === 'waiting_approval'
  ) {
    return true;
  }
  if (options?.claimedTaskIds?.has(task.id)) return true;
  if (options?.keepFailed && task.status === 'failed') return true;
  return false;
}

/**
 * Collects directly protected tasks, their full `parentId` ancestor chains (so SQLite
 * `ON DELETE CASCADE` can never delete a protected child via an ancestor such as a skipped
 * split parent), and any upstream `dependsOn` prerequisites referenced by protected tasks.
 */
export function collectProtectedTaskAndAncestorIds(
  tasks: readonly SessionTask[],
  options?: ProtectedTaskCheckOptions,
): {
  readonly directlyProtectedIds: Set<string>;
  readonly ancestorIds: Set<string>;
  readonly upstreamDependencyIds: Set<string>;
  readonly allPreservedIds: Set<string>;
} {
  const byId = new Map<string, SessionTask>();
  const byUpperKey = new Map<string, SessionTask>();
  for (const t of tasks) {
    byId.set(t.id, t);
    if (t.key && t.taskKind !== 'proposal') {
      byUpperKey.set(t.key.trim().toUpperCase(), t);
    }
  }

  const directlyProtectedIds = new Set<string>();
  for (const t of tasks) {
    if (isDirectlyProtectedTask(t, options)) {
      directlyProtectedIds.add(t.id);
    }
  }

  const upstreamDependencyIds = new Set<string>();
  const depStack = Array.from(directlyProtectedIds);
  const visitedDeps = new Set<string>(directlyProtectedIds);
  while (depStack.length > 0) {
    const id = depStack.pop()!;
    const node = byId.get(id);
    if (!node || node.taskKind === 'proposal') continue;
    for (const depKey of normalizeDependsOn(node.dependsOn)) {
      const up = byUpperKey.get(depKey);
      if (!up || visitedDeps.has(up.id)) continue;
      visitedDeps.add(up.id);
      if (!directlyProtectedIds.has(up.id)) {
        upstreamDependencyIds.add(up.id);
      }
      depStack.push(up.id);
    }
  }

  const ancestorIds = new Set<string>();
  const seedIds = new Set<string>([...directlyProtectedIds, ...upstreamDependencyIds]);
  for (const id of seedIds) {
    let cursor = byId.get(id);
    const seen = new Set<string>([id]);
    while (cursor?.parentId) {
      const pid = cursor.parentId;
      if (seen.has(pid)) break;
      seen.add(pid);
      const parent = byId.get(pid);
      if (!parent) break;
      if (!directlyProtectedIds.has(parent.id)) {
        ancestorIds.add(parent.id);
      }
      cursor = parent;
    }
  }

  const allPreservedIds = new Set<string>([
    ...directlyProtectedIds,
    ...upstreamDependencyIds,
    ...ancestorIds,
  ]);
  return { directlyProtectedIds, ancestorIds, upstreamDependencyIds, allPreservedIds };
}

/**
 * Computes the full `parentId` descendant closure matching SQLite `ON DELETE CASCADE`.
 */
export function collectDescendantTaskIds(
  rootIds: Iterable<string>,
  allTasks: readonly SessionTask[],
): Set<string> {
  const result = new Set<string>();
  for (const id of rootIds) {
    result.add(id);
  }
  let added = true;
  while (added) {
    added = false;
    for (const t of allTasks) {
      if (t.parentId && result.has(t.parentId) && !result.has(t.id)) {
        result.add(t.id);
        added = true;
      }
    }
  }
  return result;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface ValidateCandidateGraphInput {
  readonly scopeType: SessionTaskScopeType;
  readonly scopeId: string;
  readonly previousTasks: readonly SessionTask[];
  readonly candidateTasks: readonly SessionTask[];
  readonly protectedIds?: ReadonlySet<string>;
  readonly ancestorIds?: ReadonlySet<string>;
  readonly allowedStatusOnlyIds?: ReadonlySet<string>;
  readonly allowedProposalTransitionIds?: ReadonlySet<string>;
  readonly maxDepth?: number;
}

/**
 * Validates full structural, hierarchy, DAG, and execution-protection invariants on a candidate
 * task graph before (and after read-back inside) an atomic SQLite transaction.
 */
export function validateCandidateSessionTaskGraph(input: ValidateCandidateGraphInput): void {
  const maxDepth = input.maxDepth ?? MAX_SESSION_TASK_DEPTH;
  const candById = new Map<string, SessionTask>();
  const candByUpperKey = new Map<string, SessionTask>();

  // 1. Scope, non-empty title, unique id, and unique key checks
  for (const task of input.candidateTasks) {
    if (task.scopeType !== input.scopeType || task.scopeId !== input.scopeId) {
      throw new DynamicDagError(
        'INVALID_DAG',
        `INVALID_DAG: Task '${task.key ?? task.id}' does not belong to scope (${input.scopeType}, ${input.scopeId}).`,
        { conflictKeys: [task.key ?? task.id] },
      );
    }
    if (!task.title.trim()) {
      throw new DynamicDagError(
        'INVALID_DAG',
        `INVALID_DAG: Every task must have a non-empty title ('${task.key ?? task.id}').`,
        { conflictKeys: [task.key ?? task.id] },
      );
    }
    if (candById.has(task.id)) {
      throw new DynamicDagError(
        'INVALID_DAG',
        `INVALID_DAG: Duplicate task id '${task.id}' in graph.`,
        { conflictKeys: [task.key ?? task.id] },
      );
    }
    candById.set(task.id, task);

    if (task.key !== undefined) {
      const upperKey = task.key.trim().toUpperCase();
      if (!upperKey) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Task '${task.id}' cannot have an empty key.`,
          { conflictKeys: [task.id] },
        );
      }
      if (candByUpperKey.has(upperKey)) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Duplicate task key '${upperKey}' in graph.`,
          { conflictKeys: [upperKey] },
        );
      }
      candByUpperKey.set(upperKey, task);
    }
  }

  // 2. Parent chain same-scope, acyclicity, and max depth checks
  for (const task of input.candidateTasks) {
    if (!task.parentId) continue;
    if (!candById.has(task.parentId)) {
      throw new DynamicDagError(
        'INVALID_DAG',
        `INVALID_DAG: Parent task '${task.parentId}' for '${task.key ?? task.id}' is missing or belongs to another scope.`,
        { conflictKeys: [task.key ?? task.id] },
      );
    }
    if (task.parentId === task.id) {
      throw new DynamicDagError(
        'INVALID_DAG',
        `INVALID_DAG: Task '${task.key ?? task.id}' cannot be its own parent.`,
        { conflictKeys: [task.key ?? task.id] },
      );
    }
    const visited = new Set<string>([task.id]);
    let cursor = candById.get(task.parentId);
    let depth = 1;
    while (cursor) {
      if (visited.has(cursor.id)) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Parent hierarchy cycle detected involving '${task.key ?? task.id}'.`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      visited.add(cursor.id);
      if (depth > maxDepth) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Task tree exceeds maximum nesting depth of ${maxDepth}.`,
          { conflictKeys: [task.key ?? task.id] },
        );
      }
      if (!cursor.parentId) break;
      const nextParent = candById.get(cursor.parentId);
      if (!nextParent) {
        throw new DynamicDagError(
          'INVALID_DAG',
          `INVALID_DAG: Parent task '${cursor.parentId}' is missing from current scope.`,
          { conflictKeys: [cursor.key ?? cursor.id] },
        );
      }
      cursor = nextParent;
      depth += 1;
    }
  }

  // 3. Executable DAG validation (unique keys, existing refs, acyclicity)
  const executableNodes = input.candidateTasks
    .filter((t) => Boolean(t.key) && t.taskKind !== 'proposal')
    .map((t) => ({
      key: t.key!.trim().toUpperCase(),
      dependsOn: normalizeDependsOn(t.dependsOn),
    }));
  if (executableNodes.length > 0) {
    const dagCheck = validateSessionTaskDag(executableNodes);
    if (!dagCheck.valid) {
      throw new DynamicDagError(
        'INVALID_DAG',
        `INVALID_DAG: Invalid task DAG: ${dagCheck.errors.join('; ')}`,
      );
    }
  }

  // 4. Protected node, ancestor chain, and upstream identity preservation checks
  const prevById = new Map<string, SessionTask>();
  const prevByUpperKey = new Map<string, SessionTask>();
  for (const prev of input.previousTasks) {
    prevById.set(prev.id, prev);
    if (prev.key && prev.taskKind !== 'proposal') {
      prevByUpperKey.set(prev.key.trim().toUpperCase(), prev);
    }
  }

  const protectedIds = input.protectedIds ?? new Set<string>();
  const ancestorIds = input.ancestorIds ?? new Set<string>();

  for (const ancId of ancestorIds) {
    const prev = prevById.get(ancId);
    if (!prev) continue;
    const cand = candById.get(ancId);
    if (!cand) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `PROTECTED_TASK: Cannot remove ancestor '${prev.key ?? prev.id}' of a protected task.`,
        { conflictKeys: [prev.key ?? prev.id] },
      );
    }
    if ((cand.parentId ?? null) !== (prev.parentId ?? null)) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `PROTECTED_TASK: Cannot reparent preserved ancestor '${prev.key ?? prev.id}'.`,
        { conflictKeys: [prev.key ?? prev.id] },
      );
    }
    if (prev.status === 'skipped' && cand.status !== 'skipped') {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `PROTECTED_TASK: Preserved skipped ancestor '${prev.key ?? prev.id}' must remain skipped.`,
        { conflictKeys: [prev.key ?? prev.id] },
      );
    }
    if (prev.key) {
      const upperKey = prev.key.trim().toUpperCase();
      const candForKey = candByUpperKey.get(upperKey);
      if (!candForKey || candForKey.id !== prev.id) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Cannot replace preserved ancestor '${upperKey}' with a different task identity.`,
          { conflictKeys: [upperKey] },
        );
      }
    }
  }

  for (const protId of protectedIds) {
    const prev = prevById.get(protId);
    if (!prev) continue;
    if (input.allowedProposalTransitionIds?.has(protId)) {
      continue;
    }

    const cand = candById.get(protId);
    if (!cand) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `PROTECTED_TASK: Cannot delete protected task '${prev.key ?? prev.id}' (status=${prev.status}).`,
        { conflictKeys: [prev.key ?? prev.id] },
      );
    }

    // Forbid same-key new-id spoofing or key renaming on protected tasks
    const prevUpperKey = prev.key?.trim().toUpperCase();
    const candUpperKey = cand.key?.trim().toUpperCase();
    if (prevUpperKey !== candUpperKey) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `PROTECTED_TASK: Cannot change key of protected task '${prevUpperKey ?? prev.id}'.`,
        { conflictKeys: [prevUpperKey ?? prev.id] },
      );
    }
    if (prevUpperKey) {
      const owner = candByUpperKey.get(prevUpperKey);
      if (!owner || owner.id !== prev.id) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Key '${prevUpperKey}' cannot be spoofed by a different task id.`,
          { conflictKeys: [prevUpperKey] },
        );
      }
    }

    // Check protected execution/structural fields remain unchanged
    const statusAllowed = input.allowedStatusOnlyIds?.has(protId) ?? false;
    const prevDeps = normalizeDependsOn(prev.dependsOn);
    const candDeps = normalizeDependsOn(cand.dependsOn);
    const structuralChanged =
      (cand.parentId ?? null) !== (prev.parentId ?? null) ||
      cand.title !== prev.title ||
      cand.objective !== prev.objective ||
      cand.acceptance !== prev.acceptance ||
      !sameStringArray(prevDeps, candDeps) ||
      (cand.roleId ?? null) !== (prev.roleId ?? null) ||
      canonicalStringify(cand.binding ?? null) !== canonicalStringify(prev.binding ?? null) ||
      (cand.reuseWorkerFromTaskKey?.trim().toUpperCase() ?? null) !==
        (prev.reuseWorkerFromTaskKey?.trim().toUpperCase() ?? null) ||
      (cand.workerSessionId ?? null) !== (prev.workerSessionId ?? null) ||
      (cand.attempts ?? 0) !== (prev.attempts ?? 0) ||
      (cand.taskKind ?? 'task') !== (prev.taskKind ?? 'task');

    if (structuralChanged || (!statusAllowed && cand.status !== prev.status)) {
      throw new DynamicDagError(
        'PROTECTED_TASK',
        `PROTECTED_TASK: Cannot modify protected task '${prev.key ?? prev.id}' (status=${prev.status}).`,
        { conflictKeys: [prev.key ?? prev.id] },
      );
    }

    // Forbid deleting or spoofing (same key, different id) any upstream depended upon by a protected task
    for (const depKey of prevDeps) {
      const prevDep = prevByUpperKey.get(depKey);
      if (!prevDep) continue;
      const candDep = candByUpperKey.get(depKey);
      if (!candDep || candDep.id !== prevDep.id) {
        throw new DynamicDagError(
          'PROTECTED_TASK',
          `PROTECTED_TASK: Protected task '${prev.key ?? prev.id}' would lose upstream identity '${depKey}'.`,
          { conflictKeys: [prev.key ?? prev.id, depKey] },
        );
      }
    }
  }
}

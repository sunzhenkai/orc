import type { SessionTask } from './types.js';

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

/**
 * Returns executable session tasks that are currently runnable (have a key, status is pending,
 * not an unapproved proposal, and every upstream dependency is done, or skipped with all of its
 * own transitive dependencies satisfied), ordered by priority descending then position ascending.
 */
export function getRunnableSessionTasks(tasks: readonly SessionTask[]): SessionTask[] {
  const byKey = new Map<string, SessionTask>();
  for (const task of tasks) {
    if (task.key) byKey.set(task.key, task);
  }
  const isDepSatisfied = (depKey: string, visited: Set<string>): boolean => {
    if (visited.has(depKey)) return false;
    visited.add(depKey);
    const dep = byKey.get(depKey);
    if (!dep) return false;
    if (dep.status === 'done') return true;
    if (dep.status === 'skipped') {
      return dep.dependsOn.every((upKey) => isDepSatisfied(upKey, visited));
    }
    return false;
  };
  return tasks
    .filter((task) => {
      if (!task.key || task.status !== 'pending' || task.taskKind === 'proposal') {
        return false;
      }
      return task.dependsOn.every((depKey) => isDepSatisfied(depKey, new Set<string>()));
    })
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
  const byKey = new Map<string, SessionTask>();
  for (const item of allTasks) {
    if (item.key) byKey.set(item.key, item);
  }
  const visited = new Set<string>();
  const stack = [...task.dependsOn];
  while (stack.length > 0) {
    const depKey = stack.pop()!;
    if (visited.has(depKey)) continue;
    visited.add(depKey);
    const dep = byKey.get(depKey);
    if (!dep) return true;
    if (dep.status === 'failed' || dep.status === 'blocked') return true;
    for (const upstream of dep.dependsOn) {
      stack.push(upstream);
    }
  }
  return false;
}

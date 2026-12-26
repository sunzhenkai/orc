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
 * and every upstream dependency is done or skipped).
 */
export function getRunnableSessionTasks(tasks: readonly SessionTask[]): SessionTask[] {
  const byKey = new Map<string, SessionTask>();
  for (const task of tasks) {
    if (task.key) byKey.set(task.key, task);
  }
  return tasks.filter((task) => {
    if (!task.key || task.status !== 'pending') {
      return false;
    }
    return task.dependsOn.every((depKey) => {
      const dep = byKey.get(depKey);
      return dep !== undefined && (dep.status === 'done' || dep.status === 'skipped');
    });
  });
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
    if (dep.status === 'failed') return true;
    for (const upstream of dep.dependsOn) {
      stack.push(upstream);
    }
  }
  return false;
}

import type {
  SessionTask,
  SessionTaskKind,
  SessionTaskStatus,
  SessionTaskSummary,
  SessionTaskTreeNode,
} from './types.js';

export interface SessionTaskApprovalLike {
  readonly status: SessionTaskStatus;
  readonly taskKind?: SessionTaskKind | undefined;
}

/**
 * Returns true when a task row is a Worker-to-Sage dynamic proposal waiting for
 * orchestrator review (`task_adopt_proposal` / reject), NOT a human permission prompt.
 */
export function isPendingWorkerProposal(task: SessionTaskApprovalLike): boolean {
  return task.taskKind === 'proposal' && task.status === 'waiting_approval';
}

/**
 * Returns true when a task is waiting on a human approval / permission prompt.
 * Worker-proposed tasks stay in `waiting_approval` for Sage review and are excluded.
 */
export function isTaskWaitingUserApproval(task: SessionTaskApprovalLike): boolean {
  return task.taskKind !== 'proposal' && task.status === 'waiting_approval';
}

/**
 * Returns true when a task is actively executing or paused on a human approval prompt.
 */
export function isTaskActivelyExecuting(task: SessionTaskApprovalLike): boolean {
  return task.status === 'in_progress' || isTaskWaitingUserApproval(task);
}

const CONTAINER_STATUS_PRIORITY: readonly SessionTaskStatus[] = [
  'failed',
  'blocked',
  'waiting_approval',
  'in_progress',
  'pending',
  'done',
  'skipped',
  'cancelled',
];

function hasKeyedDescendant(nodes: readonly SessionTaskTreeNode[]): boolean {
  for (const node of nodes) {
    if (node.taskKind === 'proposal') continue;
    if (Boolean(node.key)) return true;
    if (node.children.length > 0 && hasKeyedDescendant(node.children)) {
      return true;
    }
  }
  return false;
}

function rollupContainerStatus(
  children: readonly SessionTaskTreeNode[],
  fallback: SessionTaskStatus,
): SessionTaskStatus {
  const statuses = new Set<SessionTaskStatus>(
    children.map((child) => child.effectiveStatus ?? child.status),
  );
  for (const status of CONTAINER_STATUS_PRIORITY) {
    if (statuses.has(status)) {
      return status;
    }
  }
  return fallback;
}

export function resolveTaskNodeDisplayStatus(
  node: Pick<SessionTaskTreeNode, 'status' | 'effectiveStatus'>,
): SessionTaskStatus {
  return node.effectiveStatus ?? node.status;
}

export function buildSessionTaskTree(
  items: readonly SessionTask[],
  maxDepth = 8,
): SessionTaskTreeNode[] {
  const byId = new Map<string, SessionTask>();
  const childrenMap = new Map<string | undefined, SessionTask[]>();
  for (const item of items) {
    byId.set(item.id, item);
  }
  for (const item of items) {
    const parentKey = item.parentId && byId.has(item.parentId) ? item.parentId : undefined;
    const list = childrenMap.get(parentKey) ?? [];
    list.push(item);
    childrenMap.set(parentKey, list);
  }

  const sortSiblings = (list: SessionTask[]): SessionTask[] =>
    [...list].sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));

  const buildNode = (
    item: SessionTask,
    depth: number,
    visited: Set<string>,
  ): SessionTaskTreeNode => {
    if (visited.has(item.id) || depth > maxDepth) {
      return {
        ...item,
        depth,
        children: [],
        isContainer: false,
        effectiveStatus: item.status,
      };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(item.id);
    const kids = sortSiblings(childrenMap.get(item.id) ?? []).map((child) =>
      buildNode(child, depth + 1, nextVisited),
    );
    const nonProposalChildren = kids.filter((child) => child.taskKind !== 'proposal');
    const isContainer =
      nonProposalChildren.length > 0 &&
      (item.status === 'skipped' ||
        (item.scopeType === 'work_session' &&
          !item.key &&
          !item.workerSessionId &&
          item.attempts === 0 &&
          item.status === 'pending' &&
          hasKeyedDescendant(nonProposalChildren)));
    const effectiveStatus = isContainer
      ? rollupContainerStatus(nonProposalChildren, item.status)
      : item.status;

    return {
      ...item,
      depth,
      children: kids,
      isContainer,
      effectiveStatus,
    };
  };

  return sortSiblings(childrenMap.get(undefined) ?? []).map((root) =>
    buildNode(root, 0, new Set<string>()),
  );
}

export function summarizeSessionTaskTree(
  roots: readonly SessionTaskTreeNode[],
): SessionTaskSummary {
  let pending = 0;
  let inProgress = 0;
  let waitingApproval = 0;
  let done = 0;
  let blocked = 0;
  let failed = 0;
  let cancelled = 0;
  let skipped = 0;

  const visit = (nodes: readonly SessionTaskTreeNode[]): void => {
    for (const node of nodes) {
      if (!node.isContainer) {
        switch (node.status) {
          case 'pending':
            pending += 1;
            break;
          case 'in_progress':
            inProgress += 1;
            break;
          case 'waiting_approval':
            waitingApproval += 1;
            break;
          case 'done':
            done += 1;
            break;
          case 'blocked':
            blocked += 1;
            break;
          case 'failed':
            failed += 1;
            break;
          case 'cancelled':
            cancelled += 1;
            break;
          case 'skipped':
            skipped += 1;
            break;
        }
      }
      if (node.children.length > 0) {
        visit(node.children);
      }
    }
  };

  visit(roots);

  return {
    total: pending + inProgress + waitingApproval + done + blocked + failed,
    pending,
    inProgress,
    waitingApproval,
    done,
    blocked,
    failed,
    cancelled,
    skipped,
  };
}

export function summarizeSessionTasks(items: readonly SessionTask[]): SessionTaskSummary {
  return summarizeSessionTaskTree(buildSessionTaskTree(items));
}

export function flattenActionableSessionTasks(
  roots: readonly SessionTaskTreeNode[],
): SessionTaskTreeNode[] {
  const result: SessionTaskTreeNode[] = [];
  const visit = (nodes: readonly SessionTaskTreeNode[]): void => {
    for (const node of nodes) {
      if (!node.isContainer) {
        result.push(node);
      }
      if (node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(roots);
  return result;
}

import crypto from 'node:crypto';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type {
  TodoItem,
  TodoScopeType,
  TodoStatus,
  TodoSummary,
  TodoTreeInput,
  TodoTreeNode,
} from '../domain/types.js';

const MAX_TODO_DEPTH = 8;
const VALID_TODO_STATUSES = new Set<TodoStatus>([
  'pending',
  'in_progress',
  'completed',
  'blocked',
  'cancelled',
]);

export interface TodoTreeSnapshot {
  readonly scopeType: TodoScopeType;
  readonly scopeId: string;
  readonly roots: readonly TodoTreeNode[];
  readonly flat: readonly TodoItem[];
  readonly summary: TodoSummary;
}

export interface UpsertTodoInput {
  readonly id?: string;
  readonly parentId?: string | null;
  readonly position?: number;
  readonly title?: string;
  readonly status?: TodoStatus;
  readonly note?: string | null;
  readonly ownerSubtaskKey?: string | null;
}

function assertValidStatus(status: string): TodoStatus {
  if (!VALID_TODO_STATUSES.has(status as TodoStatus)) {
    throw new Error(
      `Invalid todo status '${status}'. Expected one of: pending, in_progress, completed, blocked, cancelled.`,
    );
  }
  return status as TodoStatus;
}

function summarizeTodos(items: readonly TodoItem[]): TodoSummary {
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  let blocked = 0;
  let cancelled = 0;
  for (const item of items) {
    if (item.status === 'pending') pending += 1;
    else if (item.status === 'in_progress') inProgress += 1;
    else if (item.status === 'completed') completed += 1;
    else if (item.status === 'blocked') blocked += 1;
    else if (item.status === 'cancelled') cancelled += 1;
  }
  return {
    total: items.length,
    pending,
    inProgress,
    completed,
    blocked,
    cancelled,
  };
}

function buildTreeFromFlat(items: readonly TodoItem[]): TodoTreeNode[] {
  const byId = new Map<string, TodoItem>();
  const childrenMap = new Map<string | undefined, TodoItem[]>();
  for (const item of items) {
    byId.set(item.id, item);
  }
  for (const item of items) {
    const parentKey = item.parentId && byId.has(item.parentId) ? item.parentId : undefined;
    const list = childrenMap.get(parentKey) ?? [];
    list.push(item);
    childrenMap.set(parentKey, list);
  }

  const sortSiblings = (list: TodoItem[]): TodoItem[] =>
    [...list].sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));

  const buildNode = (item: TodoItem, depth: number, visited: Set<string>): TodoTreeNode => {
    if (visited.has(item.id) || depth > MAX_TODO_DEPTH) {
      return { ...item, depth, children: [] };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(item.id);
    const kids = sortSiblings(childrenMap.get(item.id) ?? []).map((child) =>
      buildNode(child, depth + 1, nextVisited),
    );
    return {
      ...item,
      depth,
      children: kids,
    };
  };

  return sortSiblings(childrenMap.get(undefined) ?? []).map((root) =>
    buildNode(root, 0, new Set<string>()),
  );
}

export function todoStatusIcon(status: TodoStatus): string {
  switch (status) {
    case 'completed':
      return '✓';
    case 'in_progress':
      return '▶';
    case 'blocked':
      return '✗';
    case 'cancelled':
      return '⊘';
    default:
      return '○';
  }
}

/**
 * Renders a multi-level Todo tree into plain indented lines with box-drawing connectors.
 */
export function formatTodoTreeLines(
  roots: readonly TodoTreeNode[],
  options?: {
    readonly collapsedIds?: ReadonlySet<string>;
    readonly maxLines?: number;
    readonly showIds?: boolean;
  },
): string[] {
  const out: string[] = [];
  const collapsed = options?.collapsedIds;
  const maxLines = options?.maxLines;
  const showIds = options?.showIds ?? false;

  const visit = (nodes: readonly TodoTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      if (maxLines !== undefined && out.length >= maxLines) return;
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      const isCollapsed = collapsed?.has(node.id) ?? false;
      const foldMark =
        node.children.length > 0 ? (isCollapsed ? `[+${node.children.length}] ` : '') : '';
      const ownerTag = node.ownerSubtaskKey ? ` [${node.ownerSubtaskKey}]` : '';
      const idTag = showIds ? ` (${node.id})` : '';
      const noteTag = node.note ? ` — ${node.note}` : '';
      out.push(
        `${prefix}${connector}${todoStatusIcon(node.status)} ${foldMark}${node.title}${ownerTag}${idTag}${noteTag}`,
      );
      if (node.children.length > 0 && !isCollapsed) {
        const nextPrefix = node.depth === 0 ? '  ' : `${prefix}${isLast ? '   ' : '│  '}`;
        visit(node.children, nextPrefix);
      }
    }
  };

  visit(roots, '');
  return out;
}

/**
 * Multi-level Task/Session Todo tree service (backing the built-in `todos` Agent plugin).
 */
export class TodoService {
  constructor(private readonly store: SqliteStore) {}

  private resolveScopedId(scopeType: TodoScopeType, scopeId: string, rawId: string): TodoItem | undefined {
    const trimmed = rawId.trim();
    if (!trimmed) return undefined;
    const direct = this.store.getTodoById(trimmed);
    if (direct && direct.scopeType === scopeType && direct.scopeId === scopeId) {
      return direct;
    }
    const prefixed = `${scopeId}:${trimmed}`;
    const scoped = this.store.getTodoById(prefixed);
    if (scoped && scoped.scopeType === scopeType && scoped.scopeId === scopeId) {
      return scoped;
    }
    return undefined;
  }

  private allocateNodeId(
    scopeType: TodoScopeType,
    scopeId: string,
    preferredId: string | undefined,
    usedInBatch: Set<string>,
  ): string {
    const clean = preferredId?.trim();
    if (clean) {
      const existing = this.store.getTodoById(clean);
      const collidesOtherScope =
        existing !== undefined && (existing.scopeType !== scopeType || existing.scopeId !== scopeId);
      const candidate = collidesOtherScope ? `${scopeId}:${clean}` : clean;
      if (!usedInBatch.has(candidate)) {
        usedInBatch.add(candidate);
        return candidate;
      }
      throw new Error(`Duplicate todo id '${clean}' in the same tree.`);
    }
    let generated = `todo_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    while (usedInBatch.has(generated)) {
      generated = `todo_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    }
    usedInBatch.add(generated);
    return generated;
  }

  getTree(scopeType: TodoScopeType, scopeId: string): TodoTreeSnapshot {
    const flat = this.store.listTodos(scopeType, scopeId);
    return {
      scopeType,
      scopeId,
      roots: buildTreeFromFlat(flat),
      flat,
      summary: summarizeTodos(flat),
    };
  }

  setTree(
    scopeType: TodoScopeType,
    scopeId: string,
    nodes: readonly TodoTreeInput[],
  ): TodoTreeSnapshot {
    const flattened: Array<{
      readonly id: string;
      readonly parentId?: string;
      readonly position: number;
      readonly title: string;
      readonly status: TodoStatus;
      readonly note?: string;
      readonly ownerSubtaskKey?: string;
    }> = [];
    const usedIds = new Set<string>();

    const walk = (list: readonly TodoTreeInput[], parentId: string | undefined, depth: number): void => {
      if (depth > MAX_TODO_DEPTH) {
        throw new Error(`Todo tree exceeds maximum nesting depth of ${MAX_TODO_DEPTH}.`);
      }
      list.forEach((node, idx) => {
        const title = node.title.trim();
        if (!title) {
          throw new Error('Every todo step must have a non-empty title.');
        }
        const status = node.status ? assertValidStatus(node.status) : 'pending';
        const id = this.allocateNodeId(scopeType, scopeId, node.id, usedIds);
        flattened.push({
          id,
          ...(parentId ? { parentId } : {}),
          position: idx,
          title,
          status,
          ...(node.note?.trim() ? { note: node.note.trim() } : {}),
          ...(node.ownerSubtaskKey?.trim()
            ? { ownerSubtaskKey: node.ownerSubtaskKey.trim().toUpperCase() }
            : {}),
        });
        if (node.children && node.children.length > 0) {
          walk(node.children, id, depth + 1);
        }
      });
    };

    walk(nodes, undefined, 0);
    this.store.replaceTodosForScope(scopeType, scopeId, flattened);
    return this.getTree(scopeType, scopeId);
  }

  upsertNode(scopeType: TodoScopeType, scopeId: string, input: UpsertTodoInput): TodoItem {
    const existing = input.id ? this.resolveScopedId(scopeType, scopeId, input.id) : undefined;
    const allInScope = this.store.listTodos(scopeType, scopeId);
    const byId = new Map(allInScope.map((t) => [t.id, t]));

    let resolvedParentId: string | null | undefined;
    if (input.parentId === null) {
      resolvedParentId = null;
    } else if (input.parentId !== undefined) {
      const parent = this.resolveScopedId(scopeType, scopeId, input.parentId);
      if (!parent) {
        throw new Error(`Parent todo '${input.parentId}' not found in current ${scopeType} scope.`);
      }
      if (existing && parent.id === existing.id) {
        throw new Error(`Todo '${existing.id}' cannot be its own parent.`);
      }
      // Walk ancestors to prevent cycles and check depth
      let cursor: TodoItem | undefined = parent;
      let depth = 1;
      while (cursor?.parentId) {
        if (existing && cursor.parentId === existing.id) {
          throw new Error(`Reparenting todo '${existing.id}' under '${parent.id}' creates a cycle.`);
        }
        cursor = byId.get(cursor.parentId);
        depth += 1;
        if (depth > MAX_TODO_DEPTH) {
          throw new Error(`Todo tree exceeds maximum nesting depth of ${MAX_TODO_DEPTH}.`);
        }
      }
      resolvedParentId = parent.id;
    }

    const status = input.status !== undefined ? assertValidStatus(input.status) : undefined;

    if (existing) {
      return this.store.updateTodo(existing.id, {
        ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        ...(input.title !== undefined ? { title: input.title.trim() || existing.title } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(input.note !== undefined ? { note: input.note === null ? null : input.note.trim() } : {}),
        ...(input.ownerSubtaskKey !== undefined
          ? {
              ownerSubtaskKey:
                input.ownerSubtaskKey === null ? null : input.ownerSubtaskKey.trim().toUpperCase(),
            }
          : {}),
      });
    }

    const title = input.title?.trim();
    if (!title) {
      throw new Error('Creating a new todo step requires a non-empty title.');
    }
    const id = this.allocateNodeId(scopeType, scopeId, input.id, new Set<string>());
    return this.store.createTodo({
      id,
      scopeType,
      scopeId,
      ...(typeof resolvedParentId === 'string' ? { parentId: resolvedParentId } : {}),
      ...(input.position !== undefined ? { position: input.position } : {}),
      title,
      status: status ?? 'pending',
      ...(input.note ? { note: input.note.trim() } : {}),
      ...(input.ownerSubtaskKey ? { ownerSubtaskKey: input.ownerSubtaskKey.trim().toUpperCase() } : {}),
    });
  }

  removeNode(scopeType: TodoScopeType, scopeId: string, id: string): boolean {
    const existing = this.resolveScopedId(scopeType, scopeId, id);
    if (!existing) return false;
    return this.store.deleteTodo(existing.id);
  }

  /**
   * Moves all todo steps from one scope (e.g. a session scope) into another (e.g. an auto-created task).
   */
  rebindScope(
    fromScopeType: TodoScopeType,
    fromScopeId: string,
    toScopeType: TodoScopeType,
    toScopeId: string,
  ): number {
    return this.store.rebindTodosScope(fromScopeType, fromScopeId, toScopeType, toScopeId);
  }
}

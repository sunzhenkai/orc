import crypto from 'node:crypto';
import type { HarnessEvent } from 'harnix';
import { z } from 'zod';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  LEASE_STALE_TTL_MS,
  WorkSessionLeaseConflictError,
  type SqliteStore,
} from '../adapters/storage/sqlite-store.js';
import {
  getRunnableSessionTasks,
  isSessionTaskBlockedByFailure,
  validateSessionTaskDag,
} from '../domain/dag.js';
import {
  detectEmptyOrInterruptedTurn,
  evaluateWorkSessionTransition,
  formatBinding,
  isAbortError,
  isSpecialistRoleId,
  normalizeSessionTaskStatus,
  parseBindingSpec,
  parseRoleAssignReference,
  type AgentBinding,
  type PermissionMode,
  type ReasoningEffort,
  type RoleDelegationRecord,
  type RunRecord,
  type SessionPlan,
  type SessionTask,
  type SessionTaskScopeType,
  type SessionTaskStatus,
  type SessionTaskSummary,
  type SessionTaskTreeInput,
  type SessionTaskTreeNode,
  type SpecialistRoleId,
  type StoredMessage,
  type WorkerEntry,
  type WorkSession,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { ChatService } from './chat-service.js';
import type { CheckpointService } from './checkpoint-service.js';
import type { DelegationService } from './delegation-service.js';
import type { RoleService } from './role-service.js';
import type { WorkSessionService } from './work-session-service.js';
import type { WorktreeService } from './worktree-service.js';

const MAX_TASK_DEPTH = 8;

const SplitTaskItemSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  acceptance: z.string().default(''),
  dependsOn: z.array(z.string()).default([]),
  recommendedRole: z.string().optional(),
  recommendedAgent: z.string().optional(),
});

const SplitPayloadSchema = z.array(SplitTaskItemSchema).min(1).max(16);

export interface SessionTaskTreeSnapshot {
  readonly scopeType: SessionTaskScopeType;
  readonly scopeId: string;
  readonly roots: readonly SessionTaskTreeNode[];
  readonly flat: readonly SessionTask[];
  readonly summary: SessionTaskSummary;
}

export interface UpsertSessionTaskInput {
  readonly id?: string;
  readonly key?: string;
  readonly parentId?: string | null;
  readonly position?: number;
  readonly title?: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly dependsOn?: readonly string[];
  readonly roleId?: SpecialistRoleId | null;
  readonly binding?: AgentBinding | null;
  readonly status?: SessionTaskStatus;
  readonly note?: string | null;
}

export interface ExecutableSessionTaskInput {
  readonly key?: string;
  readonly title: string;
  readonly objective?: string;
  readonly acceptance?: string;
  readonly dependsOn?: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly parentId?: string;
  readonly note?: string;
}

export interface TaskRunCallbacks {
  readonly onDirectStart?: (session: WorkSession) => void;
  readonly onDirectEvent?: (session: WorkSession, event: HarnessEvent) => void | Promise<void>;
  readonly onTaskStart?: (task: SessionTask, agentRef: string, model?: string) => void;
  readonly onTaskEvent?: (task: SessionTask, event: HarnessEvent) => void | Promise<void>;
  readonly onTaskFinish?: (task: SessionTask, warnings: readonly string[]) => void;
  readonly onTaskError?: (task: SessionTask, error: string) => void;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface RunSessionTasksOptions extends TaskRunCallbacks {
  readonly concurrency?: number;
  readonly continueOnError?: boolean;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly enterWaiting?: boolean;
  readonly leaseToken?: string;
  readonly signal?: AbortSignal;
}

export interface RunSessionTasksResult {
  readonly session: WorkSession;
  readonly tasks: readonly SessionTask[];
  readonly failedKeys: readonly string[];
  readonly directReply?: string;
  readonly directThinking?: string;
  readonly directUsage?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number; readonly turns?: number };
  readonly directAgentRef?: string;
  readonly directModel?: string;
  readonly directWarnings?: readonly string[];
  readonly directSummary?: string;
  readonly directArtifacts?: readonly string[];
  readonly directError?: string;
  readonly warnings?: readonly string[];
}

export interface WorkSessionOverview {
  readonly session: WorkSession;
  readonly activePlan?: SessionPlan;
  readonly plans: readonly SessionPlan[];
  readonly tasks: readonly SessionTask[];
  readonly tree: SessionTaskTreeSnapshot;
  readonly runs: readonly RunRecord[];
  readonly delegations: readonly RoleDelegationRecord[];
}

export interface SessionTaskServiceOptions {
  readonly instanceToken?: string;
  readonly staleLeaseTtlMs?: number;
  readonly worktrees?: WorktreeService;
}

function summarizeSessionTasks(items: readonly SessionTask[]): SessionTaskSummary {
  let pending = 0;
  let inProgress = 0;
  let waitingApproval = 0;
  let done = 0;
  let blocked = 0;
  let failed = 0;
  let cancelled = 0;
  let skipped = 0;
  for (const item of items) {
    switch (item.status) {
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
  return {
    total: items.length,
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

function buildTreeFromFlat(items: readonly SessionTask[]): SessionTaskTreeNode[] {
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

  const buildNode = (item: SessionTask, depth: number, visited: Set<string>): SessionTaskTreeNode => {
    if (visited.has(item.id) || depth > MAX_TASK_DEPTH) {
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

export function sessionTaskStatusIcon(status: SessionTaskStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'in_progress':
      return '▶';
    case 'waiting_approval':
      return '◷';
    case 'failed':
    case 'blocked':
      return '✗';
    case 'cancelled':
    case 'skipped':
      return '⊘';
    default:
      return '○';
  }
}

export function formatSessionTaskTreeLines(
  roots: readonly SessionTaskTreeNode[],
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

  const visit = (nodes: readonly SessionTaskTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      if (maxLines !== undefined && out.length >= maxLines) return;
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      const isCollapsed = collapsed?.has(node.id) ?? false;
      const foldMark =
        node.children.length > 0 ? (isCollapsed ? `[+${node.children.length}] ` : '') : '';
      const keyTag = node.key ? `[${node.key}] ` : '';
      const roleTag = node.roleId ? ` @${node.roleId}` : '';
      const workerTag = node.binding ? ` · ${formatBinding(node.binding)}` : '';
      const depsTag = node.dependsOn.length > 0 ? ` ←${node.dependsOn.join(',')}` : '';
      const idTag = showIds ? ` (${node.id})` : '';
      const noteTag = node.note ? ` — ${node.note}` : '';
      out.push(
        `${prefix}${connector}${sessionTaskStatusIcon(node.status)} ${foldMark}${keyTag}${node.title}${roleTag}${workerTag}${depsTag}${idTag}${noteTag}`,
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

function extractJsonArrayFromText(raw: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw);
  const candidate = fenced?.[1]?.trim() ?? raw.trim();
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start < 0 || end <= start) {
    throw new Error('Could not find a JSON array in agent output.');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
}

function extractSummaryFromOutput(text: string): string {
  const cleaned = text.replace(/\n\s*ARTIFACTS\s*:\s*[^\n]*$/imu, '').trim();
  const match = /^##\s*(?:Summary|总结|结果)\s*\n+([\s\S]*?)(?=\n##\s|$)/imu.exec(cleaned);
  const raw = (match?.[1] ?? cleaned).replace(/\n\s*ARTIFACTS\s*:\s*[^\n]*$/imu, '').trim();
  if (raw.length <= 500) return raw;
  return `${raw.slice(0, 497).trimEnd()}...`;
}

function isPlaceholderArtifact(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return !lower || lower === 'none' || lower === 'n/a' || lower === '无' || lower === '-' || lower === '(none)';
}

function extractArtifactsFromOutput(text: string): string[] {
  const artifacts = new Set<string>();
  const section = /^##\s*(?:Artifacts|Files|产出|改动文件)\s*\n+([\s\S]*?)(?=\n##\s|$)/imu.exec(text);
  if (section?.[1]) {
    for (const line of section[1].split(/\r?\n/u)) {
      const cleaned = line
        .replace(/^\s*[-*•]\s*/u, '')
        .replace(/`/gu, '')
        .trim();
      if (cleaned && cleaned.length < 180 && !isPlaceholderArtifact(cleaned)) {
        artifacts.add(cleaned);
      }
    }
  }
  const inline = /^\s*ARTIFACTS\s*:\s*(.+)$/imu.exec(text);
  if (inline?.[1]) {
    for (const part of inline[1].split(/[,，]/u)) {
      const cleaned = part.replace(/`/gu, '').trim();
      if (cleaned && cleaned.length < 180 && !isPlaceholderArtifact(cleaned)) {
        artifacts.add(cleaned);
      }
    }
  }
  return [...artifacts].slice(0, 20);
}

/**
 * Layer 3 (`SessionTask`) unified service:
 * - Default lightweight hierarchical checklist tree (8 levels deep) for `work_session` or `main` scopes
 * - Progressive on-demand upgrade to DAG-scheduled executable workers (`sessions(kind='task_worker')`)
 *   when tasks have `objective`/`roleId`/`binding` or when `runTask`/`runSessionTasks` is invoked.
 */
export class SessionTaskService {
  private readonly instanceToken: string;
  private readonly staleLeaseTtlMs: number;
  private readonly worktrees: WorktreeService | undefined;
  private checkpoints: CheckpointService | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly agents: AgentService,
    private readonly chat: ChatService,
    private readonly workSessions: WorkSessionService,
    private readonly roles?: RoleService,
    private readonly delegations?: DelegationService,
    options: SessionTaskServiceOptions = {},
  ) {
    this.instanceToken =
      options.instanceToken ?? `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    this.worktrees = options.worktrees;
  }

  setCheckpoints(checkpoints: CheckpointService): void {
    this.checkpoints = checkpoints;
  }

  // ---- Lightweight Hierarchical Tree API ----

  private resolveScopedTask(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    idOrKey: string,
  ): SessionTask | undefined {
    const trimmed = idOrKey.trim();
    if (!trimmed) return undefined;
    const byId = this.store.getSessionTaskById(trimmed);
    if (byId && byId.scopeType === scopeType && byId.scopeId === scopeId) return byId;
    const byKey = this.store.getSessionTaskByKey(scopeType, scopeId, trimmed);
    if (byKey) return byKey;
    const prefixed = this.store.getSessionTaskById(`${scopeId}:${trimmed}`);
    if (prefixed && prefixed.scopeType === scopeType && prefixed.scopeId === scopeId) {
      return prefixed;
    }
    return undefined;
  }

  private allocateTaskId(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    preferredId: string | undefined,
    usedInBatch: Set<string>,
  ): string {
    const clean = preferredId?.trim();
    if (clean) {
      const existing = this.store.getSessionTaskById(clean);
      const collidesOtherScope =
        existing !== undefined && (existing.scopeType !== scopeType || existing.scopeId !== scopeId);
      const candidate = collidesOtherScope ? `${scopeId}:${clean}` : clean;
      if (!usedInBatch.has(candidate)) {
        usedInBatch.add(candidate);
        return candidate;
      }
      throw new Error(`Duplicate task id '${clean}' in the same tree.`);
    }
    let generated = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    while (usedInBatch.has(generated)) {
      generated = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    }
    usedInBatch.add(generated);
    return generated;
  }

  getTree(scopeType: SessionTaskScopeType, scopeId: string): SessionTaskTreeSnapshot {
    const flat = this.store.listSessionTasks(scopeType, scopeId);
    return {
      scopeType,
      scopeId,
      roots: buildTreeFromFlat(flat),
      flat,
      summary: summarizeSessionTasks(flat),
    };
  }

  setTree(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    nodes: readonly SessionTaskTreeInput[],
  ): SessionTaskTreeSnapshot {
    const flattened: Array<{
      readonly id: string;
      readonly key?: string;
      readonly parentId?: string;
      readonly position: number;
      readonly title: string;
      readonly objective?: string;
      readonly acceptance?: string;
      readonly dependsOn?: readonly string[];
      readonly roleId?: SpecialistRoleId;
      readonly binding?: AgentBinding;
      readonly status: SessionTaskStatus;
      readonly note?: string;
    }> = [];
    const usedIds = new Set<string>();

    const walk = (
      list: readonly SessionTaskTreeInput[],
      parentId: string | undefined,
      depth: number,
    ): void => {
      if (depth > MAX_TASK_DEPTH) {
        throw new Error(`Task tree exceeds maximum nesting depth of ${MAX_TASK_DEPTH}.`);
      }
      list.forEach((node, idx) => {
        const title = node.title.trim();
        if (!title) throw new Error('Every task must have a non-empty title.');
        const status = node.status ? normalizeSessionTaskStatus(node.status) : 'pending';
        const id = this.allocateTaskId(scopeType, scopeId, node.id, usedIds);
        flattened.push({
          id,
          ...(node.key?.trim() ? { key: node.key.trim().toUpperCase() } : {}),
          ...(parentId ? { parentId } : {}),
          position: idx,
          title,
          ...(node.objective?.trim() ? { objective: node.objective.trim() } : {}),
          ...(node.acceptance?.trim() ? { acceptance: node.acceptance.trim() } : {}),
          ...(node.dependsOn && node.dependsOn.length > 0 ? { dependsOn: node.dependsOn } : {}),
          ...(node.roleId ? { roleId: node.roleId } : {}),
          ...(node.binding ? { binding: node.binding } : {}),
          status,
          ...(node.note?.trim() ? { note: node.note.trim() } : {}),
        });
        if (node.children && node.children.length > 0) {
          walk(node.children, id, depth + 1);
        }
      });
    };

    walk(nodes, undefined, 0);
    this.store.replaceSessionTasksForScope(scopeType, scopeId, flattened);
    return this.getTree(scopeType, scopeId);
  }

  upsertTask(
    scopeType: SessionTaskScopeType,
    scopeId: string,
    input: UpsertSessionTaskInput,
  ): SessionTask {
    const existing = input.id
      ? this.resolveScopedTask(scopeType, scopeId, input.id)
      : input.key
        ? this.resolveScopedTask(scopeType, scopeId, input.key)
        : undefined;
    const allInScope = this.store.listSessionTasks(scopeType, scopeId);
    const byId = new Map(allInScope.map((t) => [t.id, t]));

    let resolvedParentId: string | null | undefined;
    if (input.parentId === null) {
      resolvedParentId = null;
    } else if (input.parentId !== undefined) {
      const parent = this.resolveScopedTask(scopeType, scopeId, input.parentId);
      if (!parent) {
        throw new Error(`Parent task '${input.parentId}' not found in current ${scopeType} scope.`);
      }
      if (existing && parent.id === existing.id) {
        throw new Error(`Task '${existing.id}' cannot be its own parent.`);
      }
      let cursor: SessionTask | undefined = parent;
      let depth = 1;
      while (cursor?.parentId) {
        if (existing && cursor.parentId === existing.id) {
          throw new Error(`Reparenting task '${existing.id}' under '${parent.id}' creates a cycle.`);
        }
        cursor = byId.get(cursor.parentId);
        depth += 1;
        if (depth > MAX_TASK_DEPTH) {
          throw new Error(`Task tree exceeds maximum nesting depth of ${MAX_TASK_DEPTH}.`);
        }
      }
      resolvedParentId = parent.id;
    }

    const status =
      input.status !== undefined ? normalizeSessionTaskStatus(input.status) : undefined;

    if (existing) {
      return this.store.updateSessionTask(existing.id, {
        ...(input.key !== undefined ? { key: input.key.trim().toUpperCase() || null } : {}),
        ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        ...(input.title !== undefined ? { title: input.title.trim() || existing.title } : {}),
        ...(input.objective !== undefined ? { objective: input.objective.trim() } : {}),
        ...(input.acceptance !== undefined ? { acceptance: input.acceptance.trim() } : {}),
        ...(input.dependsOn !== undefined
          ? { dependsOn: input.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean) }
          : {}),
        ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
        ...(input.binding !== undefined ? { binding: input.binding } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(input.note !== undefined ? { note: input.note === null ? null : input.note.trim() } : {}),
      });
    }

    const title = input.title?.trim();
    if (!title) throw new Error('Creating a new task requires a non-empty title.');
    const id = this.allocateTaskId(scopeType, scopeId, input.id, new Set<string>());
    return this.store.createSessionTask({
      id,
      scopeType,
      scopeId,
      ...(input.key?.trim() ? { key: input.key.trim().toUpperCase() } : {}),
      ...(typeof resolvedParentId === 'string' ? { parentId: resolvedParentId } : {}),
      ...(input.position !== undefined ? { position: input.position } : {}),
      title,
      ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
      ...(input.acceptance?.trim() ? { acceptance: input.acceptance.trim() } : {}),
      ...(input.dependsOn && input.dependsOn.length > 0
        ? { dependsOn: input.dependsOn.map((d) => d.trim().toUpperCase()).filter(Boolean) }
        : {}),
      ...(input.roleId ? { roleId: input.roleId } : {}),
      ...(input.binding ? { binding: input.binding } : {}),
      status: status ?? 'pending',
      ...(input.note ? { note: input.note.trim() } : {}),
    });
  }

  removeTask(scopeType: SessionTaskScopeType, scopeId: string, idOrKey: string): boolean {
    const existing = this.resolveScopedTask(scopeType, scopeId, idOrKey);
    if (!existing) return false;
    return this.store.deleteSessionTask(existing.id);
  }

  rebindScope(
    fromScopeType: SessionTaskScopeType,
    fromScopeId: string,
    toScopeType: SessionTaskScopeType,
    toScopeId: string,
  ): number {
    return this.store.rebindSessionTasksScope(fromScopeType, fromScopeId, toScopeType, toScopeId);
  }

  // ---- WorkSession Overview, Logs & Executable Worker API ----

  getOverview(sessionRef: string): WorkSessionOverview {
    const session = this.workSessions.getWorkSession(sessionRef);
    const activePlan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const plans = this.store.listSessionPlans(session.id);
    const tree = this.getTree('work_session', session.id);
    const runs = this.store.listRuns({ workSessionId: session.id, limit: 50 });
    const delegations = this.store.listRoleDelegations({ workSessionId: session.id, limit: 50 });
    return {
      session,
      ...(activePlan ? { activePlan } : {}),
      plans,
      tasks: tree.flat,
      tree,
      runs,
      delegations,
    };
  }

  getLogs(
    sessionRef: string,
    taskRef?: string,
  ): {
    readonly session: WorkSession;
    readonly task?: SessionTask;
    readonly messages: readonly StoredMessage[];
    readonly runs: readonly RunRecord[];
  } {
    const session = this.workSessions.getWorkSession(sessionRef);
    if (taskRef) {
      const task = this.resolveScopedTask('work_session', session.id, taskRef);
      if (!task) {
        throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
      }
      return {
        session,
        task,
        messages: task.workerSessionId ? this.store.listMessages(task.workerSessionId) : [],
        runs: this.store.listRuns({ sessionTaskId: task.id, limit: 30 }),
      };
    }
    return {
      session,
      messages: this.store.listMessages(session.transcriptSessionId),
      runs: this.store.listRuns({ workSessionId: session.id, limit: 30 }),
    };
  }

  listTasks(sessionRef: string): SessionTask[] {
    const session = this.workSessions.getWorkSession(sessionRef);
    return this.store.listSessionTasks('work_session', session.id);
  }

  private allocateNextTaskKey(existing: readonly SessionTask[]): string {
    let maxNum = 0;
    for (const item of existing) {
      const m = /^T(\d+)$/iu.exec(item.key ?? '');
      if (m?.[1]) {
        const n = Number.parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > maxNum) maxNum = n;
      }
    }
    return `T${maxNum + 1}`;
  }

  addExecutableTask(sessionRef: string, input: ExecutableSessionTaskInput): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const existing = this.store.listSessionTasks('work_session', session.id);
    const key = (input.key?.trim() || this.allocateNextTaskKey(existing)).toUpperCase();
    const dependsOn = (input.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean);

    const candidate = [
      ...existing
        .filter((t) => Boolean(t.key))
        .map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      { key, dependsOn },
    ];
    const check = validateSessionTaskDag(candidate);
    if (!check.valid) {
      throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
    }

    const created = this.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: session.id,
      key,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      position: existing.length,
      title: input.title.trim(),
      objective: (input.objective ?? input.title).trim(),
      acceptance: (input.acceptance ?? '').trim(),
      dependsOn,
      ...(input.roleId ? { roleId: input.roleId } : {}),
      ...(input.binding ? { binding: input.binding } : {}),
      ...(input.note ? { note: input.note.trim() } : {}),
      status: 'pending',
    });
    return this.ensureWorkerSession(session, created);
  }

  replaceExecutableTasks(
    sessionRef: string,
    inputs: readonly ExecutableSessionTaskInput[],
    options?: { readonly force?: boolean },
  ): SessionTask[] {
    const session = this.workSessions.getWorkSession(sessionRef);
    const existing = this.store.listSessionTasks('work_session', session.id);
    if (!options?.force && existing.some((t) => t.status === 'done')) {
      throw new Error(
        `Session '${session.code}' already has completed tasks. Pass force=true to replace them.`,
      );
    }
    const normalized = inputs.map((item, idx) => ({
      key: (item.key?.trim() || `T${idx + 1}`).toUpperCase(),
      title: item.title.trim(),
      objective: (item.objective ?? item.title).trim(),
      acceptance: (item.acceptance ?? '').trim(),
      dependsOn: (item.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean),
      ...(item.roleId ? { roleId: item.roleId } : {}),
      ...(item.binding ? { binding: item.binding } : {}),
      ...(item.note ? { note: item.note.trim() } : {}),
    }));
    const check = validateSessionTaskDag(
      normalized.map((n) => ({ key: n.key, dependsOn: n.dependsOn })),
    );
    if (!check.valid) {
      throw new Error(`Invalid task DAG: ${check.errors.join('; ')}`);
    }

    this.store.deleteSessionTasksForScope('work_session', session.id);
    const created: SessionTask[] = [];
    normalized.forEach((item, idx) => {
      created.push(
        this.store.createSessionTask({
          scopeType: 'work_session',
          scopeId: session.id,
          key: item.key,
          position: idx,
          title: item.title,
          objective: item.objective,
          acceptance: item.acceptance,
          dependsOn: item.dependsOn,
          ...(item.roleId ? { roleId: item.roleId } : {}),
          ...(item.binding ? { binding: item.binding } : {}),
          ...(item.note ? { note: item.note } : {}),
          status: 'pending',
        }),
      );
    });
    return created;
  }

  async splitSessionWithAgent(
    sessionRef: string,
    options?: {
      readonly overrideBinding?: AgentBinding;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
    },
  ): Promise<{ readonly tasks: readonly SessionTask[]; readonly warnings: readonly string[] }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const plan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const sourceDoc = plan ? plan.markdown : session.goal;

    const prompt = [
      `Decompose session ${session.code} (${session.title}) into 2 to 6 concrete, executable tasks forming a DAG.`,
      'Return ONLY a valid JSON array inside a ```json code block, where each item has:',
      '- "key": short unique id like "T1", "T2", "T3"',
      '- "title": short imperative title',
      '- "objective": detailed executable instruction for the assigned worker agent',
      '- "acceptance": concrete checkable completion criteria',
      '- "dependsOn": array of upstream task keys (e.g. [] or ["T1"])',
      '',
      plan ? `Plan v${plan.version}:` : 'Goal:',
      sourceDoc,
    ].join('\n');

    const res = await this.chat.sendMessage({
      sessionId: session.transcriptSessionId,
      workSessionId: session.id,
      sessionCode: session.code,
      input: prompt,
      ...(options?.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      permissionMode: 'readonly',
      disableOutputMode: true,
      ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.onEvent ? { onEvent: options.onEvent } : {}),
    });

    const rawJson = extractJsonArrayFromText(res.reply.content);
    const parsed = SplitPayloadSchema.parse(rawJson);

    const inputs: ExecutableSessionTaskInput[] = parsed.map((item) => {
      let roleId: SpecialistRoleId | undefined;
      if (item.recommendedRole) {
        const cleanRole = item.recommendedRole.trim().toLowerCase().replace(/^@/u, '');
        if (isSpecialistRoleId(cleanRole)) roleId = cleanRole;
      }
      let binding: AgentBinding | undefined;
      if (item.recommendedAgent) {
        const parsedRole = parseRoleAssignReference(item.recommendedAgent);
        if (parsedRole) {
          roleId = parsedRole;
        } else {
          try {
            binding = parseBindingSpec(item.recommendedAgent);
          } catch {
            binding = undefined;
          }
        }
      }
      return {
        key: item.key,
        title: item.title,
        objective: item.objective,
        acceptance: item.acceptance,
        dependsOn: item.dependsOn,
        ...(roleId ? { roleId } : {}),
        ...(binding ? { binding } : {}),
      };
    });

    const tasks = this.replaceExecutableTasks(session.id, inputs);
    return { tasks, warnings: res.warnings };
  }

  assignTaskWorker(
    sessionRef: string,
    taskRef: string,
    binding: AgentBinding | null,
    options?: { readonly roleId?: SpecialistRoleId | null },
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    if (binding) {
      this.agents.resolveBinding({ domain, subtaskBinding: binding });
    }
    return this.store.updateSessionTask(task.id, {
      binding,
      ...(options?.roleId !== undefined ? { roleId: options.roleId } : {}),
    });
  }

  assignTaskRole(
    sessionRef: string,
    taskRef: string,
    roleId: SpecialistRoleId | null,
  ): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    if (roleId && this.roles) {
      this.roles.resolveRoleExecution(roleId, {
        domain,
        callerPermissionMode: session.permissionMode ?? 'ask',
      });
    }
    return this.store.updateSessionTask(task.id, { roleId });
  }

  private ensureWorkerSession(session: WorkSession, task: SessionTask): SessionTask {
    if (task.workerSessionId && this.store.getSession(task.workerSessionId)) {
      return task;
    }
    const label = task.key ? `[${session.code}:${task.key}] ${task.title}` : `[${session.code}] ${task.title}`;
    const workerSession = this.store.createSession({
      domainId: session.domainId,
      kind: 'task_worker',
      workSessionId: session.id,
      sessionTaskId: task.id,
      title: label,
      ...(task.binding ? { binding: task.binding } : {}),
      cwd: session.cwd,
    });
    return this.store.updateSessionTask(task.id, { workerSessionId: workerSession.id });
  }

  private buildWorkerBrief(
    session: WorkSession,
    plan: SessionPlan | undefined,
    task: SessionTask,
    allTasks: readonly SessionTask[],
  ): string {
    const byKey = new Map(allTasks.filter((t) => t.key).map((t) => [t.key!, t]));
    const lines: string[] = [
      `# Task Execution Brief: ${session.code}${task.key ? ` · ${task.key}` : ''} — ${task.title}`,
      `Working Directory: ${session.cwd}`,
      ...(session.worktree?.status === 'active'
        ? [
            `Isolated Git Worktree: ${session.worktree.worktreePath} (branch: ${session.worktree.branch}, base: ${session.worktree.baseBranch})`,
          ]
        : []),
      '',
      '## Objective',
      task.objective || task.title,
    ];
    if (task.acceptance) {
      lines.push('', '## Acceptance Criteria', task.acceptance);
    }
    if (task.dependsOn.length > 0) {
      const upstreamLines: string[] = [];
      for (const depKey of task.dependsOn) {
        const up = byKey.get(depKey);
        if (!up) continue;
        upstreamLines.push(
          `- [${up.key}] ${up.title} (${up.status})${up.summary ? `: ${up.summary}` : ''}${up.artifacts.length > 0 ? ` | artifacts: ${up.artifacts.join(', ')}` : ''}`,
        );
      }
      if (upstreamLines.length > 0) {
        lines.push('', '## Upstream Results', ...upstreamLines);
      }
    }
    if (plan) {
      lines.push('', `## Session Plan (v${plan.version})`, plan.markdown.slice(0, 2000));
    }
    lines.push(
      '',
      '## Output Format',
      'End your response with:',
      '## Summary',
      '(Concise summary of changes and verification results)',
      '## Artifacts',
      '- path/to/changed-file',
    );
    return lines.join('\n');
  }

  async runTask(
    sessionRef: string,
    taskRef: string,
    options: {
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
    } = {},
  ): Promise<{ readonly task: SessionTask; readonly warnings: readonly string[] }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const found = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!found) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const task = this.ensureWorkerSession(session, found);

    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const plan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const effectivePermissionMode = this.workSessions.resolvePermissionMode(
      session.id,
      options.permissionMode,
    );

    const roleResolution =
      task.roleId && this.roles
        ? this.roles.resolveRoleExecution(task.roleId, {
            domain,
            callerPermissionMode: effectivePermissionMode,
            ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
            ...(task.binding ? { overrideBinding: task.binding } : {}),
          })
        : undefined;

    const resolved =
      roleResolution ??
      this.agents.resolveBinding({
        domain,
        ...(task.binding ? { subtaskBinding: task.binding } : {}),
        permissionModeOverride: effectivePermissionMode,
      });

    const started = this.store.updateSessionTask(task.id, {
      status: 'in_progress',
      attempts: task.attempts + 1,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    });

    options.callbacks?.onTaskStart?.(started, resolved.agentRef, resolved.binding.model);
    const brief = this.buildWorkerBrief(session, plan, started, allTasks);

    try {
      const result = await this.chat.sendMessage({
        sessionId: started.workerSessionId!,
        workSessionId: session.id,
        sessionCode: session.code,
        ...(started.key ? { taskKey: started.key } : {}),
        agentMode: 'task_worker',
        input: brief,
        overrideBinding: resolved.binding,
        disableOutputMode: true,
        ...(resolved.binding.permissionMode
          ? { permissionMode: resolved.binding.permissionMode }
          : {}),
        ...(roleResolution
          ? {
              reasoningEffort: roleResolution.effectiveReasoningEffort,
              systemPromptOverride: roleResolution.roleSystemPrompt,
            }
          : resolved.binding.reasoningEffort
            ? { reasoningEffort: resolved.binding.reasoningEffort }
            : options.reasoningEffort
              ? { reasoningEffort: options.reasoningEffort }
              : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.callbacks?.onTaskEvent
          ? {
              onEvent: async (ev) => {
                await options.callbacks?.onTaskEvent?.(started, ev);
              },
            }
          : {}),
        ...(options.callbacks?.onAskPermission
          ? {
              onAskPermission: async (req, kind) => {
                this.store.updateSessionTask(started.id, { status: 'waiting_approval' });
                try {
                  return await options.callbacks!.onAskPermission!(req, kind);
                } finally {
                  const cur = this.store.getSessionTaskById(started.id);
                  if (cur && cur.status === 'waiting_approval') {
                    this.store.updateSessionTask(started.id, { status: 'in_progress' });
                  }
                }
              },
            }
          : {}),
      });

      if (options.signal?.aborted) {
        const cur = this.store.getSessionTaskById(started.id);
        if (cur) {
          this.store.updateSessionTask(started.id, {
            status: 'pending',
            error: null,
            finishedAt: null,
          });
        }
        throw new Error('Task execution aborted by caller');
      }

      const emptyOrInterrupted = detectEmptyOrInterruptedTurn({
        ...(result.stopReason ? { stopReason: result.stopReason } : {}),
        replyContent: result.reply.content,
        ...(result.deniedPermissions ? { deniedPermissions: result.deniedPermissions } : {}),
      });
      if (emptyOrInterrupted) {
        const failed = this.store.updateSessionTask(started.id, {
          status: 'failed',
          error: emptyOrInterrupted.reason,
          finishedAt: new Date().toISOString(),
        });
        options.callbacks?.onTaskError?.(failed, emptyOrInterrupted.reason);
        throw new Error(emptyOrInterrupted.reason);
      }

      const summary = extractSummaryFromOutput(result.reply.content);
      const artifacts = extractArtifactsFromOutput(result.reply.content);
      const completed = this.store.updateSessionTask(started.id, {
        status: 'done',
        summary,
        artifacts,
        finishedAt: new Date().toISOString(),
      });
      options.callbacks?.onTaskFinish?.(completed, result.warnings);
      return { task: completed, warnings: result.warnings };
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        const cur = this.store.getSessionTaskById(started.id);
        if (cur && (cur.status === 'in_progress' || cur.status === 'waiting_approval')) {
          this.store.updateSessionTask(started.id, {
            status: 'pending',
            error: null,
            finishedAt: null,
          });
        }
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const cur = this.store.getSessionTaskById(started.id);
      if (cur && cur.status !== 'failed') {
        const failed = this.store.updateSessionTask(started.id, {
          status: 'failed',
          error: message,
          finishedAt: new Date().toISOString(),
        });
        options.callbacks?.onTaskError?.(failed, message);
      }
      throw err;
    }
  }

  private acquireExclusiveLease(
    session: WorkSession,
    externalLeaseToken?: string,
  ): { readonly release: () => void } {
    if (externalLeaseToken) return { release: () => {} };
    const token = `${this.instanceToken}:${crypto.randomUUID().slice(0, 8)}`;
    const res = this.store.acquireWorkSessionLease(
      session.id,
      process.pid,
      token,
      this.staleLeaseTtlMs,
    );
    if (!res.acquired) {
      throw new WorkSessionLeaseConflictError({
        workSessionId: session.id,
        sessionCode: session.code,
        ...(res.holderPid !== undefined ? { holderPid: res.holderPid } : {}),
        ...(res.holderToken ? { holderToken: res.holderToken } : {}),
        ...(res.heartbeatAt ? { heartbeatAt: res.heartbeatAt } : {}),
      });
    }
    const timer = setInterval(() => {
      try {
        this.store.heartbeatWorkSessionLease(session.id, token);
      } catch {
        // Ignore transient SQLite error during shutdown
      }
    }, LEASE_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    return {
      release: () => {
        clearInterval(timer);
        try {
          this.store.releaseWorkSessionLease(session.id, token);
        } catch {
          // Ignore shutdown release errors
        }
      },
    };
  }

  private async runDirectSession(
    session: WorkSession,
    options: RunSessionTasksOptions,
  ): Promise<RunSessionTasksResult> {
    const active =
      session.status === 'active'
        ? session
        : this.workSessions.transitionWorkSession(session.id, 'active', {
            reason: 'Direct session execution started',
            actor: 'agent',
          }).session;
    options.onDirectStart?.(active);

    const plan = this.store.getSessionPlan(active.id, active.activePlanVersion ?? undefined);
    const briefLines = [
      `# Direct Work Session Execution: ${active.code} — ${active.title}`,
      `Working Directory: ${active.cwd}`,
      ...(active.worktree?.status === 'active'
        ? [
            `Isolated Git Worktree: ${active.worktree.worktreePath} (branch: ${active.worktree.branch}, base: ${active.worktree.baseBranch})`,
          ]
        : []),
      '',
      '## Goal',
      active.goal,
      ...(plan ? ['', `## Plan v${plan.version}`, plan.markdown] : []),
    ];

    try {
      const res = await this.chat.sendMessage({
        sessionId: active.transcriptSessionId,
        workSessionId: active.id,
        sessionCode: active.code,
        input: briefLines.join('\n'),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onDirectEvent
          ? {
              onEvent: async (ev) => {
                await options.onDirectEvent?.(active, ev);
              },
            }
          : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      });

      const empty = detectEmptyOrInterruptedTurn({
        ...(res.stopReason ? { stopReason: res.stopReason } : {}),
        replyContent: res.reply.content,
        ...(res.deniedPermissions ? { deniedPermissions: res.deniedPermissions } : {}),
      });
      if (empty) {
        const failed = this.workSessions.transitionWorkSession(active.id, 'failed', {
          reason: empty.reason,
          actor: 'system',
        }).session;
        return {
          session: failed,
          tasks: this.store.listSessionTasks('work_session', active.id),
          failedKeys: [],
          directError: empty.reason,
          warnings: res.warnings,
        };
      }

      const summary = extractSummaryFromOutput(res.reply.content);
      const artifacts = extractArtifactsFromOutput(res.reply.content);
      const finalSession = options.enterWaiting
        ? this.workSessions.transitionWorkSession(active.id, 'waiting', {
            verificationSummary: summary,
            reason: 'Direct execution finished; awaiting confirmation',
            actor: 'agent',
          }).session
        : this.workSessions.completeWorkSession(active.id, {
            verificationSummary: summary,
            reason: 'Direct execution completed',
            actor: 'agent',
          });
      return {
        session: finalSession,
        tasks: this.store.listSessionTasks('work_session', active.id),
        failedKeys: [],
        directReply: res.reply.content,
        ...(res.reply.thinking ? { directThinking: res.reply.thinking } : {}),
        directUsage: res.usage,
        directAgentRef: res.agentRef,
        ...(res.model ? { directModel: res.model } : {}),
        directWarnings: res.warnings,
        directSummary: summary,
        directArtifacts: artifacts,
        warnings: res.warnings,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const target: WorkSession['status'] = isAbortError(err, options.signal) ? 'paused' : 'failed';
      const updated = this.workSessions.transitionWorkSession(active.id, target, {
        reason: message,
        actor: 'system',
      }).session;
      return {
        session: updated,
        tasks: this.store.listSessionTasks('work_session', active.id),
        failedKeys: [],
        directError: message,
      };
    }
  }

  async runSessionTasks(
    sessionRef: string,
    options: RunSessionTasksOptions = {},
  ): Promise<RunSessionTasksResult> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const gate = evaluateWorkSessionTransition(
      session,
      'active',
      this.workSessions.buildTransitionContext(session.id),
    );
    if (!gate.allowed) {
      throw new Error(`Cannot run session '${session.code}': ${gate.reason}`);
    }

    const lease = this.acquireExclusiveLease(session, options.leaseToken);
    try {
      let currentSession = session;
      if (this.worktrees && !currentSession.worktree) {
        const wtRes = await this.worktrees
          .ensureSessionWorktree(currentSession.id)
          .catch(() => undefined);
        if (wtRes?.session) currentSession = wtRes.session;
      }

      const effectivePermissionMode = this.workSessions.resolvePermissionMode(
        currentSession.id,
        options.permissionMode,
      );
      const effectiveOptions: RunSessionTasksOptions = {
        ...options,
        permissionMode: effectivePermissionMode,
      };

      const allTasks = this.store.listSessionTasks('work_session', currentSession.id);
      const executableTasks = allTasks.filter(
        (t) => Boolean(t.key || t.objective.trim() || t.roleId || t.binding),
      );
      if (executableTasks.length === 0) {
        return this.runDirectSession(currentSession, effectiveOptions);
      }

      // Ensure every executable task has a unique key for DAG validation
      const keyedTasks: SessionTask[] = [];
      let autoSeq = 1;
      const usedKeys = new Set(executableTasks.map((t) => t.key).filter(Boolean) as string[]);
      for (const item of executableTasks) {
        if (item.key) {
          keyedTasks.push(item);
        } else {
          while (usedKeys.has(`T${autoSeq}`)) autoSeq += 1;
          const k = `T${autoSeq++}`;
          usedKeys.add(k);
          keyedTasks.push(this.store.updateSessionTask(item.id, { key: k }));
        }
      }

      const dagCheck = validateSessionTaskDag(
        keyedTasks.map((t) => ({ key: t.key!, dependsOn: t.dependsOn })),
      );
      if (!dagCheck.valid) {
        throw new Error(`Invalid task DAG: ${dagCheck.errors.join('; ')}`);
      }

      const concurrency = Math.max(1, options.concurrency ?? 2);
      const continueOnError = options.continueOnError ?? false;
      if (currentSession.status !== 'active') {
        currentSession = this.workSessions.transitionWorkSession(currentSession.id, 'active', {
          reason: `Task DAG execution started (${keyedTasks.length} task(s))`,
          actor: 'agent',
        }).session;
      }

      const failedKeys: string[] = [];

      while (true) {
        if (options.signal?.aborted) {
          this.workSessions.transitionWorkSession(currentSession.id, 'paused', {
            reason: 'Task DAG execution interrupted by signal',
            actor: 'system',
          });
          break;
        }

        const current = this.store
          .listSessionTasks('work_session', currentSession.id)
          .filter((t) => Boolean(t.key));
        const runnable = getRunnableSessionTasks(current).filter(
          (t) => !isSessionTaskBlockedByFailure(t, current),
        );
        if (runnable.length === 0) break;

        const batch = runnable.slice(0, concurrency);
        const results = await Promise.allSettled(
          batch.map((t) =>
            this.runTask(currentSession.id, t.key ?? t.id, {
              permissionMode: effectivePermissionMode,
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              ...(options.signal ? { signal: options.signal } : {}),
              callbacks: options,
            }),
          ),
        );

        let batchHadFailure = false;
        results.forEach((res, idx) => {
          if (res.status === 'rejected') {
            if (isAbortError(res.reason, options.signal)) return;
            batchHadFailure = true;
            failedKeys.push(batch[idx]!.key ?? batch[idx]!.id);
          }
        });

        if (options.signal?.aborted) break;
        if (batchHadFailure && !continueOnError) break;
      }

      if (!this.store.getWorkSessionById(currentSession.id)) {
        return { session: currentSession, tasks: [], failedKeys };
      }

      const finalTasks = this.store
        .listSessionTasks('work_session', currentSession.id)
        .filter((t) => Boolean(t.key));
      const allDone = finalTasks.every((t) => t.status === 'done' || t.status === 'skipped');
      const anyFailed = finalTasks.some((t) => t.status === 'failed');
      const doneCount = finalTasks.filter(
        (t) => t.status === 'done' || t.status === 'skipped',
      ).length;

      let updatedSession: WorkSession;
      if (options.signal?.aborted) {
        updatedSession = this.workSessions.transitionWorkSession(currentSession.id, 'paused', {
          reason: 'Task DAG paused after abort signal',
          actor: 'system',
        }).session;
      } else if (allDone) {
        const verificationSummary = `All ${doneCount}/${finalTasks.length} task(s) completed cleanly.`;
        updatedSession = options.enterWaiting
          ? this.workSessions.transitionWorkSession(currentSession.id, 'waiting', {
              verificationSummary,
              reason: 'All tasks completed; awaiting verification',
              actor: 'agent',
            }).session
          : this.workSessions.completeWorkSession(currentSession.id, {
              verificationSummary,
              reason: 'All DAG tasks completed and verified',
              actor: 'agent',
            });
      } else if (anyFailed) {
        const allFailedKeys =
          failedKeys.length > 0
            ? failedKeys
            : finalTasks.filter((t) => t.status === 'failed').map((t) => t.key ?? t.id);
        updatedSession = this.workSessions.transitionWorkSession(currentSession.id, 'failed', {
          reason: `Task(s) failed: ${allFailedKeys.join(', ')}`,
          actor: 'system',
        }).session;
      } else {
        updatedSession = this.workSessions.transitionWorkSession(currentSession.id, 'paused', {
          reason: `Task DAG paused with ${doneCount}/${finalTasks.length} task(s) done`,
          actor: 'system',
        }).session;
      }

      if (this.checkpoints) {
        const latest = this.store.getLatestSessionCheckpoint(currentSession.id);
        const nextAction =
          updatedSession.status === 'done'
            ? 'All tasks done; summarize delivery.'
            : updatedSession.status === 'waiting'
              ? 'Verify acceptance criteria and complete session.'
              : updatedSession.status === 'failed'
                ? `Inspect failed task(s): ${failedKeys.join(', ')} and retry or reassign worker.`
                : 'Resume remaining tasks from breakpoint.';
        this.checkpoints.saveCheckpoint(currentSession.id, {
          stage: updatedSession.status,
          ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
          ...(latest?.criterion ? { criterion: latest.criterion } : {}),
          decisions: latest?.decisions ?? [],
          blockers: failedKeys.map((k) => {
            const t = finalTasks.find((item) => item.key === k || item.id === k);
            return `[${k}] ${t?.error ?? 'failed'}`;
          }),
          nextAction,
          contextSummary: `Task DAG finished (${updatedSession.status}): ${doneCount}/${finalTasks.length} task(s) done.`,
        });
      }

      return {
        session: updatedSession,
        tasks: this.store.listSessionTasks('work_session', currentSession.id),
        failedKeys,
      };
    } finally {
      lease.release();
    }
  }

  async retryTask(
    sessionRef: string,
    taskRef: string,
    options?: {
      readonly newBinding?: AgentBinding;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly callbacks?: TaskRunCallbacks;
    },
  ): Promise<{ readonly task: SessionTask; readonly warnings: readonly string[] }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    this.store.updateSessionTask(task.id, {
      status: 'pending',
      error: null,
      finishedAt: null,
      ...(options?.newBinding ? { binding: options.newBinding } : {}),
    });
    const res = await this.runTask(session.id, task.id, options);
    const freshSession = this.store.getWorkSessionById(session.id);
    if (freshSession && freshSession.status === 'failed' && res.task.status === 'done') {
      const all = this.store.listSessionTasks('work_session', session.id);
      const executable = all.filter((t) => Boolean(t.key || t.objective.trim() || t.roleId || t.binding));
      const hasFailed = executable.some((t) => t.status === 'failed');
      if (!hasFailed) {
        const allDone =
          executable.length > 0 && executable.every((t) => t.status === 'done' || t.status === 'skipped');
        if (allDone) {
          const summary = executable
            .map((t) => `${t.key ?? t.id}: ${t.summary || 'done'}`)
            .join('; ')
            .slice(0, 500);
          if (freshSession.status === 'failed') {
            this.workSessions.transitionWorkSession(session.id, 'active', {
              reason: `Task ${res.task.key ?? res.task.id} retry succeeded`,
              actor: 'system',
            });
          }
          const latestWs = this.store.getWorkSessionById(session.id) ?? freshSession;
          if (latestWs.policy.verificationMode === 'strict') {
            this.workSessions.transitionWorkSession(session.id, 'waiting', {
              verificationSummary: summary,
              reason: `Task ${res.task.key ?? res.task.id} retry succeeded; awaiting strict verification`,
              actor: 'system',
            });
          } else {
            this.workSessions.completeWorkSession(session.id, {
              verificationSummary: summary,
              reason: `All tasks done after retrying ${res.task.key ?? res.task.id}`,
              actor: 'system',
            });
          }
        } else {
          this.workSessions.transitionWorkSession(session.id, 'active', {
            reason: `Task ${res.task.key ?? res.task.id} retry succeeded`,
            actor: 'system',
          });
        }
      }
    }
    return res;
  }

  async chatWithTaskWorker(
    sessionRef: string,
    taskRef: string,
    input: string,
    options?: {
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
      readonly onAskPermission?: InteractivePermissionPrompt;
    },
  ): Promise<{ readonly task: SessionTask; readonly reply: StoredMessage; readonly warnings: readonly string[] }> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const found = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!found) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    const task = this.ensureWorkerSession(session, found);
    const res = await this.chat.sendMessage({
      sessionId: task.workerSessionId!,
      workSessionId: session.id,
      sessionCode: session.code,
      ...(task.key ? { taskKey: task.key } : {}),
      agentMode: 'task_worker',
      input,
      ...(task.binding ? { overrideBinding: task.binding } : {}),
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options?.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
    });
    return { task: this.store.getSessionTaskById(task.id) ?? task, reply: res.reply, warnings: res.warnings };
  }

  completeTask(sessionRef: string, taskRef: string, summary?: string): SessionTask {
    const session = this.workSessions.getWorkSession(sessionRef);
    const task = this.resolveScopedTask('work_session', session.id, taskRef);
    if (!task) throw new Error(`Task '${taskRef}' not found in session '${session.code}'.`);
    return this.store.updateSessionTask(task.id, {
      status: 'done',
      ...(summary?.trim() ? { summary: summary.trim() } : {}),
      error: null,
      finishedAt: new Date().toISOString(),
    });
  }

  pauseSession(sessionRef: string, reason?: string): WorkSession {
    const session = this.workSessions.getWorkSession(sessionRef);
    const updated = this.workSessions.transitionWorkSession(session.id, 'paused', {
      reason: reason?.trim() || 'Paused by user',
      actor: 'user',
    }).session;
    if (this.checkpoints) {
      const latest = this.store.getLatestSessionCheckpoint(session.id);
      this.checkpoints.saveCheckpoint(session.id, {
        stage: 'paused',
        ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
        ...(latest?.criterion ? { criterion: latest.criterion } : {}),
        decisions: latest?.decisions ?? [],
        blockers: reason?.trim() ? [reason.trim()] : latest?.blockers ?? [],
        nextAction: latest?.nextAction || 'Resume work session from breakpoint.',
        contextSummary: reason?.trim() || 'Paused by user',
      });
    }
    return updated;
  }

  listWorkers(options?: {
    readonly domainSlug?: string;
    readonly sessionRef?: string;
  }): WorkerEntry[] {
    const entries: WorkerEntry[] = [];
    const sessions = options?.sessionRef
      ? [this.workSessions.getWorkSession(options.sessionRef)]
      : this.workSessions.listWorkSessions(options?.domainSlug);

    for (const session of sessions) {
      const tasks = this.store.listSessionTasks('work_session', session.id);
      for (const task of tasks) {
        if (!task.workerSessionId && !task.roleId && !task.binding && !task.key) continue;
        entries.push({
          id: task.id,
          role: 'task',
          ...(task.roleId ? { specialistRole: task.roleId } : {}),
          domainId: session.domainId,
          workSessionId: session.id,
          sessionCode: session.code,
          sessionTitle: session.title,
          sessionStatus: session.status,
          taskId: task.id,
          taskKey: task.key ?? task.id,
          taskTitle: task.title,
          status: task.status,
          dependsOn: task.dependsOn,
          ...(task.binding ? { binding: task.binding } : {}),
          effectiveAgentLabel: formatBinding(task.binding),
          attempts: task.attempts,
          ...(task.startedAt ? { startedAt: task.startedAt } : {}),
          ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
          ...(task.summary ? { summary: task.summary } : {}),
          ...(task.error ? { error: task.error } : {}),
        });
      }
    }

    if (this.delegations && !options?.sessionRef) {
      const delegs = this.delegations.listDelegations({
        ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
        limit: 30,
      });
      for (const d of delegs) {
        const ws = d.workSessionId ? this.store.getWorkSessionById(d.workSessionId) : undefined;
        entries.push({
          id: d.id,
          role: 'delegation',
          specialistRole: d.roleId,
          delegationId: d.id,
          delegationMode: d.mode,
          domainId: d.domainId,
          ...(d.workSessionId ? { workSessionId: d.workSessionId } : {}),
          sessionCode: ws?.code ?? 'MAIN',
          sessionTitle: ws?.title ?? 'Main',
          sessionStatus: ws?.status ?? 'active',
          taskTitle: d.prompt.replace(/\s+/gu, ' ').trim().slice(0, 72),
          status: d.status,
          dependsOn: [],
          effectiveAgentLabel: d.bindingLabel,
          attempts: 1,
          startedAt: d.startedAt,
          ...(d.finishedAt ? { finishedAt: d.finishedAt } : {}),
          ...(d.resultSummary ? { summary: d.resultSummary } : {}),
          ...(d.error ? { error: d.error } : {}),
        });
      }
    }

    return entries;
  }
}
